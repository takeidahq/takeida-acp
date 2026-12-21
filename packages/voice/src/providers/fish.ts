import { Pcm16Reader, type PcmFrame } from '../audio.js';
import { request, trimSlash } from './http.js';
import { ProviderError, type TtsProvider } from './types.js';

/**
 * Speech from Fish Audio's hosted API, over plain HTTP:
 *   POST {baseUrl}/v1/tts   header `model`, json { text, reference_id, format: "pcm", sample_rate }
 * The answer streams raw s16le mono at `sample_rate`, as it is generated.
 */
export const FISH_API = 'https://api.fish.audio';
/** Fish's "S2.1 Pro Free" model. */
export const FISH_DEFAULT_MODEL = 's2.1-pro-free';

export interface FishTtsOptions {
  readonly baseUrl?: string | undefined;
  readonly apiKey: string;
  /** Sent as the `model` header (default `s2.1-pro-free`). */
  readonly model?: string | undefined;
  /** The voice: a Fish model/voice reference id. Not a secret. */
  readonly referenceId: string;
  /** Rate asked for and streamed back (default 24 000 Hz). */
  readonly sampleRate?: number | undefined;
  /** Fish's latency mode: `balanced` trades a little quality for a faster first sound. */
  readonly latency?: 'normal' | 'balanced' | undefined;
  readonly timeoutMs?: number | undefined;
}

export function fishTts(opts: FishTtsOptions): TtsProvider {
  const url = `${trimSlash(opts.baseUrl ?? FISH_API)}/v1/tts`;
  const sampleRate = opts.sampleRate ?? 24_000;
  return {
    async *synthesize(text: string, signal: AbortSignal): AsyncIterable<PcmFrame> {
      const res = await request(
        url,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${opts.apiKey}`,
            'content-type': 'application/json',
            model: opts.model ?? FISH_DEFAULT_MODEL,
          },
          body: JSON.stringify({
            text,
            reference_id: opts.referenceId,
            format: 'pcm',
            sample_rate: sampleRate,
            ...(opts.latency !== undefined ? { latency: opts.latency } : {}),
          }),
        },
        signal,
        opts.timeoutMs ?? 30_000,
      );
      if (res.body === null) throw new ProviderError('speech response had no body', true);
      const reader = new Pcm16Reader();
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        const samples = reader.push(Buffer.from(chunk));
        if (samples.length > 0) yield { samples, sampleRate };
      }
    },
  };
}
