import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { applyEvent, createCall, type CallSnapshot } from './call-state.js';
import { DedupeWindow, makeAck, makeEnvelope, makeNack, newCallId } from './envelope.js';
import {
  ACP_VERSION,
  isCallEvent,
  parseEnvelope,
  type CallEventType,
  type Envelope,
  type MessageType,
  type Party,
  type PayloadOf,
} from './protocol.js';
import { AcpError, silentLogger, type AcpLogger } from './support.js';

export interface AgentClientOptions {
  /** Platform signaling URL, e.g. `wss://phone.example/acp`. */
  readonly url: string;
  readonly agentId: string;
  readonly agentKey: string;
  readonly capabilities?: Partial<PayloadOf<'hello'>['capabilities']>;
  readonly ackTimeoutMs?: number;
  readonly reconnectMinMs?: number;
  readonly reconnectMaxMs?: number;
  /**
   * How long `connect()` waits for the first `welcome`. A platform that is
   * down or unreachable makes it reject after this (default 15 s) instead of
   * never settling; the client keeps reconnecting in the background and
   * emits `connected` when it gets through.
   */
  readonly connectTimeoutMs?: number;
  readonly logger?: AcpLogger;
}

/** Emitted as `call` after every platform event this agent accepted. */
export interface AgentCallEvent {
  readonly call: CallSnapshot;
  readonly event: CallEventType;
  /** Present with `call.connecting`: this agent's media join credentials. */
  readonly media?: PayloadOf<'call.connecting'>['media'];
}

interface Pending {
  readonly resolve: () => void;
  readonly reject: (err: AcpError) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * The agent side of ACP: keeps one outbound WebSocket to a platform, resumes
 * it after drops (spec §5.3), mirrors call state, and turns commands into
 * promises that settle on the platform's ack.
 *
 * Events: `connected` ({sessionId, resumed}), `disconnected`, `invite`
 * (CallSnapshot ringing this agent), `call` (AgentCallEvent), `chat`
 * (chat.message payload).
 */
export class AgentClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private sessionId: string | undefined;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private attempts = 0;
  private lastSeen = 0;
  private closed = false;
  private readonly dedupe = new DedupeWindow();
  private readonly pending = new Map<string, Pending>();
  private readonly calls = new Map<string, CallSnapshot>();
  private readonly log: AcpLogger;
  private readonly self: Party;

  constructor(private readonly opts: AgentClientOptions) {
    super();
    this.log = opts.logger ?? silentLogger;
    this.self = { kind: 'agent', id: opts.agentId };
  }

  /**
   * Opens the session. Resolves on the first `welcome`; later drops reconnect
   * on their own. Rejects on a refusal (bad key, bad version) and stops; on a
   * timeout it rejects but keeps trying, so a platform that comes up later is
   * still reached.
   */
  connect(): Promise<void> {
    this.closed = false;
    const timeoutMs = this.opts.connectTimeoutMs ?? 15_000;
    return new Promise((resolve, reject) => {
      const done = (): void => {
        clearTimeout(timer);
        this.off('connected', onConnected);
        this.off('fatal', onFatal);
      };
      const onConnected = (): void => {
        done();
        resolve();
      };
      const onFatal = (err: AcpError): void => {
        done();
        reject(err);
      };
      const timer = setTimeout(() => {
        done();
        this.log.warn({ timeoutMs }, 'platform did not answer; still trying in the background');
        reject(new AcpError('internal', `platform did not answer within ${timeoutMs} ms; still trying`));
      }, timeoutMs);
      timer.unref?.();
      this.once('connected', onConnected);
      this.once('fatal', onFatal);
      this.open();
    });
  }

  close(): void {
    this.closed = true;
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.stopHeartbeat();
    this.failPending(new AcpError('internal', 'client closed'));
    this.ws?.close(1000, 'agent closing');
    this.ws = null;
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN && this.sessionId !== undefined;
  }

  /**
   * True once the client has given up: closed by its owner, or refused by the
   * platform (bad key, unsupported version). While false and not connected,
   * it is still trying to reach the platform.
   */
  get stopped(): boolean {
    return this.closed;
  }

  getCall(callId: string): CallSnapshot | undefined {
    return this.calls.get(callId);
  }

  /** Rings a user. Resolves with the new call id once the platform accepts the invite. */
  async call(to: Party, chatId?: string): Promise<string> {
    const callId = newCallId();
    const payload: PayloadOf<'call.invite'> = {
      from: this.self,
      to,
      media: { audio: true, video: false, transports: ['livekit'] },
      ...(chatId !== undefined ? { context: { chat_id: chatId } } : {}),
    };
    this.calls.set(callId, createCall({ callId, caller: this.self, callee: to, chatId, now: Date.now() }));
    try {
      await this.request(makeEnvelope('call.invite', payload, { callId }));
    } catch (err) {
      this.calls.delete(callId);
      throw err;
    }
    return callId;
  }

