import { describe, expect, it } from 'vitest';
import { Speaker, fadeEdges, splitForSpeech, type AudioSink, type PcmFrame, type TtsProvider } from '../src/index.js';

/** A sink that plays in "real" time: each write takes as long as the audio lasts. */
class TimedSink implements AudioSink {
  readonly writes: { at: number; ms: number }[] = [];
  constructor(private readonly t0: number) {}
  async write(frame: PcmFrame): Promise<void> {
    const ms = (frame.samples.length / frame.sampleRate) * 1000;
    this.writes.push({ at: Date.now() - this.t0, ms });
    await new Promise((r) => setTimeout(r, ms));
  }
  clear(): void {}
  queuedMs(): number {
    return 0;
  }
}

/** TTS that takes `genMs` to produce a whole sentence of `audioMs` (non-streaming, like VoiceStudio). */
function slowTts(genMs: number, audioMs: number): TtsProvider & { starts: { text: string; at: number }[] } {
  const starts: { text: string; at: number }[] = [];
  const t0 = Date.now();
  return {
    starts,
    async *synthesize(text) {
      starts.push({ text, at: Date.now() - t0 });
      await new Promise((r) => setTimeout(r, genMs));
      yield { samples: new Int16Array((16000 * audioMs) / 1000).fill(1000), sampleRate: 16000 };
    },
  };
}

describe('Speaker first audio', () => {
  it('writes the first chunk at once, holding back only the fade at its end, and fades the clip\'s last frame', async () => {
    let release: () => void = () => undefined;
    const second = new Promise<void>((r) => (release = r));
    const chunk = (): PcmFrame => ({ samples: new Int16Array(1600).fill(1000), sampleRate: 16000 }); // 100 ms
    const tts: TtsProvider = {
      async *synthesize() {
        yield chunk();
        await second; // a streaming provider still generating the rest
        yield chunk();
      },
    };
    const written: PcmFrame[] = [];
    const speaker = new Speaker(tts, { write: async (f) => void written.push(f), clear: () => undefined, queuedMs: () => 0 }, Date.now, { fadeMs: 8 });
    const finished = new Promise((r) => speaker.once('finished', r));

    speaker.say('This is one sentence.');
    await new Promise((r) => setTimeout(r, 5));
    // Before the second chunk: all of the first but its last 8 ms (128 samples) is already out.
    expect(written.map((f) => f.samples.length)).toEqual([1600 - 128]);
    expect(written[0]!.samples[0]).toBe(0); // faded in

    release();
    await finished;
    const all = written.reduce((n, f) => n + f.samples.length, 0);
    expect(all).toBe(3200);
    const last = written.at(-1)!.samples;
    expect(last.at(-1)).toBe(0); // faded out at the clip's real end
    // The held tail of the first chunk went out unfaded once more audio followed.
    expect(written[1]!.samples[0]).toBe(1000);
  });
});

describe('Speaker pacing', () => {
  it('generates the next sentence while the current one plays', async () => {
    const tts = slowTts(60, 100);
    const sink = new TimedSink(Date.now());
    const speaker = new Speaker(tts, sink);
    const finished = new Promise((r) => speaker.once('finished', r));

    speaker.say('This is sentence one. This is sentence two. This is sentence three.');
    await finished;

    // Sentence 2 starts generating when sentence 1 is generated, not after it plays.
    expect(tts.starts[1]!.at - tts.starts[0]!.at).toBeLessThan(90);
    // So playback has no gap the length of a generation between sentences.
    const writes = sink.writes;
    const end1 = writes[0]!.at + writes[0]!.ms;
    expect(writes[1]!.at - end1).toBeLessThan(40);
  });

  it('keeps at most `lookahead` sentences generated ahead', async () => {
    const tts = slowTts(5, 200);
    const speaker = new Speaker(tts, new TimedSink(Date.now()), Date.now, { lookahead: 2 });
    speaker.say('This is sentence one. This is sentence two. This is sentence three. This is sentence four.');
    await new Promise((r) => setTimeout(r, 60));

    expect(tts.starts.map((s) => s.text)).toEqual(['This is sentence one.', 'This is sentence two.']);
    speaker.interrupt();
  });
});

describe('splitForSpeech', () => {
  it('cuts a long first sentence at a first clause of three or more words', () => {
    expect(splitForSpeech('Sure, let me check, the server and everything looks fine on my side. Anything else for now?', { firstClause: true })).toEqual([
      'Sure, let me check,',
      'the server and everything looks fine on my side.',
      'Anything else for now?',
    ]);
  });

  it('never sends a lone one-word opener to TTS', () => {
    expect(splitForSpeech('Sure, I checked the server and everything looks fine on my side.', { firstClause: true })).toEqual([
      'Sure, I checked the server and everything looks fine on my side.',
    ]);
  });

  it('joins tiny sentences onto their neighbours', () => {
    expect(splitForSpeech('Okay. Yes. I checked the server for you. Done.')).toEqual(['Okay. Yes. I checked the server for you. Done.']);
    expect(splitForSpeech('Got it. The deployment finished ten minutes ago.')).toEqual(['Got it. The deployment finished ten minutes ago.']);
    expect(splitForSpeech('Yes.')).toEqual(['Yes.']);
  });

  it('leaves short sentences and later text alone', () => {
    expect(splitForSpeech('Sure, done.', { firstClause: true })).toEqual(['Sure, done.']);
    expect(splitForSpeech('Sure, I checked the server and everything looks fine on my side.')).toHaveLength(1);
  });
});

