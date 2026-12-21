import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import {
  ProviderError,
  SpeechConfigSchema,
  createStt,
  createTts,
  fishTts,
  openAiCompatibleStt,
  openAiCompatibleTts,
  toWav,
  websocketStt,
  websocketTts,
  type PcmFrame,
} from '../src/index.js';
import { speech } from './helpers.js';

const servers: { close(cb?: () => void): void }[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

async function http(handler: (req: IncomingMessage, body: Buffer) => { status: number; type: string; body: Buffer | string; chunks?: Buffer[] }): Promise<string> {
  const server: Server = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const c of req) parts.push(c as Buffer);
    const out = handler(req, Buffer.concat(parts));
    res.writeHead(out.status, { 'content-type': out.type });
    if (out.chunks) for (const c of out.chunks) res.write(c);
    res.end(out.body);
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
}

async function collect(it: AsyncIterable<PcmFrame>): Promise<{ samples: number; rate: number }> {
  let samples = 0;
  let rate = 0;
  for await (const f of it) {
    samples += f.samples.length;
    rate = f.sampleRate;
  }
  return { samples, rate };
}

describe('openai-compatible STT', () => {
  it('posts a WAV with model and language, sends the key, and returns the text', async () => {
    let seen = { auth: '', body: '' };
    const base = await http((req, body) => {
      seen = { auth: req.headers.authorization ?? '', body: body.toString('latin1') };
      return { status: 200, type: 'application/json', body: JSON.stringify({ text: ' hello agent ' }) };
    });

    const result = await openAiCompatibleStt({ baseUrl: base, apiKey: 'k1', model: 'whisper-large-v3-turbo', language: 'en' }).transcribe(speech(200)[0]!);

    expect(result.text).toBe('hello agent');
    expect(seen.auth).toBe('Bearer k1');
    expect(seen.body).toContain('name="model"\r\n\r\nwhisper-large-v3-turbo');
    expect(seen.body).toContain('name="language"\r\n\r\nen');
    expect(seen.body).toContain('RIFF');
  });

  it('marks 5xx as retryable and 4xx as not', async () => {
    const base5 = await http(() => ({ status: 503, type: 'text/plain', body: 'busy' }));
    const base4 = await http(() => ({ status: 401, type: 'text/plain', body: 'bad key' }));
    const frame = speech(100)[0]!;

    await expect(openAiCompatibleStt({ baseUrl: base5, model: 'm' }).transcribe(frame)).rejects.toMatchObject({ retryable: true });
    await expect(openAiCompatibleStt({ baseUrl: base4, model: 'm' }).transcribe(frame)).rejects.toMatchObject({ retryable: false });
  });
});

describe('openai-compatible TTS', () => {
  it('streams raw PCM at the configured rate, including odd-sized chunks', async () => {
    let request: Record<string, unknown> = {};
    const base = await http((_req, body) => {
      request = JSON.parse(body.toString());
      const pcm = Buffer.alloc(4800);
      return { status: 200, type: 'application/octet-stream', chunks: [pcm.subarray(0, 1001), pcm.subarray(1001)], body: '' };
    });

    const out = await collect(
      openAiCompatibleTts({
        baseUrl: base,
        model: 'kokoro',
        voice: 'af_heart',
        instructions: 'calm, female',
        extra: { seed: 4242, model: 'ignored' },
      }).synthesize('Hi.', new AbortController().signal),
    );

    expect(request).toMatchObject({ model: 'kokoro', input: 'Hi.', voice: 'af_heart', response_format: 'pcm', instructions: 'calm, female', seed: 4242 });
    expect(out).toEqual({ samples: 2400, rate: 24000 });
  });

  it('reads the sample rate from a WAV response', async () => {
    const wav = toWav({ samples: new Int16Array(2205), sampleRate: 22050 });
    const base = await http(() => ({ status: 200, type: 'audio/wav', chunks: [wav.subarray(0, 20), wav.subarray(20)], body: '' }));

    const out = await collect(openAiCompatibleTts({ baseUrl: base, model: 'piper', voice: 'en', format: 'wav' }).synthesize('Hi.', new AbortController().signal));

    expect(out).toEqual({ samples: 2205, rate: 22050 });
  });
});

