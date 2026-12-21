import { EventEmitter } from 'node:events';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import { CallController, type CallUpdate, type MediaProvider } from './call-controller.js';
import type { CallSnapshot } from './call-state.js';
import { DedupeWindow, makeAck, makeEnvelope, makeNack, newCallId } from './envelope.js';
import {
  ACP_VERSION,
  isCallCommand,
  isCallEvent,
  parseEnvelope,
  type Envelope,
  type ErrorCode,
  type Party,
  type PayloadOf,
} from './protocol.js';
import { AcpError, RateLimiter, silentLogger, type AcpLogger } from './support.js';

export interface PlatformServerOptions {
  /** Maps a bearer agent key to the agent it belongs to, or null to refuse. */
  readonly authenticate: (agentKey: string) => Promise<{ agentId: string } | null> | { agentId: string } | null;
  readonly media: MediaProvider;
  readonly path?: string;
  readonly heartbeatMs?: number;
  /** How long a dropped agent may resume before its calls end as `disconnected` (spec §5.3). */
  readonly graceMs?: number;
  readonly helloTimeoutMs?: number;
  readonly invitesPerMinute?: number;
  readonly logger?: AcpLogger;
}

export interface AgentStatusEvent {
  readonly agentId: string;
  readonly status: 'online' | 'detached' | 'offline';
}

export interface ChatEvent {
  readonly agentId: string;
  readonly message: PayloadOf<'chat.message'>;
}

interface AgentSession {
  readonly agentId: string;
  readonly sessionId: string;
  socket: WebSocket | null;
  lastSeen: number;
  presence: PayloadOf<'presence.set'>['status'];
  graceTimer: ReturnType<typeof setTimeout> | null;
  /** Envelopes sent to the agent and not yet acked, in send order, for replay on resume. */
  readonly unacked: Map<string, Envelope>;
}

const REPLAYABLE = new Set(['chat.message', 'call.invite', 'call.ringing', 'call.connecting', 'call.connected', 'call.held', 'call.resumed', 'call.ended']);

/**
 * The platform side of ACP: accepts agent WebSocket sessions (spec §5.3), turns
 * their commands into call changes through {@link CallController}, and gives
 * the hosting app an API for the user side of every call.
 *
 * Events: `call` (CallUpdate), `chat` (ChatEvent), `agent` (AgentStatusEvent).
 */
export class PlatformServer extends EventEmitter {
  readonly calls: CallController;
  private readonly sessions = new Map<string, AgentSession>();
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  private readonly invites: RateLimiter;
  private readonly log: AcpLogger;
  private readonly heartbeatMs: number;
  private readonly graceMs: number;
  private readonly helloTimeoutMs: number;
  private readonly path: string;
  private readonly sweep: ReturnType<typeof setInterval>;

  constructor(private readonly opts: PlatformServerOptions) {
    super();
    this.log = opts.logger ?? silentLogger;
    this.heartbeatMs = opts.heartbeatMs ?? 15_000;
    this.graceMs = opts.graceMs ?? 15_000;
    this.helloTimeoutMs = opts.helloTimeoutMs ?? 10_000;
    this.path = opts.path ?? '/acp';
    this.invites = new RateLimiter(opts.invitesPerMinute ?? 10, 60_000);
    this.calls = new CallController({
      media: opts.media,
      logger: this.log,
      sendToAgent: (agentId, env) => this.sendToAgent(agentId, env),
      onUpdate: (update: CallUpdate) => this.emit('call', update),
    });
    this.sweep = setInterval(() => this.reapSilentSockets(), this.heartbeatMs);
    this.sweep.unref?.();
  }

