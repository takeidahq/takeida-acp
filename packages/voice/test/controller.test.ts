import { describe, expect, it, vi } from 'vitest';
import {
  ConversationController,
  type BatchStt,
  type FailedSpeech,
  type FailedTurn,
  type SpeakRequest,
  type SpeakResult,
  type StreamingStt,
  type VoiceAgentAdapter,
  type VoiceTurn,
} from '../src/index.js';
import { FakeSink, fakeTts, silence, speech, tick } from './helpers.js';

function adapter(): VoiceAgentAdapter & { turns: VoiceTurn[]; speak: (text: string) => SpeakResult | undefined } {
  let handler: ((r: SpeakRequest) => SpeakResult) | null = null;
  const turns: VoiceTurn[] = [];
  return {
    turns,
    capabilities: { streamingText: false, cancelResponse: false, cancelTask: false },
    async submitTurn(turn) {
      turns.push(turn);
    },
    onSpeak(h) {
      handler = h;
      return () => (handler = null);
    },
    speak: (text) => handler?.({ text }),
  };
}

const batchStt = (text = 'check my backend'): BatchStt & { calls: number } => {
  const stt = {
    kind: 'batch' as const,
    calls: 0,
    async transcribe() {
      stt.calls += 1;
      return { text };
    },
  };
  return stt;
};

function feed(c: ConversationController, ...chunks: ReturnType<typeof speech>[]): void {
  chunks.flat().forEach((f) => c.pushAudio(f));
}

