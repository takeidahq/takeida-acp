import type { CallCommandType, CallEventType, EndReason, ErrorCode, Party } from './protocol.js';

export type CallState = 'ringing' | 'connecting' | 'connected' | 'held' | 'ended';

/** Which end of the call a party is on. The caller sent `call.invite`. */
export type CallRole = 'caller' | 'callee';

/** How long an unanswered call rings before it ends as `missed` (spec §5.5). */
export const RING_TIMEOUT_MS = 45_000;
/** How long media may take to come up after accept before the call `failed`. */
export const CONNECT_TIMEOUT_MS = 20_000;

/** Immutable view of one call. Every transition returns a new snapshot. */
export interface CallSnapshot {
  readonly callId: string;
  readonly caller: Party;
  readonly callee: Party;
  readonly chatId: string | undefined;
  readonly state: CallState;
  readonly startedAt: number;
  readonly updatedAt: number;
  /** When the current state times out; undefined for states that do not. */
  readonly deadline: number | undefined;
  readonly endReason: EndReason | undefined;
}

export type Transition =
  | { readonly ok: true; readonly call: CallSnapshot }
  | { readonly ok: false; readonly code: ErrorCode; readonly message: string };

export function createCall(params: {
  callId: string;
  caller: Party;
  callee: Party;
  chatId?: string | undefined;
  now: number;
}): CallSnapshot {
  return {
    callId: params.callId,
    caller: params.caller,
    callee: params.callee,
    chatId: params.chatId,
    state: 'ringing',
    startedAt: params.now,
    updatedAt: params.now,
    deadline: params.now + RING_TIMEOUT_MS,
    endReason: undefined,
  };
}

/** Commands each role may send, by state. Anything absent is `invalid_transition`. */
const COMMAND_RULES: Readonly<Record<Exclude<CallCommandType, 'call.invite'>, {
  readonly from: readonly CallState[];
  readonly roles: readonly CallRole[];
}>> = {
  'call.accept': { from: ['ringing'], roles: ['callee'] },
  'call.reject': { from: ['ringing'], roles: ['callee'] },
  'call.cancel': { from: ['ringing'], roles: ['caller'] },
  'call.hangup': { from: ['connecting', 'connected', 'held'], roles: ['caller', 'callee'] },
  'call.hold': { from: ['connected'], roles: ['caller', 'callee'] },
  'call.resume': { from: ['held'], roles: ['caller', 'callee'] },
};

/**
 * Checks that `role` may send `command` now. Does not change state: state only
 * moves when the platform emits the matching event (the platform is the authority).
 */
export function checkCommand(
  call: CallSnapshot,
  command: Exclude<CallCommandType, 'call.invite'>,
  role: CallRole,
): { readonly ok: true } | { readonly ok: false; readonly code: ErrorCode; readonly message: string } {
  if (call.state === 'ended') {
    return { ok: false, code: 'call_not_active', message: `call ${call.callId} has ended` };
  }
  const rule = COMMAND_RULES[command];
  if (!rule.roles.includes(role)) {
    return { ok: false, code: 'forbidden', message: `${role} may not send ${command}` };
  }
  if (!rule.from.includes(call.state)) {
    return { ok: false, code: 'invalid_transition', message: `${command} is not allowed while ${call.state}` };
  }
  return { ok: true };
}

/** Event → (states it may follow, state it leads to). `call.ended` is handled separately. */
const EVENT_RULES: Readonly<Record<Exclude<CallEventType, 'call.ended'>, {
  readonly from: readonly CallState[];
  readonly to: CallState;
}>> = {
  'call.ringing': { from: ['ringing'], to: 'ringing' },
  'call.connecting': { from: ['ringing'], to: 'connecting' },
  'call.connected': { from: ['connecting'], to: 'connected' },
  'call.held': { from: ['connected'], to: 'held' },
  'call.resumed': { from: ['held'], to: 'connected' },
};

/** Applies a platform event. Illegal orderings come back as errors, never as silent state changes. */
export function applyEvent(
  call: CallSnapshot,
  event: CallEventType,
  now: number,
  endReason?: EndReason,
): Transition {
  if (call.state === 'ended') {
    return { ok: false, code: 'call_not_active', message: `call ${call.callId} has ended` };
  }
  if (event === 'call.ended') {
    if (endReason === undefined) {
      return { ok: false, code: 'invalid_payload', message: 'call.ended needs a reason' };
    }
    return { ok: true, call: { ...call, state: 'ended', updatedAt: now, deadline: undefined, endReason } };
  }
  const rule = EVENT_RULES[event];
  if (!rule.from.includes(call.state)) {
    return { ok: false, code: 'invalid_transition', message: `${event} cannot follow ${call.state}` };
  }
  if (rule.to === call.state) return { ok: true, call };
  return { ok: true, call: { ...call, state: rule.to, updatedAt: now, deadline: deadlineFor(rule.to, now) } };
}

/**
 * The end reason a call should get if its deadline has passed, or undefined if
 * it has not timed out. The platform turns a result into a `call.ended` event.
 */
export function timeoutReason(call: CallSnapshot, now: number): EndReason | undefined {
  if (call.deadline === undefined || now < call.deadline) return undefined;
  if (call.state === 'ringing') return 'missed';
  if (call.state === 'connecting') return 'failed';
  return undefined;
}

/** The role `partyId` plays in this call, or undefined if they are not in it. */
export function roleOf(call: CallSnapshot, partyId: string): CallRole | undefined {
  if (call.caller.id === partyId) return 'caller';
  if (call.callee.id === partyId) return 'callee';
  return undefined;
}

/**
 * Glare: both ends invited each other in the same chat. The invite with the
 * lexicographically lower call id survives; the other ends as `cancelled` (spec §5.5).
 */
export function glareWinner(a: string, b: string): string {
  return a < b ? a : b;
}

function deadlineFor(state: CallState, now: number): number | undefined {
  if (state === 'ringing') return now + RING_TIMEOUT_MS;
  if (state === 'connecting') return now + CONNECT_TIMEOUT_MS;
  return undefined;
}
