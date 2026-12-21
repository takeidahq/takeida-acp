import { describe, expect, it } from 'vitest';
import { MAX_ENVELOPE_BYTES, makeEnvelope, newCallId, parseEnvelope } from '../src/index.js';

const user = { kind: 'user', id: 'u1' } as const;
const agent = { kind: 'agent', id: 'levi' } as const;

function wire(obj: unknown): string {
  return JSON.stringify(obj);
}

describe('parseEnvelope', () => {
  it('accepts a valid call.invite and keeps its payload', () => {
    const env = makeEnvelope(
      'call.invite',
      { from: user, to: agent, media: { audio: true, video: false, transports: ['livekit'] }, context: { chat_id: 'phone-1' } },
      { callId: newCallId() },
    );

    const result = parseEnvelope(wire(env));

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.envelope.type).toBe('call.invite');
      expect(result.envelope.payload).toEqual(env.payload);
    }
  });

  it('rejects text that is not JSON', () => {
    const result = parseEnvelope('{not json');

    expect(result).toMatchObject({ ok: false, code: 'invalid_payload' });
  });

  it('rejects an envelope over the size cap', () => {
    const big = wire({ acp: '0.1', id: 'x', type: 'ping', ts: 1, payload: { pad: 'a'.repeat(MAX_ENVELOPE_BYTES) } });

    expect(parseEnvelope(big)).toMatchObject({ ok: false, code: 'invalid_payload' });
  });

  it('rejects another protocol version with version_unsupported', () => {
    const result = parseEnvelope(wire({ acp: '9.9', id: 'm1', type: 'ping', ts: 1, payload: {} }));

    expect(result).toMatchObject({ ok: false, code: 'version_unsupported', id: 'm1' });
  });

  it('rejects an unknown type with unsupported_type', () => {
    const result = parseEnvelope(wire({ acp: '0.1', id: 'm1', type: 'call.teleport', ts: 1, payload: {} }));

    expect(result).toMatchObject({ ok: false, code: 'unsupported_type' });
  });

  it('requires call_id on call-scoped messages', () => {
    const result = parseEnvelope(wire({ acp: '0.1', id: 'm1', type: 'call.hangup', ts: 1, payload: {} }));

    expect(result).toMatchObject({ ok: false, code: 'invalid_payload' });
  });

  it('requires reply_to on acks', () => {
    const result = parseEnvelope(wire({ acp: '0.1', id: 'm1', type: 'ack', ts: 1, payload: { ok: true } }));

    expect(result).toMatchObject({ ok: false, code: 'invalid_payload' });
  });

  it('rejects a payload that breaks its schema', () => {
    const result = parseEnvelope(
      wire({ acp: '0.1', id: 'm1', type: 'call.reject', ts: 1, call_id: newCallId(), payload: { reason: 'grumpy' } }),
    );

    expect(result).toMatchObject({ ok: false, code: 'invalid_payload' });
  });

  it('strips unknown payload fields instead of rejecting them', () => {
    const result = parseEnvelope(
      wire({ acp: '0.1', id: 'm1', type: 'call.hangup', ts: 1, call_id: newCallId(), payload: { future: 1 } }),
    );

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.envelope.payload).toEqual({});
  });

  it('rejects a malformed call_id', () => {
    const result = parseEnvelope(wire({ acp: '0.1', id: 'm1', type: 'call.hangup', ts: 1, call_id: 'nope', payload: {} }));

    expect(result).toMatchObject({ ok: false, code: 'invalid_payload' });
  });
});
