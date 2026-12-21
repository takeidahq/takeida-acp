import {
  applyEvent,
  checkCommand,
  createCall,
  glareWinner,
  roleOf,
  timeoutReason,
  type CallSnapshot,
} from './call-state.js';
import { makeEnvelope } from './envelope.js';
import type { CallCommandType, CallEventType, EndReason, Envelope, MediaTransport, Party, PayloadOf } from './protocol.js';
import { AcpError, silentLogger, type AcpLogger } from './support.js';

/** Join credentials for one participant (spec §5.4 `call.connecting.media`). */
export interface MediaJoin {
  readonly url: string;
  readonly room: string;
  readonly token: string;
  readonly expires_at: number;
}

/** Mints media credentials. The test phone implements this with LiveKit tokens. */
export interface MediaProvider {
  readonly transport: MediaTransport;
  join(call: CallSnapshot, party: Party): Promise<MediaJoin>;
}

/** What the hosting app learns after every state change. `userMedia` arrives with `call.connecting`. */
export interface CallUpdate {
  readonly call: CallSnapshot;
  readonly event: CallEventType;
  readonly userMedia?: MediaJoin;
}

export interface CallControllerOptions {
  readonly media: MediaProvider;
  /** Deliver an envelope to an agent's signaling session (queued by the server if detached). */
  readonly sendToAgent: (agentId: string, envelope: Envelope) => void;
  readonly onUpdate: (update: CallUpdate) => void;
  readonly now?: () => number;
  readonly logger?: AcpLogger;
}

type Command = Exclude<CallCommandType, 'call.invite'>;

/**
 * Platform-side call authority: validates commands from either party, moves
 * calls through the state machine, mints media, enforces timeouts, and tells
 * the agent (over signaling) and the app (via `onUpdate`) what happened.
 * One user and one agent per call in v0.1.
 */
export class CallController {
  private readonly calls = new Map<string, CallSnapshot>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly mediaReady = new Map<string, Set<string>>();
  private readonly now: () => number;
  private readonly log: AcpLogger;

  constructor(private readonly opts: CallControllerOptions) {
    this.now = opts.now ?? Date.now;
    this.log = opts.logger ?? silentLogger;
  }

  get(callId: string): CallSnapshot | undefined {
    return this.calls.get(callId);
  }

  /** Calls not yet ended that involve `partyId`. */
  activeFor(partyId: string): CallSnapshot[] {
    return [...this.calls.values()].filter((c) => c.state !== 'ended' && roleOf(c, partyId) !== undefined);
  }

  /** Starts ringing. Throws AcpError `busy` or `invalid_payload`; resolves glare per spec §5.5. */
  invite(callId: string, from: Party, to: Party, chatId?: string): CallSnapshot {
    if (from.kind === to.kind) {
      throw new AcpError('invalid_payload', 'v0.1 calls connect one user and one agent');
    }
    if (this.calls.has(callId)) throw new AcpError('invalid_payload', `call ${callId} already exists`);
    const key = chatKey(from, to, chatId);
    const clash = [...this.calls.values()].find((c) => c.state !== 'ended' && chatKey(c.caller, c.callee, c.chatId) === key);
    const call = createCall({ callId, caller: from, callee: to, chatId, now: this.now() });

    if (clash !== undefined) {
      const isGlare = clash.state === 'ringing' && clash.caller.id === to.id && clash.callee.id === from.id;
      if (!isGlare) throw new AcpError('busy', 'a call is already active in this chat');
      if (glareWinner(clash.callId, callId) === clash.callId) {
        // The new invite loses: it exists only long enough to be cancelled.
        this.store(call);
        this.end(callId, 'cancelled');
        return this.calls.get(callId) ?? call;
      }
      this.end(clash.callId, 'cancelled');
    }

    this.store(call);
    this.arm(call);
    if (to.kind === 'agent') {
      this.notifyAgent(call, makeEnvelope('call.invite', invitePayload(call), { callId }));
    }
    this.emit(call, 'call.ringing');
    return call;
  }

  /** Applies a command from either party. Throws AcpError when it is not allowed now. */
  async command<T extends Command>(callId: string, type: T, actor: Party, payload: PayloadOf<T>): Promise<void> {
    const call = this.require(callId);
    const role = roleOf(call, actor.id);
    if (role === undefined) throw new AcpError('forbidden', `${actor.id} is not in call ${callId}`);
    const allowed = checkCommand(call, type, role);
    if (!allowed.ok) throw new AcpError(allowed.code, allowed.message);

    switch (type) {
      case 'call.accept':
        return this.connect(call);
      case 'call.reject':
        return this.end(callId, (payload as PayloadOf<'call.reject'>).reason, actor);
      case 'call.cancel':
        return this.end(callId, 'cancelled', actor);
      case 'call.hangup':
        return this.end(callId, 'completed', actor);
      case 'call.hold':
        return this.transition(call, 'call.held', { by: actor });
      case 'call.resume':
        return this.transition(call, 'call.resumed', {});
    }
  }

