import WebSocket from 'ws';
import { PIPELINE_RATE, concat, resample, type PcmFrame } from '../audio.js';
import { openAiCompatibleStt } from './openai-compatible.js';
import { ProviderError, type BatchStt, type StreamingStt, type StreamingSttSession, type SttResult } from './types.js';

/**
 * VoiceStudio's live transcription (protocol `voicestudio.speech.v1`):
 *   ws <base>/v1/audio/transcriptions/stream?pcm=1&sr=16000[&model=…]
 *   → binary PCM s16le frames, then {"type":"input_audio.end"}
 *   ← {"type":"partial","text"} … {"type":"final","final_kind":"utterance"|"summary","text"}
 *
 * Audio is transcribed while the caller speaks; the turn's text is the
 * closing `summary` final. Partials only steer turn detection, the harness
 * still receives one finished turn.
 */
export interface VoiceStudioSttOptions {
  /** VoiceStudio root, e.g. http://<host>:<port> (http or ws scheme). */
  readonly baseUrl: string;
  readonly apiKey?: string | undefined;
  /** A specific streaming ASR model (e.g. a Sherpa-ONNX one); VoiceStudio's active engine when unset. */
  readonly model?: string | undefined;
  /**
   * The language spoken. The stream cannot be told it, so a turn that comes
   * back in another script (Whisper misreading a short word) is transcribed
   * again over HTTP with this language forced.
   */
  readonly language?: string | undefined;
  readonly finishTimeoutMs?: number | undefined;
  /** The longest the stream may take to open before the turn goes over HTTP instead. */
  readonly connectTimeoutMs?: number | undefined;
}

const RATE = PIPELINE_RATE;

export function voiceStudioStreamingStt(opts: VoiceStudioSttOptions): StreamingStt {
  const root = opts.baseUrl.replace(/\/+$/, '');
  const wsRoot = root.replace(/^http/, 'ws');
  const query = `pcm=1&sr=${RATE}${opts.model ? `&model=${encodeURIComponent(opts.model)}` : ''}`;
  // The same server's HTTP transcription: used when the stream cannot be
  // opened, fails, returns nothing, or answers in the wrong script.
  const fallback = openAiCompatibleStt({ baseUrl: `${root.replace(/^ws/, 'http')}/v1`, apiKey: opts.apiKey, model: 'whisper-1', language: opts.language });

  return {
    kind: 'streaming',
    async open(signal?: AbortSignal): Promise<StreamingSttSession> {
      let ws: WebSocket;
      try {
        ws = await connect(`${wsRoot}/v1/audio/transcriptions/stream?${query}`, opts.apiKey, opts.connectTimeoutMs ?? 4_000, signal);
      } catch (err) {
        if (signal?.aborted) throw err;
        // No stream: keep the caller's audio and transcribe the turn over HTTP when it ends.
        return bufferedSession(fallback, `stream did not open: ${(err as Error).message}`);
      }
      const partialListeners: ((text: string) => void)[] = [];
      const utterances: string[] = [];
      const audio: PcmFrame[] = [];
      let summary: string | null = null;
      let failure: ProviderError | null = null;
      let settle: (() => void) | null = null;

      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        const msg = parse(data.toString());
        if (msg === null) return;
        if (msg.type === 'partial' && typeof msg.text === 'string') {
          partialListeners.forEach((l) => l(msg.text as string));
        } else if (msg.type === 'final' && typeof msg.text === 'string') {
          if (msg.final_kind === 'summary') {
            summary = msg.text;
            settle?.();
          } else {
            utterances.push(msg.text);
          }
        } else if (msg.type === 'error') {
          failure = new ProviderError(`VoiceStudio streaming STT: ${String(msg.message ?? msg.kind ?? 'error')}`, true);
          settle?.();
        }
      });
      ws.on('close', () => settle?.());

      const text = (): string => (summary ?? utterances.join(' ')).trim();

      return {
        push(frame) {
          const pcm = resample(frame, RATE);
          audio.push(pcm);
          if (ws.readyState === WebSocket.OPEN) ws.send(Buffer.from(pcm.samples.buffer, pcm.samples.byteOffset, pcm.samples.byteLength));
        },
        onPartial(listener) {
          partialListeners.push(listener);
        },
        cancel() {
          ws.terminate();
        },
        async finish(): Promise<SttResult> {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, opts.finishTimeoutMs ?? 15_000);
            settle = () => {
              clearTimeout(timer);
              resolve();
            };
            if (summary !== null || failure !== null || ws.readyState !== WebSocket.OPEN) return settle();
            ws.send(JSON.stringify({ type: 'input_audio.end' }));
          });
          if (ws.readyState === WebSocket.OPEN) ws.close();
          const heard = text();
          const wrongScript = opts.language !== undefined && heard.length > 0 && !matchesLanguageScript(heard, opts.language);
          const streamError = failure as ProviderError | null;
          const why =
            streamError !== null
              ? `stream failed: ${streamError.message}`
              : wrongScript
                ? 'stream answered in another script'
                : summary === null && utterances.length === 0
                  ? 'stream returned no transcript'
                  : null;
          if (why !== null && audio.length > 0) return { ...(await fallback.transcribe(concat(audio))), fallback: why };
          if (streamError !== null) throw streamError;
          return { text: heard };
        },
      };
    },
  };
}

