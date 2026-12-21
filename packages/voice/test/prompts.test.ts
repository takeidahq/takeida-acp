import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ConversationController,
  PROMPT_NAMES,
  PromptConfigSchema,
  PromptLibrary,
  SpeechConfigSchema,
  TurnDetector,
  EnergyVad,
  durationMs,
  tone,
  toWav,
  type BatchStt,
  type SpeakRequest,
  type SpeakResult,
  type VoiceAgentAdapter,
} from '../src/index.js';
import { FakeSink, fakeTts, silence, speech, tick } from './helpers.js';

const BUNDLED = join(__dirname, '..', 'prompts');

describe('PromptLibrary', () => {
  it('loads the female set by default, every recording at the pipeline rate', async () => {
    const lib = await PromptLibrary.load({}, BUNDLED);
    for (const name of PROMPT_NAMES) {
      const clip = lib.get(name);
      expect(clip.sampleRate).toBe(16_000);
      expect(durationMs(clip)).toBeGreaterThan(1_500);
    }
  });

  it('loads the male set, which differs from the female one', async () => {
    const female = await PromptLibrary.load({ voice: 'female' }, BUNDLED);
    const male = await PromptLibrary.load({ voice: 'male' }, BUNDLED);
    expect(male.get('unavailable').samples.length).not.toBe(female.get('unavailable').samples.length);
  });

  it('lets a developer replace one recording, at any sample rate', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prompts-'));
    const own = join(dir, 'my-greeting.wav');
    writeFileSync(own, toWav({ samples: new Int16Array(48_000).fill(500), sampleRate: 48_000 }));

    const lib = await PromptLibrary.load({ files: { unavailable: own } }, BUNDLED);

    expect(lib.get('unavailable').samples.length).toBe(16_000); // 1 s, resampled
    expect(durationMs(lib.get('trouble'))).toBeGreaterThan(1_500); // the rest still bundled
  });

  it('fails at load, naming the file, when a recording is missing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prompts-'));
    await expect(PromptLibrary.load({ dir }, BUNDLED)).rejects.toThrow(/unavailable\.wav could not be read/);
  });

  it('is part of the speech config, and refuses an unknown recording name', () => {
    expect(PromptConfigSchema.safeParse({ voice: 'male', files: { paused: '/x.wav' } }).success).toBe(true);
    expect(PromptConfigSchema.safeParse({ files: { hello: '/x.wav' } }).success).toBe(false);
    expect(PromptConfigSchema.safeParse({ voice: 'robot' }).success).toBe(false);
  });
});

describe('playing a recording on a call', () => {
  function adapter(): VoiceAgentAdapter & { speak: (t: string) => SpeakResult | undefined } {
    let handler: ((r: SpeakRequest) => SpeakResult) | null = null;
    return {
      capabilities: { streamingText: false, cancelResponse: false, cancelTask: false },
      async submitTurn() {},
      onSpeak(h) {
        handler = h;
        return () => (handler = null);
      },
      speak: (text) => handler?.({ text }),
    };
  }
  const stt: BatchStt = { kind: 'batch', transcribe: async () => ({ text: 'hello' }) };

  it('writes the recording and a tone to the call without TTS', async () => {
    const sink = new FakeSink();
    const tts = fakeTts();
    const c = new ConversationController({ stt, tts, sink, adapter: adapter() });

    expect(c.playRecording(tone(400), 'beep')).toBe(true);
    await tick(10);

    expect(tts.said).toHaveLength(0);
    expect(Math.round(sink.writtenMs)).toBe(400);
  });

  it('plays even while the agent would be refused, and not once the call is closed', async () => {
    let clock = 0;
    const sink = new FakeSink();
    const a = adapter();
    const c = new ConversationController({ stt, tts: fakeTts(5), sink, adapter: a, now: () => clock });
    a.speak('I reviewed the changes. The first issue concerns the cache.');
    while (sink.writtenMs < 300) await tick(1);
    clock = 1000;
    speech(600).concat(silence(0)).forEach((f) => c.pushAudio(f)); // cut in: the agent is now refused
    expect(a.speak('more')).toMatchObject({ accepted: false });

    expect(c.playRecording(tone(200), 'beep')).toBe(true);
    c.close();
    expect(c.playRecording(tone(200), 'beep')).toBe(false);
  });
});

describe('turn-taking settings', () => {
  it('ends a turn after the configured silence', () => {
    const fast = new TurnDetector(new EnergyVad(), { endSilenceMs: 300 });
    const events = [...silence(200), ...speech(600), ...silence(320)].flatMap((f) => fast.push(f));
    expect(events.some((e) => e.type === 'turn.completed')).toBe(true);
  });

  it('waits longer after a configured unfinished word, in any language', () => {
    const d = new TurnDetector(new EnergyVad(), { unfinishedWords: ['und', 'aber'] });
    [...silence(200), ...speech(600)].forEach((f) => d.push(f));
    d.setPartial('ich wollte fragen und');
    const events = silence(800).flatMap((f) => d.push(f));
    expect(events.some((e) => e.type === 'turn.completed')).toBe(false);
  });

  it('accepts every setting in the speech config and rejects nonsense', () => {
    const base = { stt: { kind: 'openai-compatible', baseUrl: 'http://x/v1', model: 'm' }, tts: { kind: 'openai-compatible', baseUrl: 'http://x/v1', model: 'm', voice: 'v' } };
    const ok = SpeechConfigSchema.safeParse({
      ...base,
      turnTaking: { endSilenceMs: 900, hesitationMs: 400, maxTurnMs: 20_000, minSpeechMs: 200, preRollMs: 250, unfinishedWords: ['and'], bargeInMs: 700, onsetGuardMs: 200 },
      prompts: { voice: 'male' },
    });
    expect(ok.success).toBe(true);
    expect(SpeechConfigSchema.safeParse({ ...base, turnTaking: { endSilenceMs: 10 } }).success).toBe(false);
  });
});