describe('ConversationController', () => {
  it('transcribes a finished turn and submits it to the harness', async () => {
    const a = adapter();
    const c = new ConversationController({ stt: batchStt(), tts: fakeTts(), sink: new FakeSink(), adapter: a });

    feed(c, silence(200), speech(600), silence(800));
    await tick(10);

    expect(a.turns).toEqual([expect.objectContaining({ text: 'check my backend', interrupted: false, heard: '' })]);
  });

  it('times the end-of-turn wait in its metrics, so the caller\'s whole wait can be logged', async () => {
    const c = new ConversationController({ stt: batchStt(), tts: fakeTts(), sink: new FakeSink(), adapter: adapter() });
    const metrics: { endOfTurnMs?: number; sttMs: number }[] = [];
    c.on('metrics', (m) => metrics.push(m));

    feed(c, silence(200), speech(600), silence(800));
    await tick(10);

    expect(metrics).toHaveLength(1);
    expect(metrics[0]!.endOfTurnMs).toBeGreaterThanOrEqual(700);
    expect(metrics[0]!.endOfTurnMs).toBeLessThan(760);
  });

  it('never calls STT for noise blips', async () => {
    const stt = batchStt();
    const c = new ConversationController({ stt, tts: fakeTts(), sink: new FakeSink(), adapter: adapter() });

    feed(c, silence(200), speech(100), silence(800));
    await tick(10);

    expect(stt.calls).toBe(0);
  });

  it('speaks what the harness asks to say, sentence by sentence', async () => {
    const a = adapter();
    const tts = fakeTts();
    const sink = new FakeSink();
    new ConversationController({ stt: batchStt(), tts, sink, adapter: a });

    a.speak('On it. Give me a moment.');
    await tick(10);

    // "On it." is too short to synthesize well alone, so it rides with the next sentence.
    expect(tts.said).toEqual(['On it. Give me a moment.']);
    expect(sink.writtenMs).toBeCloseTo(1000);
  });

  it('stops talking when the caller cuts in, and tells the harness what was heard', async () => {
    let clock = 0;
    const a = adapter();
    const sink = new FakeSink();
    const tts = fakeTts(5);
    const c = new ConversationController({ stt: batchStt('only the security issues'), tts, sink, adapter: a, now: () => clock });
    const interrupted = vi.fn();
    c.on('conversation.interrupted', interrupted);

    a.speak('I reviewed the changes. The first issue concerns the cache. The second is worse.');
    while (sink.writtenMs < 1200) await tick(1); // first sentence synthesized, second under way
    sink.playedMs = 1100; // the caller has heard the first sentence
    clock = 1000;
    feed(c, silence(200), speech(600));

    expect(interrupted).toHaveBeenCalledOnce();
    expect(c.speaking).toBe(false);
    expect(sink.cleared).toBe(1);

    const writtenAtInterrupt = sink.writtenMs;
    feed(c, silence(800));
    await tick(30);
    expect(a.turns[0]).toMatchObject({ text: 'only the security issues', interrupted: true });
    expect(a.turns[0]?.heard).toBe('I reviewed the changes.');
    // Sentence 3 may have been generating ahead, but none of it plays after the cut.
    expect(sink.writtenMs).toBe(writtenAtInterrupt);
  });

  it('ignores caller audio right after the agent starts speaking (onset guard)', async () => {
    const clock = 0;
    const a = adapter();
    const c = new ConversationController({ stt: batchStt(), tts: fakeTts(1), sink: new FakeSink(), adapter: a, now: () => clock, onsetGuardMs: 150 });
    const interrupted = vi.fn();
    c.on('conversation.interrupted', interrupted);

    a.speak('Hello there.');
    await tick(2);
    feed(c, speech(400));

    expect(interrupted).not.toHaveBeenCalled();
  });

  it('ignores audio and speech requests while on hold', async () => {
    const a = adapter();
    const tts = fakeTts();
    const c = new ConversationController({ stt: batchStt(), tts, sink: new FakeSink(), adapter: a });

    c.pause();
    feed(c, speech(600), silence(800));
    a.speak('Are you there?');
    await tick(10);

    expect(a.turns).toHaveLength(0);
    expect(tts.said).toHaveLength(0);
    c.resume();
    feed(c, silence(200), speech(600), silence(800));
    await tick(10);
    expect(a.turns).toHaveLength(1);
  });

  it('uses a streaming STT session and feeds partials to turn detection', async () => {
    const pushed: number[] = [];
    let partial: ((t: string) => void) | null = null;
    const stt: StreamingStt = {
      kind: 'streaming',
      async open() {
        return {
          push: (f) => pushed.push(f.samples.length),
          onPartial: (l) => (partial = l),
          cancel: () => undefined,
          finish: async () => ({ text: 'open the auth service' }),
        };
      },
    };
    const a = adapter();
    const c = new ConversationController({ stt, tts: fakeTts(), sink: new FakeSink(), adapter: a });

    feed(c, silence(200), speech(300));
    await tick(5);
    expect(partial).not.toBeNull();
    feed(c, speech(300), silence(800));
    await tick(10);

    expect(pushed.length).toBeGreaterThan(20);
    expect(a.turns[0]?.text).toBe('open the auth service');
  });

  it('reports STT failures as errors and as a failed turn, without crashing', async () => {
    const stt: BatchStt = { kind: 'batch', transcribe: async () => { throw new Error('stt down'); } };
    const a = adapter();
    const c = new ConversationController({ stt, tts: fakeTts(), sink: new FakeSink(), adapter: a });
    const errors: Error[] = [];
    const failed: FailedTurn[] = [];
    c.on('error', (e: Error) => errors.push(e));
    c.on('turn.failed', (f: FailedTurn) => failed.push(f));

    feed(c, silence(200), speech(600), silence(800));
    await tick(10);

    expect(errors.length).toBeGreaterThan(0);
    expect(errors.every((e) => e.message === 'stt down')).toBe(true);
    expect(failed).toEqual([expect.objectContaining({ error: 'stt down', interrupted: false, heard: '' })]);
    expect(a.turns).toHaveLength(0);
  });

  it('voids speech the agent prepared before the caller cut in, until their new turn is handed over', async () => {
    let clock = 0;
    const a = adapter();
    const sink = new FakeSink();
    const tts = fakeTts(5);
    let release: () => void = () => undefined;
    const submitted = new Promise<void>((r) => (release = r));
    const slowAdapter = { ...a, submitTurn: async (t: VoiceTurn) => { a.turns.push(t); release(); } };
    const c = new ConversationController({ stt: batchStt('wait, only security'), tts, sink, adapter: slowAdapter, now: () => clock });

    a.speak('I reviewed the changes. The first issue concerns the cache.');
    while (sink.writtenMs < 300) await tick(1);
    clock = 1000;
    feed(c, silence(200), speech(600)); // cuts in

    expect(a.speak('And the second issue is in the router.')).toEqual({ accepted: false, reason: 'interrupted' });
    feed(c, silence(800));
    await submitted;
    await tick(5);

    expect(a.turns[0]).toMatchObject({ text: 'wait, only security', interrupted: true });
    expect(a.speak('Understood, only security.')).toEqual({ accepted: true });
  });

  it('does not start talking over a caller who is mid-sentence', () => {
    const a = adapter();
    const c = new ConversationController({ stt: batchStt(), tts: fakeTts(), sink: new FakeSink(), adapter: a });

    feed(c, silence(200), speech(500));

    expect(a.speak('Here is my answer.')).toEqual({ accepted: false, reason: 'caller-speaking' });
  });

  it('transcribes speech resumed while its first part was being transcribed in one request, at the real end of the turn', async () => {
    const stt = recordingStt((_ms, call) => (call === 1 ? 'can you check' : 'can you check the auth service please'), 30);
    const a = adapter();
    const c = new ConversationController({ stt, tts: fakeTts(), sink: new FakeSink(), adapter: a });
    const held = vi.fn();
    c.on('turn.held', held);

    feed(c, silence(200), speech(600), silence(800)); // first part ends
    await tick(5); // its transcription starts
    feed(c, speech(400)); // they go on before it is handed over
    await tick(50);
    expect(a.turns).toHaveLength(0);
    expect(held).toHaveBeenCalledOnce();

    feed(c, silence(800));
    await tick(80);
    expect(a.turns).toEqual([expect.objectContaining({ text: 'can you check the auth service please' })]);
    // The first transcript was dropped: the last request carried the audio of both parts.
    expect(stt.calls).toHaveLength(2);
    const [firstMs = 0, lastMs = 0] = stt.calls;
    expect(lastMs).toBeGreaterThan(firstMs + 400);
  });

  it('sends no request for a part the caller went on from before it could be transcribed', async () => {
    const stt = recordingStt(() => 'can you check the auth service please');
    const a = adapter();
    const c = new ConversationController({ stt, tts: fakeTts(), sink: new FakeSink(), adapter: a });

    feed(c, silence(200), speech(600), silence(800), speech(400)); // they go on before the first part's turn is handled
    await tick(10);
    expect(stt.calls).toHaveLength(0);

    feed(c, silence(800));
    await tick(20);
    expect(stt.calls).toHaveLength(1);
    expect(a.turns).toEqual([expect.objectContaining({ text: 'can you check the auth service please', speechMs: expect.any(Number) })]);
  });

  it('sends the held part on its own when what followed was only noise', async () => {
    let first = 0;
    const stt = recordingStt((ms) => {
      if (first === 0) first = ms;
      return ms === first ? 'can you check the server' : '';
    }, 30);
    const a = adapter();
    const c = new ConversationController({ stt, tts: fakeTts(), sink: new FakeSink(), adapter: a });

    feed(c, silence(200), speech(600), silence(800));
    feed(c, speech(300));
    await tick(50);
    feed(c, silence(800));
    await tick(80);

    expect(a.turns).toEqual([expect.objectContaining({ text: 'can you check the server' })]);
  });

  it('splits a held turn\'s transcription at the longest a turn may be, and still hands it over as one turn', async () => {
    const stt = recordingStt((_ms, call) => `part ${call}`);
    const a = adapter();
    const c = new ConversationController({ stt, tts: fakeTts(), sink: new FakeSink(), adapter: a, turn: { maxTurnMs: 2_000 } });

    feed(c, silence(200), speech(600), silence(800), speech(600), silence(800));
    await tick(20);

    expect(stt.calls).toHaveLength(2);
    for (const ms of stt.calls) expect(ms).toBeLessThanOrEqual(2_000);
    expect(a.turns).toEqual([expect.objectContaining({ text: 'part 1 part 2' })]);
  });

  it('hands over what was transcribed of a held turn when the rest cannot be, and reports the rest as lost', async () => {
    let calls = 0;
    const stt: BatchStt = {
      kind: 'batch',
      async transcribe() {
        calls += 1;
        if (calls === 1) return { text: 'part one' };
        throw new Error('stt down');
      },
    };
    const a = adapter();
    const c = new ConversationController({ stt, tts: fakeTts(), sink: new FakeSink(), adapter: a, turn: { maxTurnMs: 2_000 } });
    c.on('error', () => undefined);
    const failed = vi.fn();
    c.on('turn.failed', failed);

    feed(c, silence(200), speech(600), silence(800), speech(600), silence(800));
    await tick(20);

    expect(a.turns).toEqual([expect.objectContaining({ text: 'part one' })]);
    expect(failed).toHaveBeenCalledOnce();
    expect(failed).toHaveBeenCalledWith(expect.objectContaining({ error: 'stt down', interrupted: false }));
  });
});

