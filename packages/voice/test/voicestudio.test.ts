import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { createStt, matchesLanguageScript, voiceStudioStreamingStt } from '../src/index.js';
import { speech } from './helpers.js';

interface Fake {
  base: string;
  seen: { url: string; auth: string; bytes: number; ended: boolean; batchLanguage: string | null };
}

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

/** A VoiceStudio stand-in: the streaming socket plus the HTTP batch endpoint used as fallback. */
async function fakeVoiceStudio(summary: string, partials: string[] = ['can you', 'can you tell me']): Promise<Fake> {
  const seen = { url: '', auth: '', bytes: 0, ended: false, batchLanguage: null as string | null };
  const http = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const c of req) parts.push(c as Buffer);
    const body = Buffer.concat(parts).toString('latin1');
    seen.batchLanguage = /name="language"\r\n\r\n(\w+)/.exec(body)?.[1] ?? null;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ text: 'hi, can you tell me the time' }));
  });
  servers.push(http);
  const wss = new WebSocketServer({ server: http, path: '/v1/audio/transcriptions/stream' });
  wss.on('connection', (ws: WebSocket, req) => {
    seen.url = req.url ?? '';
    seen.auth = req.headers.authorization ?? '';
    ws.send(JSON.stringify({ type: 'session.started', input_format: 'audio/pcm;encoding=s16le;channels=1' }));
    let sentPartials = 0;
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        seen.bytes += (data as Buffer).length;
        if (sentPartials < partials.length) ws.send(JSON.stringify({ type: 'partial', text: partials[sentPartials++] }));
        return;
      }
      if (JSON.parse(data.toString()).type === 'input_audio.end') {
        seen.ended = true;
        ws.send(JSON.stringify({ type: 'final', final_kind: 'summary', text: summary }));
        ws.close();
      }
    });
  });
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${(http.address() as AddressInfo).port}`, seen };
}

describe('VoiceStudio streaming STT', () => {
  it('streams raw PCM at 16 kHz while the caller speaks and returns the summary final', async () => {
    const fake = await fakeVoiceStudio('Can you tell me the time?');
    const session = await voiceStudioStreamingStt({ baseUrl: fake.base, apiKey: 'k1' }).open();
    const partials: string[] = [];
    session.onPartial((t) => partials.push(t));

    speech(200).forEach((f) => session.push(f));
    const result = await session.finish();

    expect(result.text).toBe('Can you tell me the time?');
    expect(fake.seen.url).toBe('/v1/audio/transcriptions/stream?pcm=1&sr=16000');
    expect(fake.seen.auth).toBe('Bearer k1');
    expect(fake.seen.bytes).toBe(6400);
    expect(fake.seen.ended).toBe(true);
    expect(partials).toEqual(['can you', 'can you tell me']);
  });

  it('re-transcribes over HTTP with the language forced when the stream answers in the wrong script', async () => {
    const fake = await fakeVoiceStudio('หย่ยย. Can you tell me the time?');
    const session = await voiceStudioStreamingStt({ baseUrl: fake.base, apiKey: 'k1', language: 'en' }).open();

    speech(200).forEach((f) => session.push(f));
    const result = await session.finish();

    expect(result.text).toBe('hi, can you tell me the time');
    expect(fake.seen.batchLanguage).toBe('en');
  });

  it('keeps the stream result when the script matches', async () => {
    const fake = await fakeVoiceStudio('Can you tell me the time?');
    const session = await voiceStudioStreamingStt({ baseUrl: fake.base, language: 'en' }).open();

    speech(100).forEach((f) => session.push(f));

    expect((await session.finish()).text).toBe('Can you tell me the time?');
    expect(fake.seen.batchLanguage).toBeNull();
  });

  it('passes a chosen streaming model and is selectable from config', async () => {
    const fake = await fakeVoiceStudio('ok');
    const stt = await createStt({ kind: 'voicestudio-stream', baseUrl: fake.base, model: 'sherpa en' }, {});
    const session = await (stt.kind === 'streaming' ? stt.open() : Promise.reject(new Error('not streaming')));
    await session.finish();

    expect(fake.seen.url).toBe('/v1/audio/transcriptions/stream?pcm=1&sr=16000&model=sherpa%20en');
  });
});

describe('matchesLanguageScript', () => {
  it('flags other scripts in a Latin-script language and passes everything else', () => {
    expect(matchesLanguageScript('Can you hear me?', 'en')).toBe(true);
    expect(matchesLanguageScript('หย่ยย. Can you', 'en')).toBe(false);
    expect(matchesLanguageScript('Привет', 'ru')).toBe(true);
    expect(matchesLanguageScript('café, naïve', 'fr')).toBe(true);
  });
});

describe('VoiceStudio streaming STT without a stream', () => {
  /** VoiceStudio with only the HTTP endpoint: the socket upgrade is refused. */
  async function httpOnly(): Promise<string> {
    const http = createServer(async (req, res) => {
      for await (const _chunk of req) void _chunk;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ text: 'hello over http' }));
    });
    servers.push(http);
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  }

  it('keeps the turn and transcribes it over HTTP when the stream cannot be opened', async () => {
    const base = await httpOnly();
    const session = await voiceStudioStreamingStt({ baseUrl: base }).open();

    speech(200).forEach((f) => session.push(f));
    const result = await session.finish();

    expect(result.text).toBe('hello over http');
    expect(result.fallback).toMatch(/^stream did not open/);
  });

  it('gives up on a stream that does not open in time', async () => {
    // A server that accepts the connection and never answers the upgrade.
    const http = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ text: 'late but here' }));
    });
    // Upgraded sockets are not tracked by the server, so they are kept here to be destroyed at the end.
    const held: { destroy(): void }[] = [];
    http.on('upgrade', (_req, socket) => held.push(socket));
    servers.push(http);
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

    const started = Date.now();
    const session = await voiceStudioStreamingStt({ baseUrl: base, connectTimeoutMs: 80 }).open();
    expect(Date.now() - started).toBeLessThan(1500);

    speech(200).forEach((f) => session.push(f));
    const result = await session.finish();
    expect(result.text).toBe('late but here');
    expect(result.fallback).toMatch(/did not open within 80 ms/);
    held.forEach((socket) => socket.destroy());
    http.closeAllConnections();
  });

  it('says so when the stream answered in the wrong script and HTTP was used', async () => {
    const fake = await fakeVoiceStudio('\u0e2b\u0e22\u0e48\u0e22.');
    const session = await voiceStudioStreamingStt({ baseUrl: fake.base, language: 'en' }).open();

    speech(200).forEach((f) => session.push(f));
    const result = await session.finish();

    expect(result.text).toBe('hi, can you tell me the time');
    expect(result.fallback).toBe('stream answered in another script');
  });
});
