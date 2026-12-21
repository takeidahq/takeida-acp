import { pathToFileURL } from 'node:url';
import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { PromptConfigSchema } from '../prompts.js';
import { SileroVadModel } from '../silero-vad.js';
import { EnergyVad, type Vad } from '../vad.js';
import { fishTts } from './fish.js';
import { openAiCompatibleStt, openAiCompatibleTts } from './openai-compatible.js';
import type { SttProvider, TtsProvider } from './types.js';
import { VocabularySchema } from './vocabulary.js';
import { voiceStudioStreamingStt } from './voicestudio.js';
import { websocketStt, websocketTts } from './websocket.js';

/** Keys are named by environment variable, never written into config (spec §6.2). */
const apiKeyEnv = z.string().regex(/^[A-Z_][A-Z0-9_]*$/, 'apiKeyEnv must be an environment variable name').optional();
const custom = z.object({ kind: z.literal('custom'), module: z.string().min(1), options: z.record(z.unknown()).optional() });

export const SttConfigSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('openai-compatible'),
    baseUrl: z.string().url(),
    apiKeyEnv,
    model: z.string().min(1),
    language: z.string().min(2).max(10).optional(),
    /** Words the speakers use that the model does not know, sent as a hint with each turn (see whisperPrompt). */
    vocabulary: VocabularySchema.optional(),
    timeoutMs: z.number().int().positive().optional(),
  }),
  z.object({
    kind: z.literal('websocket'),
    url: z.string().url(),
    apiKeyEnv,
    language: z.string().min(2).max(10).optional(),
    sampleRate: z.number().int().positive().optional(),
  }),
  z.object({
    kind: z.literal('voicestudio-stream'),
    /** VoiceStudio root, e.g. http://<host>:<port>. */
    baseUrl: z.string().url(),
    apiKeyEnv,
    model: z.string().min(1).optional(),
    language: z.string().min(2).max(10).optional(),
    /** How long the stream may take to open before the turn goes over HTTP instead (default 4 s). */
    connectTimeoutMs: z.number().int().positive().optional(),
  }),
  custom,
]);

export const TtsConfigSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('openai-compatible'),
    baseUrl: z.string().url(),
    apiKeyEnv,
    model: z.string().min(1),
    voice: z.string().min(1),
    format: z.enum(['pcm', 'wav']).optional(),
    sampleRate: z.number().int().positive().optional(),
    speed: z.number().positive().max(4).optional(),
    instructions: z.string().min(1).max(500).optional(),
    extra: z.record(z.unknown()).optional(),
    timeoutMs: z.number().int().positive().optional(),
  }),
  z.object({ kind: z.literal('websocket'), url: z.string().url(), apiKeyEnv, voice: z.string().optional() }),
  z.object({
    /** Fish Audio's hosted TTS (see fish.ts). Its key is required. */
    kind: z.literal('fish'),
    baseUrl: z.string().url().optional(),
    apiKeyEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/, 'apiKeyEnv must be an environment variable name'),
    /** The `model` header, e.g. `s2.1-pro-free` (the default). */
    model: z.string().min(1).optional(),
    /** The Fish voice/model reference id. */
    referenceId: z.string().min(1),
    sampleRate: z.number().int().positive().optional(),
    latency: z.enum(['normal', 'balanced']).optional(),
    timeoutMs: z.number().int().positive().optional(),
  }),
  custom,
]);

/** Speech detection: `silero` (neural, tells voice from noise) or `energy` (loudness only, no dependencies). */
export const VadConfigSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('silero'),
    modelPath: z.string().min(1),
    threshold: z.number().min(0.05).max(0.95).optional(),
  }),
  z.object({ kind: z.literal('energy') }),
]);

/** How speech is generated: the wait for a sentence's first audio, retries, and how far generation runs ahead. */
export const SpeakingConfigSchema = z.object({
  firstAudioTimeoutMs: z.number().int().min(1_000).max(120_000).optional(),
  retries: z.number().int().min(0).max(3).optional(),
  lookahead: z.number().int().min(1).max(4).optional(),
});

/**
 * When a turn starts and ends, and when the caller cuts the agent off. Every
 * field has a default (in parentheses); set only what you want to change.
 */