describe('ACP Voice Streaming Profile', () => {
  async function wsServer(onConnection: (ws: import('ws').WebSocket) => void): Promise<string> {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    servers.push(wss);
    wss.on('connection', onConnection);
    await new Promise<void>((r) => wss.once('listening', r));
    return `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
  }

  it('streams audio up, relays partials, and returns the finals on stop', async () => {
    let bytes = 0;
    const url = await wsServer((ws) => {
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          bytes += (data as Buffer).length;
          ws.send(JSON.stringify({ type: 'partial', text: 'check the' }));
          return;
        }
        const msg = JSON.parse(data.toString());
        if (msg.type === 'stop') {
          ws.send(JSON.stringify({ type: 'final', text: 'check the auth service', start_ms: 0, end_ms: 900 }));
          ws.send(JSON.stringify({ type: 'done' }));
        }
      });
    });
    const session = await websocketStt({ url }).open();
    const partials: string[] = [];
    session.onPartial((t) => partials.push(t));

    speech(100).forEach((f) => session.push(f));
    const result = await session.finish();

    expect(result.text).toBe('check the auth service');
    expect(bytes).toBe(3200);
    expect(partials).toContain('check the');
  });

  it('synthesizes into frames framed by audio.start / audio.end', async () => {
    const url = await wsServer((ws) => {
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString());
        if (msg.type !== 'speak') return;
        ws.send(JSON.stringify({ type: 'audio.start', id: msg.id, sample_rate: 16000 }));
        ws.send(Buffer.alloc(3200));
        ws.send(JSON.stringify({ type: 'audio.end', id: msg.id }));
      });
    });

    const out = await collect(websocketTts({ url, voice: 'v1' }).synthesize('Hello.', new AbortController().signal));

    expect(out).toEqual({ samples: 1600, rate: 16000 });
  });
});

describe('Fish Audio TTS', () => {
  it('asks for PCM in the given voice and model, with the key, and streams it back', async () => {
    let seen: { url?: string; headers?: IncomingMessage['headers']; body?: Record<string, unknown> } = {};
    const base = await http((req, body) => {
      seen = { url: req.url ?? '', headers: req.headers, body: JSON.parse(body.toString()) };
      const pcm = Buffer.alloc(4800);
      return { status: 200, type: 'audio/pcm', chunks: [pcm.subarray(0, 777), pcm.subarray(777)], body: '' };
    });

    const out = await collect(
      fishTts({ baseUrl: base.replace(/\/v1$/, ''), apiKey: 'fish-test-key', referenceId: 'voice-ref-1' }).synthesize('Hello there.', new AbortController().signal),
    );

    expect(seen.url).toBe('/v1/tts');
    expect(seen.headers?.['authorization']).toBe('Bearer fish-test-key');
    expect(seen.headers?.['model']).toBe('s2.1-pro-free');
    expect(seen.body).toEqual({ text: 'Hello there.', reference_id: 'voice-ref-1', format: 'pcm', sample_rate: 24000 });
    expect(out).toEqual({ samples: 2400, rate: 24000 });
  });

  it('passes a chosen model, rate and latency', async () => {
    let seen: { model?: string | string[] | undefined; body?: Record<string, unknown> } = {};
    const base = await http((req, body) => {
      seen = { model: req.headers['model'], body: JSON.parse(body.toString()) };
      return { status: 200, type: 'audio/pcm', body: Buffer.alloc(320) };
    });
    const out = await collect(
      fishTts({ baseUrl: base.replace(/\/v1$/, ''), apiKey: 'k', referenceId: 'r', model: 's2-pro', sampleRate: 16000, latency: 'balanced' }).synthesize('Hi.', new AbortController().signal),
    );
    expect(seen.model).toBe('s2-pro');
    expect(seen.body).toMatchObject({ sample_rate: 16000, latency: 'balanced' });
    expect(out).toEqual({ samples: 160, rate: 16000 });
  });

  it('says whether a failure is worth retrying, without the key in the error', async () => {
    for (const [status, retryable] of [
      [429, true],
      [503, true],
      [401, false],
      [400, false],
    ] as const) {
      const base = await http(() => ({ status, type: 'application/json', body: '{"message":"nope"}' }));
      const err = await collect(fishTts({ baseUrl: base.replace(/\/v1$/, ''), apiKey: 'secret-fish-key', referenceId: 'r' }).synthesize('Hi.', new AbortController().signal)).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as ProviderError).retryable).toBe(retryable);
      expect(String((err as Error).message)).toContain(`HTTP ${status}`);
      expect(String((err as Error).message)).not.toContain('secret-fish-key');
    }
  });

  it('stops when the sentence is aborted', async () => {
    const base = await http(() => ({ status: 200, type: 'audio/pcm', body: Buffer.alloc(320) }));
    const ac = new AbortController();
    ac.abort();
    await expect(collect(fishTts({ baseUrl: base.replace(/\/v1$/, ''), apiKey: 'k', referenceId: 'r' }).synthesize('Hi.', ac.signal))).rejects.toThrow();
  });
});

describe('provider factory', () => {
  const config = SpeechConfigSchema.parse({
    stt: { kind: 'openai-compatible', baseUrl: 'https://api.groq.com/openai/v1', apiKeyEnv: 'GROQ_API_KEY', model: 'whisper-large-v3-turbo' },
    tts: { kind: 'openai-compatible', baseUrl: 'http://speech.lan:8000/v1', model: 'kokoro', voice: 'af_heart' },
  });

  it('builds providers and reads the key from the named variable', async () => {
    expect((await createStt(config.stt, { GROQ_API_KEY: 'x' })).kind).toBe('batch');
    expect(typeof (await createTts(config.tts, {})).synthesize).toBe('function');
  });

  it('fails fast when the named key variable is missing', async () => {
    await expect(createStt(config.stt, {})).rejects.toThrow('GROQ_API_KEY');
  });

  it('rejects a literal key where a variable name belongs', () => {
    expect(() => SpeechConfigSchema.parse({ ...config, stt: { ...config.stt, apiKeyEnv: 'gsk_live_secret' } })).toThrow();
  });

  it('builds Fish TTS from config, with its key from the named variable', async () => {
    const fish = SpeechConfigSchema.parse({ ...config, tts: { kind: 'fish', apiKeyEnv: 'FISH_API_KEY', referenceId: 'voice-ref-1' } });
    expect(typeof (await createTts(fish.tts, { FISH_API_KEY: 'x' })).synthesize).toBe('function');
    await expect(createTts(fish.tts, {})).rejects.toThrow('FISH_API_KEY');
  });

  it('refuses a Fish config with no key variable, a literal key, or no voice', () => {
    expect(() => SpeechConfigSchema.parse({ ...config, tts: { kind: 'fish', referenceId: 'r' } })).toThrow();
    expect(() => SpeechConfigSchema.parse({ ...config, tts: { kind: 'fish', apiKeyEnv: 'fk_live_abc', referenceId: 'r' } })).toThrow();
    expect(() => SpeechConfigSchema.parse({ ...config, tts: { kind: 'fish', apiKeyEnv: 'FISH_API_KEY' } })).toThrow();
  });

  it('exposes ProviderError for callers to branch on', () => {
    expect(new ProviderError('x', true).retryable).toBe(true);
  });
});