  accept(callId: string): Promise<void> {
    return this.request(makeEnvelope('call.accept', { transport: 'livekit' }, { callId }));
  }

  reject(callId: string, reason: PayloadOf<'call.reject'>['reason'] = 'declined'): Promise<void> {
    return this.request(makeEnvelope('call.reject', { reason }, { callId }));
  }

  cancel(callId: string): Promise<void> {
    return this.request(makeEnvelope('call.cancel', {}, { callId }));
  }

  hangup(callId: string): Promise<void> {
    return this.request(makeEnvelope('call.hangup', {}, { callId }));
  }

  hold(callId: string): Promise<void> {
    return this.request(makeEnvelope('call.hold', {}, { callId }));
  }

  resume(callId: string): Promise<void> {
    return this.request(makeEnvelope('call.resume', {}, { callId }));
  }

  sendChat(chatId: string, text: string, messageId: string): Promise<void> {
    return this.request(makeEnvelope('chat.message', { chat_id: chatId, from: this.self, text, message_id: messageId }));
  }

  setPresence(status: PayloadOf<'presence.set'>['status']): Promise<void> {
    return this.request(makeEnvelope('presence.set', { status }));
  }

  private open(): void {
    const ws = new WebSocket(this.opts.url, { headers: { authorization: `Bearer ${this.opts.agentKey}` } });
    this.ws = ws;
    // The dedupe window is kept across reconnects: after a resume the platform
    // replays what was not acknowledged, which may be something this agent
    // already handled before the drop (ids are unique, so nothing else collides).
    ws.on('open', () => {
      const hello = makeEnvelope('hello', {
        agent_id: this.opts.agentId,
        versions: [ACP_VERSION],
        capabilities: { inbound: true, outbound: true, media: ['livekit'], chat: true, ...this.opts.capabilities },
        ...(this.sessionId !== undefined ? { resume_session_id: this.sessionId } : {}),
      });
      ws.send(JSON.stringify(hello));
    });
    ws.on('message', (data) => this.onFrame(ws, data.toString()));
    ws.on('unexpected-response', (_req, res) => {
      const err = new AcpError(res.statusCode === 401 ? 'unauthorized' : 'internal', `platform refused the connection (HTTP ${res.statusCode})`);
      this.log.error({ status: res.statusCode }, err.message);
      this.closed = true;
      this.emit('fatal', err);
      ws.terminate();
    });
    ws.on('close', () => this.onClose(ws));
    ws.on('error', (err) => this.log.warn({ err }, 'signaling socket error'));
  }

  private onFrame(ws: WebSocket, raw: string): void {
    this.lastSeen = Date.now();
    const parsed = parseEnvelope(raw);
    if (!parsed.ok) {
      this.log.warn({ code: parsed.code, message: parsed.message }, 'bad frame from platform');
      if (parsed.id !== undefined) this.send(makeNack(parsed.id, parsed.code, parsed.message));
      return;
    }
    const env = parsed.envelope;
    if (!this.dedupe.admit(env.id)) return;

    switch (env.type) {
      case 'welcome':
        return this.onWelcome(ws, env.payload as PayloadOf<'welcome'>);
      case 'error': {
        const body = env.payload as PayloadOf<'error'>;
        if (this.sessionId === undefined || env.reply_to !== undefined) this.settle(env.reply_to, false, body);
        if (this.sessionId === undefined) {
          this.closed = true;
          this.emit('fatal', new AcpError(body.code, body.message));
        }
        return;
      }
      case 'ack': {
        const body = env.payload as PayloadOf<'ack'>;
        return this.settle(env.reply_to, body.ok, body.error);
      }
      case 'ping':
        return this.send(makeEnvelope('pong', {}, { replyTo: env.id }));
      case 'pong':
        return;
      case 'chat.message':
        this.send(makeAck(env.id));
        this.emit('chat', env.payload);
        return;
      case 'call.invite':
        return this.onInvite(env as Envelope<'call.invite'>);
    }
    if (isCallEvent(env.type)) return this.onCallEvent(env);
    this.send(makeNack(env.id, 'unsupported_type', `${env.type} is not accepted by an agent`, env.call_id));
  }