export const TurnTakingConfigSchema = z.object({
  /** Silence that ends the caller's turn (700 ms). */
  endSilenceMs: z.number().int().min(200).max(5_000).optional(),
  /** Extra wait when the turn ends on an unfinished word like "and" (600 ms). */
  hesitationMs: z.number().int().min(0).max(5_000).optional(),
  /** Longest single turn before it is cut (30 000 ms). */
  maxTurnMs: z.number().int().min(2_000).max(120_000).optional(),
  /** Less speech than this is noise, not a turn (250 ms). */
  minSpeechMs: z.number().int().min(50).max(2_000).optional(),
  /** Audio kept from before speech starts (200 ms). */
  preRollMs: z.number().int().min(0).max(1_000).optional(),
  /** Words that mean "not done yet" at the end of a turn (English list). */
  unfinishedWords: z.array(z.string().min(1).max(40)).max(100).optional(),
  /** Caller speech over the agent longer than this interrupts it (500 ms). */
  bargeInMs: z.number().int().min(100).max(3_000).optional(),
  /** Caller audio ignored this long after the agent starts talking (150 ms). */
  onsetGuardMs: z.number().int().min(0).max(1_000).optional(),
});

export const SpeechConfigSchema = z.object({
  stt: SttConfigSchema,
  tts: TtsConfigSchema,
  vad: VadConfigSchema.optional(),
  speaking: SpeakingConfigSchema.optional(),
  turnTaking: TurnTakingConfigSchema.optional(),
  /** The placeholder recordings (voicemail, notices); bundled female set by default. */
  prompts: PromptConfigSchema.optional(),
});

export type SttConfig = z.infer<typeof SttConfigSchema>;
export type TtsConfig = z.infer<typeof TtsConfigSchema>;
export type SpeechConfig = z.infer<typeof SpeechConfigSchema>;
export type VadConfig = z.infer<typeof VadConfigSchema>;
export type TurnTakingConfig = z.infer<typeof TurnTakingConfigSchema>;

/**
 * Loads what the VAD needs once (a Silero model is shared) and returns a
 * factory: each call gets its own detector state.
 */
export async function createVadFactory(config: VadConfig | undefined): Promise<() => Vad> {
  if (config === undefined || config.kind === 'energy') return () => new EnergyVad();
  const model = await SileroVadModel.load(config.modelPath);
  return () => model.createVad(config.threshold !== undefined ? { threshold: config.threshold } : {});
}

type Env = Readonly<Record<string, string | undefined>>;

function key(name: string | undefined, env: Env): string | undefined {
  if (name === undefined) return undefined;
  const value = env[name];
  if (value === undefined || value.length === 0) throw new Error(`speech config names ${name}, but it is not set`);
  return value;
}

export async function createStt(config: SttConfig, env: Env = process.env): Promise<SttProvider> {
  switch (config.kind) {
    case 'openai-compatible':
      return openAiCompatibleStt({ ...config, apiKey: key(config.apiKeyEnv, env) });
    case 'websocket':
      return websocketStt({ ...config, apiKey: key(config.apiKeyEnv, env) });
    case 'voicestudio-stream':
      return voiceStudioStreamingStt({ ...config, apiKey: key(config.apiKeyEnv, env) });
    case 'custom':
      return loadCustom<SttProvider>(config.module, config.options);
  }
}

export async function createTts(config: TtsConfig, env: Env = process.env): Promise<TtsProvider> {
  switch (config.kind) {
    case 'openai-compatible':
      return openAiCompatibleTts({ ...config, apiKey: key(config.apiKeyEnv, env) });
    case 'websocket':
      return websocketTts({ ...config, apiKey: key(config.apiKeyEnv, env) });
    case 'fish': {
      const { apiKeyEnv, ...rest } = config;
      return fishTts({ ...rest, apiKey: key(apiKeyEnv, env) as string });
    }
    case 'custom':
      return loadCustom<TtsProvider>(config.module, config.options);
  }
}

/** A custom provider module default-exports `(options) => provider | Promise<provider>`. */
async function loadCustom<T>(module: string, options: Record<string, unknown> | undefined): Promise<T> {
  const spec = module.startsWith('.') || isAbsolute(module) ? pathToFileURL(resolve(module)).href : module;
  const mod = (await import(spec)) as { default?: (o: Record<string, unknown>) => T | Promise<T> };
  if (typeof mod.default !== 'function') throw new Error(`custom speech module ${module} has no default export factory`);
  return mod.default(options ?? {});
}