  /** Serves ACP on `server` at the configured path. Other upgrade paths are left alone. */
  attach(server: Server): void {
    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (new URL(req.url ?? '/', 'http://x').pathname !== this.path) return;
      void this.upgrade(req, socket, head);
    });
  }

  isAgentOnline(agentId: string): boolean {
    return this.sessions.get(agentId)?.socket != null;
  }

  /** The user rings an agent. Returns the call; it may already be ended (`unavailable`, `busy`). */
  callAgent(from: Party, agentId: string, chatId?: string): CallSnapshot {
    if (!this.invites.allow(from.id, Date.now())) throw new AcpError('rate_limited', 'too many calls, try again shortly');
    const callId = newCallId();
    const call = this.calls.invite(callId, from, { kind: 'agent', id: agentId }, chatId);
    const session = this.sessions.get(agentId);
    if (session === undefined) this.calls.end(callId, 'unavailable');
    else if (session.presence !== 'available') this.calls.end(callId, 'busy');
    return this.calls.get(callId) ?? call;
  }

  /** A user command (accept, reject, cancel, hangup, hold, resume) on a call. */
  userCommand<T extends Parameters<CallController['command']>[1]>(
    callId: string,
    type: T,
    user: Party,
    payload: PayloadOf<T>,
  ): Promise<void> {
    return this.calls.command(callId, type, user, payload);
  }

  /** A participant joined the media room (e.g. from a LiveKit webhook). */
  markMediaReady(callId: string, partyId: string): void {
    this.calls.markMediaReady(callId, partyId);
  }

  /** Sends a chat message from the user side to an agent. */
  sendChat(agentId: string, message: PayloadOf<'chat.message'>): void {
    this.sendToAgent(agentId, makeEnvelope('chat.message', message));
  }

  close(): void {
    clearInterval(this.sweep);
    this.calls.close();
    for (const session of this.sessions.values()) {
      if (session.graceTimer !== null) clearTimeout(session.graceTimer);
      session.socket?.close(1001, 'platform shutting down');
    }
    this.sessions.clear();
    this.wss.close();
  }

  private async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const header = req.headers.authorization ?? '';
    const key = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    let identity: { agentId: string } | null = null;
    try {
      identity = key.length > 0 ? await this.opts.authenticate(key) : null;
    } catch (err) {
      this.log.error({ err }, 'agent authentication threw');
    }
    if (identity === null) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    const { agentId } = identity;
    this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws, agentId));
  }

  private onConnection(ws: WebSocket, agentId: string): void {
    const dedupe = new DedupeWindow();
    let session: AgentSession | null = null;
    const helloTimer = setTimeout(() => ws.close(4001, 'no hello'), this.helloTimeoutMs);

    ws.on('message', (data, isBinary) => {
      if (isBinary) return this.reply(ws, makeEnvelope('error', { code: 'invalid_payload', message: 'binary frames are not signaling' }, { replyTo: 'binary' }));
      const parsed = parseEnvelope(data.toString());
      if (!parsed.ok) {
        if (parsed.id !== undefined) this.reply(ws, makeNack(parsed.id, parsed.code, parsed.message));
        return;
      }
      const env = parsed.envelope;
      if (!dedupe.admit(env.id)) return;
      if (session === null) {
        clearTimeout(helloTimer);
        session = this.onHello(ws, agentId, env);
        return;
      }
      session.lastSeen = Date.now();
      void this.onMessage(session, env);
    });

    ws.on('close', () => {
      clearTimeout(helloTimer);
      if (session !== null && session.socket === ws) this.detach(session);
    });
    ws.on('error', (err) => this.log.warn({ err, agentId }, 'agent socket error'));
  }

  private onHello(ws: WebSocket, agentId: string, env: Envelope): AgentSession | null {
    const fail = (code: ErrorCode, message: string): null => {
      this.reply(ws, makeEnvelope('error', { code, message }, { replyTo: env.id }));
      ws.close(4003, code);
      return null;
    };
    if (env.type !== 'hello') return fail('invalid_payload', 'first message must be hello');
    const hello = env.payload as PayloadOf<'hello'>;
    if (hello.agent_id !== agentId) return fail('unauthorized', 'agent_id does not match the key');
    if (!hello.versions.includes(ACP_VERSION)) return fail('version_unsupported', `this platform speaks ${ACP_VERSION}`);

    const previous = this.sessions.get(agentId);
    const resumes = previous !== undefined && hello.resume_session_id === previous.sessionId;
    if (previous !== undefined) {
      if (previous.graceTimer !== null) clearTimeout(previous.graceTimer);
      if (previous.socket !== null && previous.socket !== ws) previous.socket.close(4000, 'replaced by a newer connection');
      if (!resumes) this.calls.endAllFor(agentId, 'disconnected');
    }

    const session: AgentSession = previous !== undefined && resumes
      ? Object.assign(previous, { socket: ws, lastSeen: Date.now(), graceTimer: null })
      : { agentId, sessionId: randomUUID(), socket: ws, lastSeen: Date.now(), presence: 'available', graceTimer: null, unacked: new Map() };
    this.sessions.set(agentId, session);
    this.reply(ws, makeEnvelope('welcome', { session_id: session.sessionId, version: ACP_VERSION, heartbeat_ms: this.heartbeatMs }, { replyTo: env.id }));
    if (resumes) for (const pending of session.unacked.values()) this.reply(ws, pending);
    this.log.info({ agentId, resumed: resumes }, 'agent connected');
    this.emit('agent', { agentId, status: 'online' } satisfies AgentStatusEvent);
    return session;
  }

  private async onMessage(session: AgentSession, env: Envelope): Promise<void> {
    const ws = session.socket;
    if (ws === null) return;
    const agent: Party = { kind: 'agent', id: session.agentId };
    try {
      switch (env.type) {
        case 'ping':
          return this.reply(ws, makeEnvelope('pong', {}, { replyTo: env.id }));
        case 'pong':
          return;
        case 'ack':
          if (env.reply_to !== undefined) session.unacked.delete(env.reply_to);
          return;
        case 'presence.set':
          session.presence = (env.payload as PayloadOf<'presence.set'>).status;
          return this.reply(ws, makeAck(env.id));
        case 'chat.message':
          this.reply(ws, makeAck(env.id));
          this.emit('chat', { agentId: session.agentId, message: env.payload as PayloadOf<'chat.message'> } satisfies ChatEvent);
          return;
        case 'call.invite':
          return this.onAgentInvite(session, env as Envelope<'call.invite'>);
      }
      if (isCallEvent(env.type)) throw new AcpError('forbidden', 'only the platform emits call events');
      if (!isCallCommand(env.type) || env.call_id === undefined) throw new AcpError('unsupported_type', `${env.type} is not accepted here`);
      await this.calls.command(env.call_id, env.type as Exclude<typeof env.type, 'call.invite'>, agent, env.payload as never);
      this.reply(ws, makeAck(env.id, env.call_id));
    } catch (err) {
      const e = err instanceof AcpError ? err : new AcpError('internal', 'internal error');
      if (!(err instanceof AcpError)) this.log.error({ err, type: env.type }, 'failed handling agent message');
      this.reply(ws, makeNack(env.id, e.code, e.message, env.call_id));
    }
  }

  private onAgentInvite(session: AgentSession, env: Envelope<'call.invite'>): void {
    const ws = session.socket;
    const callId = env.call_id;
    if (ws === null || callId === undefined) return;
    const { from, to, context } = env.payload;
    if (from.kind !== 'agent' || from.id !== session.agentId) throw new AcpError('forbidden', 'an agent may only call as itself');
    if (!this.invites.allow(session.agentId, Date.now())) throw new AcpError('rate_limited', 'too many calls');
    this.calls.invite(callId, from, to, context?.chat_id);
    this.reply(ws, makeAck(env.id, callId));
    if (this.calls.get(callId)?.state === 'ringing') this.sendToAgent(session.agentId, makeEnvelope('call.ringing', {}, { callId }));
  }

  private sendToAgent(agentId: string, env: Envelope): void {
    const session = this.sessions.get(agentId);
    if (session === undefined) {
      this.log.debug({ agentId, type: env.type }, 'dropping message for an agent with no session');
      return;
    }
    if (REPLAYABLE.has(env.type)) session.unacked.set(env.id, env);
    if (session.socket !== null) this.reply(session.socket, env);
  }

  private reply(ws: WebSocket, env: Envelope): void {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(env));
  }

  private detach(session: AgentSession): void {
    session.socket = null;
    this.emit('agent', { agentId: session.agentId, status: 'detached' } satisfies AgentStatusEvent);
    session.graceTimer = setTimeout(() => {
      if (this.sessions.get(session.agentId) !== session || session.socket !== null) return;
      this.sessions.delete(session.agentId);
      this.calls.endAllFor(session.agentId, 'disconnected');
      this.log.info({ agentId: session.agentId }, 'agent did not resume in time');
      this.emit('agent', { agentId: session.agentId, status: 'offline' } satisfies AgentStatusEvent);
    }, this.graceMs);
    session.graceTimer.unref?.();
  }

  private reapSilentSockets(): void {
    const now = Date.now();
    for (const session of this.sessions.values()) {
      if (session.socket !== null && now - session.lastSeen > 2 * this.heartbeatMs) {
        this.log.warn({ agentId: session.agentId }, 'agent missed heartbeats, dropping its socket');
        session.socket.terminate();
      }
    }
  }
}
