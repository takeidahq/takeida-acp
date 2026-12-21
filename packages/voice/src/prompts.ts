import { readFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { PIPELINE_RATE, parseWavHeader, Pcm16Reader, resample, type PcmFrame } from './audio.js';

/**
 * Placeholder recordings a harness plays when it cannot answer live (see
 * prompts/README.md). Every name exists in both bundled sets.
 */
export const PROMPT_NAMES = ['unavailable', 'voicemail-saved', 'trouble', 'paused', 'restarting'] as const;
export type PromptName = (typeof PROMPT_NAMES)[number];
export type PromptVoice = 'female' | 'male';

/**
 * Which recordings to use. `voice` picks a bundled set (female by default);
 * `dir` replaces the set with a folder of `<name>.wav` files; `files`
 * replaces single recordings. Later wins: files over dir over voice.
 */
export const PromptConfigSchema = z.object({
  voice: z.enum(['female', 'male']).optional(),
  dir: z.string().min(1).optional(),
  files: z.record(z.enum(PROMPT_NAMES), z.string().min(1)).optional(),
});
export type PromptConfig = z.infer<typeof PromptConfigSchema>;

/** Where the bundled sets live when this package is used as published. */
export const BUNDLED_PROMPTS_DIR = fileURLToPath(new URL('../prompts/', import.meta.url));

/** The loaded recordings for one harness, at the pipeline rate. */
export class PromptLibrary {
  private constructor(private readonly clips: ReadonlyMap<PromptName, PcmFrame>) {}

  /**
   * Loads every recording up front, so a missing or broken file fails at
   * startup rather than in the middle of a call. `bundledDir` is for
   * harnesses that bundle this package and ship the sets elsewhere.
   */
  static async load(config: PromptConfig = {}, bundledDir: string = BUNDLED_PROMPTS_DIR): Promise<PromptLibrary> {
    const setDir = config.dir !== undefined ? resolve(config.dir) : join(bundledDir, config.voice ?? 'female');
    const clips = new Map<PromptName, PcmFrame>();
    for (const name of PROMPT_NAMES) {
      const override = config.files?.[name];
      const path = override !== undefined ? (isAbsolute(override) ? override : resolve(override)) : join(setDir, `${name}.wav`);
      clips.set(name, await readPrompt(path));
    }
    return new PromptLibrary(clips);
  }

  get(name: PromptName): PcmFrame {
    const clip = this.clips.get(name);
    if (clip === undefined) throw new Error(`no recording named ${name}`);
    return clip;
  }
}

/** A short sine tone, e.g. the voicemail beep. */
export function tone(ms = 400, hz = 880, amplitude = 6000, sampleRate = PIPELINE_RATE): PcmFrame {
  const n = Math.round((sampleRate * ms) / 1000);
  const fade = Math.min(n / 2, Math.round(sampleRate * 0.01));
  const samples = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const edge = Math.min(1, i / fade, (n - 1 - i) / fade);
    samples[i] = Math.round(Math.sin((2 * Math.PI * hz * i) / sampleRate) * amplitude * edge);
  }
  return { samples, sampleRate };
}

async function readPrompt(path: string): Promise<PcmFrame> {
  let buf: Buffer;
  try {
    buf = await readFile(path);
  } catch (err) {
    throw new Error(`call recording ${path} could not be read: ${(err as Error).message}`);
  }
  const header = parseWavHeader(buf);
  if (header === null) throw new Error(`call recording ${path} is not a 16-bit mono WAV`);
  const samples = new Pcm16Reader().push(buf.subarray(header.dataOffset));
  if (samples.length === 0) throw new Error(`call recording ${path} is empty`);
  return resample({ samples, sampleRate: header.sampleRate }, PIPELINE_RATE);
}