describe('fadeEdges', () => {
  it('ramps the first and last samples to zero without touching the middle', () => {
    const frame = { samples: new Int16Array(1600).fill(10000), sampleRate: 16000 };
    const faded = fadeEdges(frame, 8, 8).samples;

    expect(faded[0]).toBe(0);
    expect(faded[1599]).toBe(0);
    expect(faded[800]).toBe(10000);
    expect(frame.samples[0]).toBe(10000);
  });
});

describe('Speaker when the provider fails', () => {
  const frame = (): PcmFrame => ({ samples: new Int16Array(1600).fill(1000), sampleRate: 16000 });
  const sink = (): AudioSink => ({ write: async () => undefined, clear: () => undefined, queuedMs: () => 0 });

  function listen(speaker: Speaker): { errors: Error[]; played: string[]; finished: Promise<unknown> } {
    const errors: Error[] = [];
    const played: string[] = [];
    speaker.on('error', (e: Error) => errors.push(e));
    speaker.on('played', (t: string) => played.push(t));
    return { errors, played, finished: new Promise((r) => speaker.once('finished', r)) };
  }

  it('generates a sentence again when the first attempt fails before any audio', async () => {
    let calls = 0;
    const tts: TtsProvider = {
      async *synthesize() {
        calls += 1;
        if (calls === 1) throw new Error('blip');
        yield frame();
      },
    };
    const speaker = new Speaker(tts, sink());
    const seen = listen(speaker);

    speaker.say('This is one sentence.');
    await seen.finished;

    expect(calls).toBe(2);
    expect(seen.errors).toHaveLength(0);
    expect(seen.played).toEqual(['This is one sentence.']);
  });

  it('gives up on a provider that sends no audio in time, retries once, then reports the sentence', async () => {
    let calls = 0;
    const tts: TtsProvider = {
      // eslint-disable-next-line require-yield
      async *synthesize(_text, signal): AsyncGenerator<never> {
        calls += 1;
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
      },
    };
    const speaker = new Speaker(tts, sink(), Date.now, { firstAudioTimeoutMs: 30, retries: 1 });
    const seen = listen(speaker);

    speaker.say('This is one sentence.');
    await seen.finished;

    expect(calls).toBe(2);
    expect(seen.errors.map((e) => e.message)).toEqual(['speech provider sent no audio within 30 ms']);
    expect(seen.played).toHaveLength(0);
  });

  it('does not repeat a sentence that failed part-way through', async () => {
    let calls = 0;
    const tts: TtsProvider = {
      async *synthesize() {
        calls += 1;
        yield frame();
        throw new Error('cut off');
      },
    };
    const speaker = new Speaker(tts, sink());
    const seen = listen(speaker);

    speaker.say('This is one sentence.');
    await seen.finished;

    expect(calls).toBe(1);
    expect(seen.errors.map((e) => e.message)).toEqual(['cut off']);
  });

  it('goes on to the next sentence after one fails', async () => {
    const tts: TtsProvider = {
      async *synthesize(text) {
        if (text.includes('first')) throw new Error('bad sentence');
        yield frame();
      },
    };
    const speaker = new Speaker(tts, sink(), Date.now, { retries: 0 });
    const seen = listen(speaker);

    speaker.say('This is the first sentence. This is the second sentence.');
    await seen.finished;

    expect(seen.errors).toHaveLength(1);
    expect(seen.played).toEqual(['This is the second sentence.']);
  });

  it('reports speech as started when its first audio is written, not when it is asked for', async () => {
    let release: () => void = () => undefined;
    const ready = new Promise<void>((r) => (release = r));
    const tts: TtsProvider = {
      async *synthesize() {
        await ready; // generation takes a while
        yield frame();
      },
    };
    let clock = 0;
    const writes: number[] = [];
    const timedSink: AudioSink = { write: async () => void writes.push(clock), clear: () => undefined, queuedMs: () => 0 };
    const speaker = new Speaker(tts, timedSink, () => clock);
    const started: number[] = [];
    speaker.on('started', () => started.push(clock));

    speaker.say('This is one sentence.');
    await new Promise((r) => setTimeout(r, 5));
    expect(started).toHaveLength(0);

    clock = 1_500;
    release();
    await new Promise((r) => speaker.once('finished', r));
    expect(started).toEqual([1_500]);
    expect(speaker.startedAt).toBe(1_500);
    expect(writes[0]).toBe(1_500);
  });
});
