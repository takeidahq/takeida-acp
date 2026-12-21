import { describe, expect, it } from 'vitest';
import {
  CONNECT_TIMEOUT_MS,
  DedupeWindow,
  RING_TIMEOUT_MS,
  applyEvent,
  checkCommand,
  createCall,
  glareWinner,
  roleOf,
  timeoutReason,
  type CallSnapshot,
} from '../src/index.js';

const T0 = 1_000_000;
const caller = { kind: 'user', id: 'u1' } as const;
const callee = { kind: 'agent', id: 'levi' } as const;

function ringing(): CallSnapshot {
  return createCall({ callId: 'c_abcdef', caller, callee, chatId: 'phone-1', now: T0 });
}

function step(call: CallSnapshot, ...events: Parameters<typeof applyEvent>[1][]): CallSnapshot {
  return events.reduce((c, e) => {
    const r = applyEvent(c, e, T0);
    if (!r.ok) throw new Error(r.message);
    return r.call;
  }, call);
}

describe('call state machine', () => {
  it('walks the happy path ringing → connecting → connected → held → connected → ended', () => {
    const connected = step(ringing(), 'call.ringing', 'call.connecting', 'call.connected');
    const held = step(connected, 'call.held');
    const resumed = step(held, 'call.resumed');
    const ended = applyEvent(resumed, 'call.ended', T0 + 5, 'completed');

    expect(connected.state).toBe('connected');
    expect(held.state).toBe('held');
    expect(resumed.state).toBe('connected');
    expect(ended).toMatchObject({ ok: true, call: { state: 'ended', endReason: 'completed', deadline: undefined } });
  });

  it('never mutates the snapshot it was given', () => {
    const call = ringing();

    applyEvent(call, 'call.connecting', T0 + 1);

    expect(call.state).toBe('ringing');
  });

  it('refuses events out of order', () => {
    expect(applyEvent(ringing(), 'call.connected', T0)).toMatchObject({ ok: false, code: 'invalid_transition' });
    expect(applyEvent(ringing(), 'call.held', T0)).toMatchObject({ ok: false, code: 'invalid_transition' });
  });

  it('treats anything after ended as call_not_active', () => {
    const ended = applyEvent(ringing(), 'call.ended', T0, 'declined');
    if (!ended.ok) throw new Error('setup');

    expect(applyEvent(ended.call, 'call.connecting', T0)).toMatchObject({ ok: false, code: 'call_not_active' });
    expect(checkCommand(ended.call, 'call.hangup', 'caller')).toMatchObject({ ok: false, code: 'call_not_active' });
  });

  it('requires a reason on call.ended', () => {
    expect(applyEvent(ringing(), 'call.ended', T0)).toMatchObject({ ok: false, code: 'invalid_payload' });
  });

  it('lets only the callee accept or reject, and only the caller cancel', () => {
    const call = ringing();

    expect(checkCommand(call, 'call.accept', 'callee')).toEqual({ ok: true });
    expect(checkCommand(call, 'call.accept', 'caller')).toMatchObject({ ok: false, code: 'forbidden' });
    expect(checkCommand(call, 'call.reject', 'caller')).toMatchObject({ ok: false, code: 'forbidden' });
    expect(checkCommand(call, 'call.cancel', 'caller')).toEqual({ ok: true });
    expect(checkCommand(call, 'call.cancel', 'callee')).toMatchObject({ ok: false, code: 'forbidden' });
  });

  it('allows hangup once accepted but not while ringing', () => {
    expect(checkCommand(ringing(), 'call.hangup', 'caller')).toMatchObject({ ok: false, code: 'invalid_transition' });
    expect(checkCommand(step(ringing(), 'call.connecting'), 'call.hangup', 'callee')).toEqual({ ok: true });
  });

  it('allows hold only while connected and resume only while held', () => {
    const connected = step(ringing(), 'call.connecting', 'call.connected');

    expect(checkCommand(connected, 'call.hold', 'caller')).toEqual({ ok: true });
    expect(checkCommand(connected, 'call.resume', 'caller')).toMatchObject({ ok: false, code: 'invalid_transition' });
    expect(checkCommand(step(connected, 'call.held'), 'call.resume', 'callee')).toEqual({ ok: true });
  });

  it('times out an unanswered call as missed', () => {
    const call = ringing();

    expect(timeoutReason(call, T0 + RING_TIMEOUT_MS - 1)).toBeUndefined();
    expect(timeoutReason(call, T0 + RING_TIMEOUT_MS)).toBe('missed');
  });

  it('times out media setup as failed, measured from accept', () => {
    const accepted = applyEvent(ringing(), 'call.connecting', T0 + 10_000);
    if (!accepted.ok) throw new Error('setup');

    expect(timeoutReason(accepted.call, T0 + 10_000 + CONNECT_TIMEOUT_MS - 1)).toBeUndefined();
    expect(timeoutReason(accepted.call, T0 + 10_000 + CONNECT_TIMEOUT_MS)).toBe('failed');
  });

  it('never times out a connected call', () => {
    const connected = step(ringing(), 'call.connecting', 'call.connected');

    expect(timeoutReason(connected, T0 + 10 * 60 * 60 * 1000)).toBeUndefined();
  });

  it('names each party role and resolves glare to the lower call id', () => {
    const call = ringing();

    expect(roleOf(call, 'u1')).toBe('caller');
    expect(roleOf(call, 'levi')).toBe('callee');
    expect(roleOf(call, 'stranger')).toBeUndefined();
    expect(glareWinner('c_bbb', 'c_aaa')).toBe('c_aaa');
  });
});

describe('DedupeWindow', () => {
  it('admits an id once and forgets the oldest past capacity', () => {
    const window = new DedupeWindow(2);

    expect(window.admit('a')).toBe(true);
    expect(window.admit('a')).toBe(false);
    window.admit('b');
    window.admit('c');
    expect(window.admit('a')).toBe(true);
  });
});
