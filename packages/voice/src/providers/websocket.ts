import WebSocket from 'ws';
import { Pcm16Reader, resample, type PcmFrame } from '../audio.js';
import { ProviderError, type StreamingStt, type StreamingSttSession, type SttResult, type TtsProvider } from './types.js';

/**
 * The ACP Voice Streaming Profile (spec §6.3): a small, documented socket
 * protocol for live STT and TTS. Providers that speak something else get an
 * adapter that maps onto the same interfaces.
 */
export interface WsSttOptions {
  readonly url: string;
  readonly apiKey?: string | undefined;
  readonly language?: string | undefined;
  readonly sampleRate?: number | undefined;
  readonly finishTimeoutMs?: number | undefined;
}

export interface WsTtsOptions {
  readonly url: string;
  readonly apiKey?: string | undefined;
  readonly voice?: string | undefined;
}

export function websocketStt(opts: WsSttOptions): StreamingStt {
  const rate = opts.sampleRate ?? 16_000;
  return {
    kind: 'streaming',
    async open(signal?: AbortSignal): Promise<StreamingSttSession> {
      const ws = await connect(opts.url, opts.apiKey, signal);
      ws.send(JSON.stringify({ type: 'start', encoding: 'pcm_s16le', sample_rate: rate, ...(opts.language ? { language: opts.language } : {}) }));
      const partialListeners: ((text: string) => void)[] = [];
      const finals: string[] = [];
      let failure: ProviderError | null = null;
      let settle: ((r: SttResult) => void) | null = null;
      let fail: ((e: Error) => void) | null = null;

      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        const msg = safeJson(data.toString());
        if (msg?.type === 'partial' && typeof msg.text === 'string') partialListeners.forEach((l) => l(msg.text as string));
        else if (msg?.type === 'final' && typeof msg.text === 'string') finals.push(msg.text);
        else if (msg?.type === 'done') settle?.({ text: finals.join(' ').trim() });
        else if (msg?.type === 'error') {
          failure = new ProviderError(`streaming STT error: ${String(msg.message ?? 'unknown')}`, true);
          fail?.(failure);
        }
      });
      ws.on('close', () => (failure ? fail?.(failure) : settle?.({ text: finals.join(' ').trim() })));

      return {
        push(frame) {
          if (ws.readyState === WebSocket.OPEN) ws.send(Buffer.from(resample(frame, rate).samples.buffer));
        },
        onPartial(listener) {
          partialListeners.push(listener);
        },
        cancel() {
          ws.terminate();
        },
        finish() {
          return new Promise<SttResult>((resolve, reject) => {
            const timer = setTimeout(() => {
              ws.terminate();
              reject(new ProviderError('streaming STT did not finish in time', true));
            }, opts.finishTimeoutMs ?? 10_000);
            settle = (r) => {
              clearTimeout(timer);
              ws.close();
              resolve(r);
            };
            fail = (e) => {
              clearTimeout(timer);
              reject(e);
            };
            if (failure) return fail(failure);
            ws.send(JSON.stringify({ type: 'stop' }));
          });
        },
      };
    },
  };
}

export function websocketTts(opts: WsTtsOptions): TtsProvider {
  return {
    async *synthesize(text: string, signal: AbortSignal): AsyncIterable<PcmFrame> {
      const ws = await connect(opts.url, opts.apiKey, signal);
      const id = Math.random().toString(36).slice(2);
      const queue: (PcmFrame | Error | null)[] = [];
      let wake: (() => void) | null = null;
      const push = (item: PcmFrame | Error | null): void => {
        queue.push(item);
        wake?.();
      };
      const reader = new Pcm16Reader();
      let rate = 0;
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          if (rate > 0) push({ samples: reader.push(Buffer.from(data as Buffer)), sampleRate: rate });
          return;
        }
        const msg = safeJson(data.toString());
        if (msg?.type === 'audio.start' && msg.id === id && typeof msg.sample_rate === 'number') rate = msg.sample_rate;
        else if (msg?.type === 'audio.end' && msg.id === id) push(null);
        else if (msg?.type === 'error') push(new ProviderError(`streaming TTS error: ${String(msg.message ?? 'unknown')}`, true));
      });
      ws.on('close', () => push(null));
      const onAbort = (): void => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'cancel', id }));
        ws.terminate();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      ws.send(JSON.stringify({ type: 'speak', id, text, ...(opts.voice ? { voice: opts.voice } : {}) }));
      try {
        for (;;) {
          if (queue.length === 0) await new Promise<void>((r) => (wake = r));
          wake = null;
          const item = queue.shift();
          if (item === null || item === undefined) return;
          if (item instanceof Error) throw item;
          if (item.samples.length > 0) yield item;
        }
      } finally {
        signal.removeEventListener('abort', onAbort);
        if (ws.readyState === WebSocket.OPEN) ws.close();
      }
    },
  };
}

/** The longest a speech socket may take to open. */
const CONNECT_TIMEOUT_MS = 5_000;

function connect(url: string, apiKey: string | undefined, signal?: AbortSignal): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, apiKey ? { headers: { authorization: `Bearer ${apiKey}` } } : {});
    // A host that drops packets never answers: without this the caller waits on the OS connect timeout (minutes).
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new ProviderError(`speech socket did not open within ${CONNECT_TIMEOUT_MS} ms`, true));
    }, CONNECT_TIMEOUT_MS);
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
    ws.once('error', (err) => reject(new ProviderError(`speech socket failed: ${err.message}`, true)));
  });
}

function safeJson(raw: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(raw) as unknown;
    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