  /** Records that `partyId` has joined the media room; the call is connected once both have. */
  markMediaReady(callId: string, partyId: string): void {
    const call = this.calls.get(callId);
    if (call === undefined || call.state !== 'connecting' || roleOf(call, partyId) === undefined) return;
    const ready = this.mediaReady.get(callId) ?? new Set<string>();
    this.mediaReady.set(callId, new Set([...ready, partyId]));
    if (this.mediaReady.get(callId)?.size === 2) this.transition(call, 'call.connected', {});
  }

  /** Ends a call if it is still active. Safe to call twice. */
  end(callId: string, reason: EndReason, by?: Party): void {
    const call = this.calls.get(callId);
    if (call === undefined || call.state === 'ended') return;
    const result = applyEvent(call, 'call.ended', this.now(), reason);
    if (!result.ok) return;
    this.store(result.call);
    this.disarm(callId);
    this.mediaReady.delete(callId);
    const payload: PayloadOf<'call.ended'> = by !== undefined ? { reason, by } : { reason };
    this.notifyAgent(result.call, makeEnvelope('call.ended', payload, { callId }));
    this.emit(result.call, 'call.ended');
  }

  /** Ends every active call of a party (e.g. the agent's grace period ran out). */
  endAllFor(partyId: string, reason: EndReason): void {
    for (const call of this.activeFor(partyId)) this.end(call.callId, reason);
  }

  /** Stops all timers; for shutdown. */
  close(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  private async connect(call: CallSnapshot): Promise<void> {
    const moved = applyEvent(call, 'call.connecting', this.now());
    if (!moved.ok) throw new AcpError(moved.code, moved.message);
    const agent = agentOf(call);
    const user = agent === call.caller ? call.callee : call.caller;
    let agentMedia: MediaJoin;
    let userMedia: MediaJoin;
    try {
      [agentMedia, userMedia] = await Promise.all([this.opts.media.join(call, agent), this.opts.media.join(call, user)]);
    } catch (err) {
      this.log.error({ err, callId: call.callId }, 'media provider failed to mint credentials');
      this.end(call.callId, 'failed');
      throw new AcpError('internal', 'could not set up media for this call');
    }
    // The call may have been hung up while credentials were being minted.
    if (this.calls.get(call.callId)?.state !== 'ringing') return;
    this.store(moved.call);
    this.arm(moved.call);
    this.notifyAgent(
      moved.call,
      makeEnvelope('call.connecting', { media: { transport: this.opts.media.transport, ...agentMedia } }, { callId: call.callId }),
    );
    this.emit(moved.call, 'call.connecting', userMedia);
  }

  private transition(call: CallSnapshot, event: 'call.held' | 'call.resumed' | 'call.connected', payload: object): void {
    const result = applyEvent(call, event, this.now());
    if (!result.ok) throw new AcpError(result.code, result.message);
    this.store(result.call);
    this.arm(result.call);
    this.notifyAgent(result.call, makeEnvelope(event, payload as PayloadOf<typeof event>, { callId: call.callId }));
    this.emit(result.call, event);
  }

  private arm(call: CallSnapshot): void {
    this.disarm(call.callId);
    if (call.deadline === undefined) return;
    const timer = setTimeout(() => {
      const current = this.calls.get(call.callId);
      if (current === undefined) return;
      const reason = timeoutReason(current, this.now());
      if (reason !== undefined) {
        this.log.info({ callId: call.callId, state: current.state, reason }, 'call timed out');
        this.end(call.callId, reason);
      }
    }, Math.max(0, call.deadline - this.now()));
    timer.unref?.();
    this.timers.set(call.callId, timer);
  }

  private disarm(callId: string): void {
    const timer = this.timers.get(callId);
    if (timer !== undefined) clearTimeout(timer);
    this.timers.delete(callId);
  }

  private store(call: CallSnapshot): void {
    this.calls.set(call.callId, call);
  }

  private require(callId: string): CallSnapshot {
    const call = this.calls.get(callId);
    if (call === undefined) throw new AcpError('call_not_found', `no call ${callId}`);
    return call;
  }

  private notifyAgent(call: CallSnapshot, envelope: Envelope): void {
    this.opts.sendToAgent(agentOf(call).id, envelope);
  }

  private emit(call: CallSnapshot, event: CallEventType, userMedia?: MediaJoin): void {
    this.opts.onUpdate(userMedia !== undefined ? { call, event, userMedia } : { call, event });
  }
}

function agentOf(call: CallSnapshot): Party {
  return call.caller.kind === 'agent' ? call.caller : call.callee;
}

/** One active call per (agent, chat); the chat defaults to the user when none is named. */
function chatKey(a: Party, b: Party, chatId: string | undefined): string {
  const agent = a.kind === 'agent' ? a : b;
  const user = a.kind === 'agent' ? b : a;
  return `${agent.id}\u0000${chatId ?? user.id}`;
}

function invitePayload(call: CallSnapshot): PayloadOf<'call.invite'> {
  return {
    from: call.caller,
    to: call.callee,
    media: { audio: true, video: false, transports: ['livekit'] },
    ...(call.chatId !== undefined ? { context: { chat_id: call.chatId } } : {}),
  };
}