/** Batch STT that records each request's audio length (ms) and answers with `textFor(ms, n)` for the n-th request. */
function recordingStt(textFor: (ms: number, call: number) => string, delayMs = 0): BatchStt & { calls: number[] } {
  const calls: number[] = [];
  return {
    kind: 'batch',
    calls,
    async transcribe(audio) {
      const ms = (audio.samples.length / audio.sampleRate) * 1000;
      calls.push(ms);
      const call = calls.length;
      if (delayMs > 0) await tick(delayMs);
      return { text: textFor(ms, call) };
    },
  };
}

describe('ConversationController when speech services fail', () => {
  const sttDown: BatchStt = { kind: 'batch', transcribe: async () => { throw new Error('stt down'); } };

  it('transcribes a turn again when the first attempt fails', async () => {
    let calls = 0;
    const stt: BatchStt = {
      kind: 'batch',
      transcribe: async () => {
        calls += 1;
        if (calls === 1) throw new Error('blip');
        return { text: 'restart the worker' };
      },
    };
    const a = adapter();
    const c = new ConversationController({ stt, tts: fakeTts(), sink: new FakeSink(), adapter: a });
    c.on('error', () => undefined);

    feed(c, silence(200), speech(600), silence(800));
    await tick(10);

    expect(calls).toBe(2);
    expect(a.turns.map((t) => t.text)).toEqual(['restart the worker']);
  });

  it('lets the agent speak again when the turn that cut it off could not be transcribed', async () => {
    let clock = 0;
    const a = adapter();
    const sink = new FakeSink();
    const c = new ConversationController({ stt: sttDown, tts: fakeTts(5), sink, adapter: a, now: () => clock });
    c.on('error', () => undefined);
    const failed: FailedTurn[] = [];
    c.on('turn.failed', (f: FailedTurn) => failed.push(f));

    a.speak('I reviewed the changes. The first issue concerns the cache. The second is worse.');
    while (sink.writtenMs < 1200) await tick(1);
    sink.playedMs = 1100;
    clock = 1000;
    feed(c, silence(200), speech(600)); // cuts in
    expect(a.speak('And the second issue is in the router.')).toEqual({ accepted: false, reason: 'interrupted' });

    feed(c, silence(800));
    await tick(30);

    expect(failed).toEqual([expect.objectContaining({ error: 'stt down', interrupted: true, heard: 'I reviewed the changes.' })]);
    expect(a.turns).toHaveLength(0);
    expect(a.speak('Sorry, I missed that. Could you say it again?')).toEqual({ accepted: true });
  });

  it('reports the turn as failed when the transcription stream cannot be opened', async () => {
    const stt: StreamingStt = { kind: 'streaming', open: async () => { throw new Error('no stream'); } };
    const a = adapter();
    const c = new ConversationController({ stt, tts: fakeTts(), sink: new FakeSink(), adapter: a });
    c.on('error', () => undefined);
    const failed: FailedTurn[] = [];
    c.on('turn.failed', (f: FailedTurn) => failed.push(f));

    feed(c, silence(200), speech(600), silence(800));
    await tick(10);

    expect(failed).toEqual([expect.objectContaining({ error: 'no stream' })]);
    expect(a.turns).toHaveLength(0);
  });

  it('lifts a pending interruption when the call is put on hold', async () => {
    let clock = 0;
    const a = adapter();
    const sink = new FakeSink();
    const c = new ConversationController({ stt: batchStt(), tts: fakeTts(5), sink, adapter: a, now: () => clock });

    a.speak('I reviewed the changes. The first issue concerns the cache.');
    while (sink.writtenMs < 300) await tick(1);
    clock = 1000;
    feed(c, silence(200), speech(600)); // cuts in, then the call is held mid-sentence
    c.pause();
    c.resume();

    expect(a.speak('Welcome back.')).toEqual({ accepted: true });
  });

  it('reports a sentence that could not be spoken', async () => {
    const tts = {
      // eslint-disable-next-line require-yield
      async *synthesize(): AsyncGenerator<never> {
        throw new Error('tts down');
      },
    };
    const a = adapter();
    const c = new ConversationController({ stt: batchStt(), tts, sink: new FakeSink(), adapter: a, speaker: { retries: 0 } });
    c.on('error', () => undefined);
    const failed: FailedSpeech[] = [];
    c.on('speech.failed', (f: FailedSpeech) => failed.push(f));

    a.speak('Hello there, my friend.');
    await tick(20);

    expect(failed).toEqual([{ text: 'Hello there, my friend.', error: 'tts down' }]);
  });

  it('says which sentences were played', async () => {
    const a = adapter();
    const c = new ConversationController({ stt: batchStt(), tts: fakeTts(), sink: new FakeSink(), adapter: a });
    const played: string[] = [];
    c.on('speech.sentence.played', (t: string) => played.push(t));

    a.speak('This is the first sentence. This is the second sentence.');
    await tick(30);

    expect(played).toEqual(['This is the first sentence.', 'This is the second sentence.']);
  });

  it('says when the agent was cut off by noise, and does not mark the next turn as an interruption', async () => {
    let clock = 0;
    let text = '';
    const stt: BatchStt = { kind: 'batch', transcribe: async () => ({ text }) };
    const a = adapter();
    const sink = new FakeSink();
    const c = new ConversationController({ stt, tts: fakeTts(5), sink, adapter: a, now: () => clock });
    const noise: { heard: string }[] = [];
    c.on('interruption.noise', (n: { heard: string }) => noise.push(n));

    a.speak('I reviewed the changes. The first issue concerns the cache. The second is worse.');
    while (sink.writtenMs < 1200) await tick(1);
    sink.playedMs = 1100;
    clock = 1000;
    feed(c, silence(200), speech(600), silence(800)); // "speech" that transcribes to nothing
    await tick(30);

    expect(noise).toEqual([{ heard: 'I reviewed the changes.' }]);
    expect(a.turns).toHaveLength(0);
    expect(a.speak('As I was saying, the cache.')).toEqual({ accepted: true });

    // Let that resumed speech play out, so the next turn does not cut in on it.
    await tick(100);
    sink.playedMs = sink.writtenMs;
    expect(c.speaking).toBe(false);

    text = 'and the router?';
    clock = 5000;
    feed(c, silence(200), speech(600), silence(800));
    await tick(30);
    expect(a.turns.at(-1)).toMatchObject({ text: 'and the router?', interrupted: false, heard: '' });
  });
});
