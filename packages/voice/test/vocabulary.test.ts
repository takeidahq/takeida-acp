import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { SpeechConfigSchema, WHISPER_PROMPT_MAX_CHARS, openAiCompatibleStt, whisperPrompt } from '../src/index.js';
import { speech } from './helpers.js';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

/** A transcription endpoint that records each request body. */
async function recordingServer(): Promise<{ base: string; bodies: string[] }> {
  const bodies: string[] = [];
  const server = createServer(async (req: IncomingMessage, res) => {
    const parts: Buffer[] = [];
    for await (const c of req) parts.push(c as Buffer);
    bodies.push(Buffer.concat(parts).toString('latin1'));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ text: 'ok' }));
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, bodies };
}

describe('whisperPrompt', () => {
  it('lists the words as a comma list, in the order given', () => {
    expect(whisperPrompt(['Claude', 'ConPort', 'Takeida'])).toBe('Claude, ConPort, Takeida.');
  });

  it('is undefined with no words, and drops blanks and duplicates', () => {
    expect(whisperPrompt(undefined)).toBeUndefined();
    expect(whisperPrompt([])).toBeUndefined();
    expect(whisperPrompt(['  ', 'Groq', 'groq', ' Groq '])).toBe('Groq.');
  });

  it('stays within the length Whisper reads, cutting the words at the end of the list', () => {
    const many = Array.from({ length: 200 }, (_, i) => `ProductName${i}`);

    const prompt = whisperPrompt(many) ?? '';

    expect(prompt.length).toBeLessThanOrEqual(WHISPER_PROMPT_MAX_CHARS);
    expect(prompt.startsWith('ProductName0, ProductName1,')).toBe(true);
    expect(prompt).not.toContain('ProductName199');
  });
});

describe('vocabulary in the STT config', () => {
  it('sends the vocabulary as the prompt of each transcription', async () => {
    // Arrange
    const { base, bodies } = await recordingServer();
    const stt = openAiCompatibleStt({ baseUrl: base, model: 'whisper-large-v3', vocabulary: ['Claude', 'Silero VAD'] });

    // Act
    await stt.transcribe(speech(200)[0]!);

    // Assert
    expect(bodies[0]).toContain('name="prompt"\r\n\r\nClaude, Silero VAD.');
  });

  it('sends no prompt without a vocabulary', async () => {
    const { base, bodies } = await recordingServer();
    await openAiCompatibleStt({ baseUrl: base, model: 'whisper-large-v3' }).transcribe(speech(200)[0]!);
    expect(bodies[0]).not.toContain('name="prompt"');
  });

  it('is part of the validated speech config for openai-compatible STT', () => {
    const config = SpeechConfigSchema.parse({
      stt: {
        kind: 'openai-compatible',
        baseUrl: 'https://api.groq.com/openai/v1',
        apiKeyEnv: 'GROQ_API_KEY',
        model: 'whisper-large-v3',
        vocabulary: ['Claude', 'ConPort'],
      },
      tts: { kind: 'openai-compatible', baseUrl: 'http://speech.lan:8000/v1', model: 'kokoro', voice: 'af_heart' },
    });
    expect(config.stt.kind === 'openai-compatible' && config.stt.vocabulary).toEqual(['Claude', 'ConPort']);
    expect(() =>
      SpeechConfigSchema.parse({
        stt: { kind: 'openai-compatible', baseUrl: 'https://x.test/v1', model: 'm', vocabulary: [''] },
        tts: { kind: 'openai-compatible', baseUrl: 'http://speech.lan:8000/v1', model: 'kokoro', voice: 'af_heart' },
      }),
    ).toThrow();
  });
});