/** Languages written in Latin script; a transcript of one of these should contain no other script's letters. */
const LATIN_LANGUAGES = new Set(['en', 'fr', 'de', 'es', 'it', 'pt', 'nl', 'sv', 'da', 'no', 'fi', 'pl', 'cs', 'ro', 'hu', 'tr', 'id', 'ms', 'sw', 'yo', 'ha', 'ig']);

/** False when a Latin-script language came back with letters from another script. Unknown languages always pass. */
export function matchesLanguageScript(text: string, language: string): boolean {
  if (!LATIN_LANGUAGES.has(language.toLowerCase().slice(0, 2))) return true;
  for (const ch of text) {
    if (/\p{L}/u.test(ch) && !/\p{Script=Latin}/u.test(ch)) return false;
  }
  return true;
}

/** A session with no socket behind it: it keeps the turn's audio and transcribes it over HTTP at the end. */
function bufferedSession(fallback: BatchStt, why: string): StreamingSttSession {
  const audio: PcmFrame[] = [];
  let cancelled = false;
  return {
    push(frame) {
      if (!cancelled) audio.push(resample(frame, RATE));
    },
    onPartial() {
      // No stream, so no partial transcripts.
    },
    cancel() {
      cancelled = true;
      audio.length = 0;
    },
    async finish(): Promise<SttResult> {
      if (audio.length === 0) return { text: '', fallback: why };
      return { ...(await fallback.transcribe(concat(audio))), fallback: why };
    },
  };
}

function connect(url: string, apiKey: string | undefined, timeoutMs: number, signal?: AbortSignal): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, apiKey ? { headers: { authorization: `Bearer ${apiKey}` } } : {});
    // A host that drops packets never answers: without this the turn waits on the OS connect timeout (minutes).
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new ProviderError(`VoiceStudio stream did not open within ${timeoutMs} ms`, true));
    }, timeoutMs);
    const onAbort = (): void => {
      clearTimeout(timer);
      ws.terminate();
      reject(new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    ws.once('close', () => clearTimeout(timer));
    ws.once('open', () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(ws);
    });
    ws.once('unexpected-response', (_req, res) => {
      const status = res.statusCode ?? 0;
      reject(new ProviderError(`VoiceStudio refused the stream (HTTP ${status})`, status >= 500));
    });
    ws.once('error', (err) => reject(new ProviderError(`VoiceStudio stream failed: ${err.message}`, true)));
  });
}

function parse(raw: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(raw) as unknown;
    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
