import { randomUUID } from 'node:crypto';
import { ACP_VERSION, type Envelope, type ErrorCode, type MessageType, type PayloadOf } from './protocol.js';

/** Builds an outgoing envelope with a fresh id and timestamp. */
export function makeEnvelope<T extends MessageType>(
  type: T,
  payload: PayloadOf<T>,
  extra: { callId?: string; replyTo?: string; now?: number } = {},
): Envelope<T> {
  return {
    acp: ACP_VERSION,
    id: randomUUID(),
    type,
    ts: extra.now ?? Date.now(),
    ...(extra.callId !== undefined ? { call_id: extra.callId } : {}),
    ...(extra.replyTo !== undefined ? { reply_to: extra.replyTo } : {}),
    payload,
  };
}

export function makeAck(replyTo: string, callId?: string): Envelope<'ack'> {
  return makeEnvelope('ack', { ok: true }, { replyTo, ...(callId !== undefined ? { callId } : {}) });
}

export function makeNack(replyTo: string, code: ErrorCode, message: string, callId?: string): Envelope<'ack'> {
  return makeEnvelope(
    'ack',
    { ok: false, error: { code, message } },
    { replyTo, ...(callId !== undefined ? { callId } : {}) },
  );
}

/**
 * Remembers the last `capacity` message ids seen on one connection so a
 * resent message is processed once (spec §5.1). FIFO eviction.
 */
export class DedupeWindow {
  private readonly seen = new Set<string>();
  private readonly order: string[] = [];

  constructor(private readonly capacity = 1024) {}

  /** True the first time an id is seen, false for a duplicate. */
  admit(id: string): boolean {
    if (this.seen.has(id)) return false;
    this.seen.add(id);
    this.order.push(id);
    if (this.order.length > this.capacity) {
      const oldest = this.order.shift();
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    return true;
  }
}

/** A call id: `c_` plus a random UUID without dashes. */
export function newCallId(): string {
  return `c_${randomUUID().replace(/-/g, '')}`;
}
