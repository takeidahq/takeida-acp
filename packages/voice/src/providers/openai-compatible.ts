import { PIPELINE_RATE, Pcm16Reader, parseWavHeader, resample, toWav, type PcmFrame } from '../audio.js';
import { auth, request, trimSlash } from './http.js';
import { ProviderError, type BatchStt, type SttResult, type TtsProvider } from './types.js';
import { whisperPrompt } from './vocabulary.js';

/**
 * Speech over the OpenAI audio API shape, which Groq, OpenAI, Speaches,
 * Kokoro-FastAPI, LocalAI and others implement:
 *   POST {baseUrl}/audio/transcriptions   (multipart: file, model, language)
 *   POST {baseUrl}/audio/speech           (json: model, input, voice, response_format)
 */
export interface OpenAiSttOptions {
  readonly baseUrl: string;
  readonly apiKey?: string | undefined;
  readonly model: string;
  readonly language?: string | undefined;
  /**
   * Words the speakers use that the model does not know (product names,
   * tools, people), sent as the request's `prompt` so they are spelled as
   * written. See whisperPrompt.
   */
  readonly vocabulary?: readonly string[] | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface OpenAiTtsOptions {
  readonly baseUrl: string;
  readonly apiKey?: string | undefined;
  readonly model: string;
  readonly voice: string;
  /** `pcm` = raw s16le mono at `sampleRate` (OpenAI's pcm is 24 kHz); `wav` is parsed for its rate. */
  readonly format?: 'pcm' | 'wav' | undefined;
  readonly sampleRate?: number | undefined;
  readonly speed?: number | undefined;
  /**
   * OpenAI's `instructions` field: a plain description of how to speak. On
   * engines that design a voice per request (e.g. OmniVoice behind
   * VoiceStudio), a fixed description is what keeps one speaker across
   * sentences; without it each sentence can come out as a different voice.
   */
  readonly instructions?: string | undefined;
  /**
   * Provider-specific request fields sent as-is, e.g. VoiceStudio's `seed`,
   * which pins one speaker for a designed voice. Standard fields win on a clash.
   */
  readonly extra?: Readonly<Record<string, unknown>> | undefined;
  readonly timeoutMs?: number | undefined;
}

export function openAiCompatibleStt(opts: OpenAiSttOptions): BatchStt {
  const url = `${trimSlash(opts.baseUrl)}/audio/transcriptions`;
  const prompt = whisperPrompt(opts.vocabulary);
  return {
    kind: 'batch',
    async transcribe(audio: PcmFrame, signal?: AbortSignal): Promise<SttResult> {
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(toWav(resample(audio, PIPELINE_RATE)))], { type: 'audio/wav' }), 'turn.wav');
      form.append('model', opts.model);
      form.append('response_format', 'json');
      if (opts.language) form.append('language', opts.language);
      if (prompt !== undefined) form.append('prompt', prompt);
      const res = await request(url, { method: 'POST', body: form, headers: auth(opts.apiKey) }, signal, opts.timeoutMs ?? 30_000);
      const body = (await res.json()) as { text?: unknown; language?: unknown };
      if (typeof body.text !== 'string') throw new ProviderError('transcription response had no text', false);
      return { text: body.text.trim(), ...(typeof body.language === 'string' ? { language: body.language } : {}) };
    },
  };
}

export function openAiCompatibleTts(opts: OpenAiTtsOptions): TtsProvider {
  const url = `${trimSlash(opts.baseUrl)}/audio/speech`;
  const format = opts.format ?? 'pcm';
  return {
    async *synthesize(text: string, signal: AbortSignal): AsyncIterable<PcmFrame> {
      const res = await request(
        url,
        {
          method: 'POST',
          headers: { ...auth(opts.apiKey), 'content-type': 'application/json' },
          body: JSON.stringify({
            ...opts.extra,
            model: opts.model,
            input: text,
            voice: opts.voice,
            response_format: format,
            ...(opts.speed !== undefined ? { speed: opts.speed } : {}),
            ...(opts.instructions !== undefined ? { instructions: opts.instructions } : {}),
          }),
        },
        signal,
        opts.timeoutMs ?? 30_000,
      );
      if (res.body === null) throw new ProviderError('speech response had no body', true);

      const reader = new Pcm16Reader();
      let sampleRate = format === 'pcm' ? (opts.sampleRate ?? 24_000) : 0;
      let header = Buffer.alloc(0);
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        let bytes = Buffer.from(chunk);
        if (sampleRate === 0) {
          // WAV: hold bytes until the header (fmt + data chunk start) has arrived.
          header = Buffer.concat([header, bytes]);
          const parsed = parseWavHeader(header);
          if (parsed === null) {
            if (header.length > 64 * 1024) throw new ProviderError('could not find WAV data chunk', false);
            continue;
          }
          sampleRate = parsed.sampleRate;
          bytes = header.subarray(parsed.dataOffset);
        }
        const samples = reader.push(bytes);
        if (samples.length > 0) yield { samples, sampleRate };
      }
    },
  };
}
