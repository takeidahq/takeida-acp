import { z } from 'zod';

/** Protocol version this package speaks. */
export const ACP_VERSION = '0.1';

/** Largest envelope accepted on the wire, in bytes (spec §5.1). */
export const MAX_ENVELOPE_BYTES = 64 * 1024;

const id = z.string().min(1).max(128);
const callId = z.string().regex(/^c_[A-Za-z0-9_-]{6,120}$/, 'call_id must look like c_<id>');

export const PartySchema = z.object({
  kind: z.enum(['user', 'agent']),
  id,
  display_name: z.string().max(200).optional(),
});
export type Party = z.infer<typeof PartySchema>;

export const MediaTransportSchema = z.enum(['livekit']);
export type MediaTransport = z.infer<typeof MediaTransportSchema>;

export const EndReasonSchema = z.enum([
  'completed',
  'declined',
  'busy',
  'cancelled',
  'missed',
  'failed',
  'disconnected',
  'unavailable',
]);
export type EndReason = z.infer<typeof EndReasonSchema>;

export const ErrorCodeSchema = z.enum([
  'unauthorized',
  'forbidden',
  'version_unsupported',
  'unsupported_type',
  'invalid_payload',
  'call_not_found',
  'call_not_active',
  'invalid_transition',
  'busy',
  'rate_limited',
  'internal',
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

const AcpErrorBody = z.object({ code: ErrorCodeSchema, message: z.string().max(1000) });

/**
 * Payload schema per message type. The envelope's `type` selects the schema;
 * unknown payload fields are stripped, not rejected, so newer peers stay compatible.
 */
export const PayloadSchemas = {
  // Session
  hello: z.object({
    agent_id: id,
    versions: z.array(z.string()).min(1),
    capabilities: z.object({
      inbound: z.boolean(),
      outbound: z.boolean(),
      media: z.array(MediaTransportSchema),
      chat: z.boolean(),
    }),
    resume_session_id: id.optional(),
  }),
  welcome: z.object({ session_id: id, version: z.string(), heartbeat_ms: z.number().int().positive() }),
  ping: z.object({}),
  pong: z.object({}),
  ack: z.object({ ok: z.boolean(), error: AcpErrorBody.optional() }),
  error: AcpErrorBody,
  'presence.set': z.object({ status: z.enum(['available', 'busy', 'dnd']) }),
  'chat.message': z.object({
    chat_id: id,
    from: PartySchema,
    text: z.string().min(1).max(16_000),
    message_id: id,
  }),

  // Call commands
  'call.invite': z.object({
    from: PartySchema,
    to: PartySchema,
    media: z.object({
      audio: z.boolean(),
      video: z.boolean(),
      transports: z.array(MediaTransportSchema).min(1),
    }),
    context: z.object({ chat_id: id }).optional(),
  }),
  'call.accept': z.object({ transport: MediaTransportSchema }),
  'call.reject': z.object({ reason: z.enum(['declined', 'busy', 'unavailable']) }),
  'call.cancel': z.object({}),
  'call.hangup': z.object({}),
  'call.hold': z.object({}),
  'call.resume': z.object({}),

  // Call events (platform-authored)
  'call.ringing': z.object({}),
  'call.connecting': z.object({
    media: z.object({
      transport: MediaTransportSchema,
      url: z.string().url(),
      room: id,
      token: z.string().min(1),
      expires_at: z.number().int().positive(),
    }),
  }),
  'call.connected': z.object({}),
  'call.held': z.object({ by: PartySchema.optional() }),
  'call.resumed': z.object({}),
  'call.ended': z.object({ reason: EndReasonSchema, by: PartySchema.optional() }),
} as const;

export type MessageType = keyof typeof PayloadSchemas;
export type PayloadOf<T extends MessageType> = z.infer<(typeof PayloadSchemas)[T]>;

export const CALL_COMMANDS = [
  'call.invite',
  'call.accept',
  'call.reject',
  'call.cancel',
  'call.hangup',
  'call.hold',
  'call.resume',
] as const satisfies readonly MessageType[];

export const CALL_EVENTS = [
  'call.ringing',
  'call.connecting',
  'call.connected',
  'call.held',
  'call.resumed',
  'call.ended',
] as const satisfies readonly MessageType[];

export type CallCommandType = (typeof CALL_COMMANDS)[number];
export type CallEventType = (typeof CALL_EVENTS)[number];

const CALL_SCOPED = new Set<string>([...CALL_COMMANDS, ...CALL_EVENTS]);
const REPLIES = new Set<string>(['ack', 'error']);

export interface Envelope<T extends MessageType = MessageType> {
  readonly acp: string;
  readonly id: string;
  readonly type: T;
  readonly ts: number;
  readonly call_id?: string;
  readonly reply_to?: string;
  readonly payload: PayloadOf<T>;
}

const EnvelopeShape = z.object({
  acp: z.string(),
  id,
  type: z.string(),
  ts: z.number().int().nonnegative(),
  call_id: callId.optional(),
  reply_to: id.optional(),
  payload: z.unknown(),
});

export type ParseResult =
  | { readonly ok: true; readonly envelope: Envelope }
  | { readonly ok: false; readonly code: ErrorCode; readonly message: string; readonly id?: string };

/**
 * Validates one raw wire frame. Never throws: every failure comes back as an
 * error code the caller can send to the peer (spec §5.1, §5.6).
 */
export function parseEnvelope(raw: string): ParseResult {
  if (Buffer.byteLength(raw, 'utf8') > MAX_ENVELOPE_BYTES) {
    return { ok: false, code: 'invalid_payload', message: `envelope exceeds ${MAX_ENVELOPE_BYTES} bytes` };
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, code: 'invalid_payload', message: 'envelope is not valid JSON' };
  }
  const shape = EnvelopeShape.safeParse(json);
  if (!shape.success) {
    return { ok: false, code: 'invalid_payload', message: formatIssues(shape.error) };
  }
  const env = shape.data;
  if (env.acp !== ACP_VERSION) {
    return { ok: false, code: 'version_unsupported', message: `unsupported acp version ${env.acp}`, id: env.id };
  }
  if (!isMessageType(env.type)) {
    return { ok: false, code: 'unsupported_type', message: `unknown message type ${env.type}`, id: env.id };
  }
  if (CALL_SCOPED.has(env.type) && env.call_id === undefined) {
    return { ok: false, code: 'invalid_payload', message: `${env.type} requires call_id`, id: env.id };
  }
  if (REPLIES.has(env.type) && env.reply_to === undefined) {
    return { ok: false, code: 'invalid_payload', message: `${env.type} requires reply_to`, id: env.id };
  }
  const payload = PayloadSchemas[env.type].safeParse(env.payload);
  if (!payload.success) {
    return { ok: false, code: 'invalid_payload', message: formatIssues(payload.error), id: env.id };
  }
  return { ok: true, envelope: { ...env, type: env.type, payload: payload.data } as Envelope };
}

export function isMessageType(type: string): type is MessageType {
  return Object.prototype.hasOwnProperty.call(PayloadSchemas, type);
}

export function isCallCommand(type: MessageType): type is CallCommandType {
  return (CALL_COMMANDS as readonly string[]).includes(type);
}

export function isCallEvent(type: MessageType): type is CallEventType {
  return (CALL_EVENTS as readonly string[]).includes(type);
}

function formatIssues(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
}