  private onWelcome(ws: WebSocket, welcome: PayloadOf<'welcome'>): void {
    const resumed = welcome.session_id === this.sessionId;
    if (!resumed) {
      // A fresh session: the platform has already ended every call of the old one.
      for (const call of this.calls.values()) {
        if (call.state === 'ended') continue;
        const ended = applyEvent(call, 'call.ended', Date.now(), 'disconnected');
        if (ended.ok) this.publish(ended.call, 'call.ended');
      }
    }
    this.sessionId = welcome.session_id;
    this.attempts = 0;
    this.startHeartbeat(ws, welcome.heartbeat_ms);
    this.log.info({ sessionId: welcome.session_id, resumed }, 'connected to platform');
    this.emit('connected', { sessionId: welcome.session_id, resumed });
  }

  private onInvite(env: Envelope<'call.invite'>): void {
    const callId = env.call_id;
    if (callId === undefined) return;
    const { from, to, context } = env.payload;
    if (to.id !== this.opts.agentId) {
      this.send(makeNack(env.id, 'forbidden', 'invite is addressed to another agent', callId));
      return;
    }
    const call = createCall({ callId, caller: from, callee: to, chatId: context?.chat_id, now: Date.now() });
    this.calls.set(callId, call);
    this.send(makeAck(env.id, callId));
    this.emit('invite', call);
  }

  private onCallEvent(env: Envelope): void {
    const callId = env.call_id;
    const call = callId !== undefined ? this.calls.get(callId) : undefined;
    if (call === undefined || callId === undefined) {
      // e.g. a glare loser or a call from before a restart: acknowledge and move on.
      this.send(makeAck(env.id, callId));
      return;
    }
    const event = env.type as CallEventType;
    const reason = event === 'call.ended' ? (env.payload as PayloadOf<'call.ended'>).reason : undefined;
    const result = applyEvent(call, event, Date.now(), reason);
    if (!result.ok) {
      this.log.warn({ callId, event, state: call.state }, result.message);
      this.send(makeNack(env.id, result.code, result.message, callId));
      return;
    }
    this.send(makeAck(env.id, callId));
    const media = event === 'call.connecting' ? (env.payload as PayloadOf<'call.connecting'>).media : undefined;
    this.publish(result.call, event, media);
  }

  private publish(call: CallSnapshot, event: CallEventType, media?: PayloadOf<'call.connecting'>['media']): void {
    this.calls.set(call.callId, call);
    if (call.state === 'ended') setTimeout(() => this.calls.delete(call.callId), 60_000).unref?.();
    const payload: AgentCallEvent = media !== undefined ? { call, event, media } : { call, event };
    this.emit('call', payload);
  }

  private request(env: Envelope<MessageType>): Promise<void> {
    if (!this.connected) return Promise.reject(new AcpError('internal', 'not connected to the platform'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(env.id);
        reject(new AcpError('internal', `no ack for ${env.type} within ${this.opts.ackTimeoutMs ?? 10_000} ms`));
      }, this.opts.ackTimeoutMs ?? 10_000);
      this.pending.set(env.id, { resolve, reject, timer });
      this.send(env);
    });
  }

  private settle(replyTo: string | undefined, ok: boolean, error?: { code: AcpError['code']; message: string }): void {
    if (replyTo === undefined) return;
    const pending = this.pending.get(replyTo);
    if (pending === undefined) return;
    clearTimeout(pending.timer);
    this.pending.delete(replyTo);
    if (ok) pending.resolve();
    else pending.reject(new AcpError(error?.code ?? 'internal', error?.message ?? 'request failed'));
  }

  private send(env: Envelope): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(env));
  }

  private startHeartbeat(ws: WebSocket, everyMs: number): void {
    this.stopHeartbeat();
    this.lastSeen = Date.now();
    this.heartbeat = setInterval(() => {
      if (Date.now() - this.lastSeen > 2 * everyMs) {
        this.log.warn({}, 'platform missed heartbeats, reconnecting');
        ws.terminate();
        return;
      }
      this.send(makeEnvelope('ping', {}));
    }, everyMs);
    this.heartbeat.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeat !== null) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  private onClose(ws: WebSocket): void {
    if (this.ws !== ws) return;
    this.stopHeartbeat();
    this.failPending(new AcpError('internal', 'connection lost'));
    this.emit('disconnected');
    if (this.closed) return;
    const min = this.opts.reconnectMinMs ?? 1_000;
    const max = this.opts.reconnectMaxMs ?? 30_000;
    const delay = Math.min(max, min * 2 ** this.attempts);
    this.attempts += 1;
    this.reconnectTimer = setTimeout(() => this.open(), delay);
  }

  private failPending(err: AcpError): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pending.clear();
  }
}
