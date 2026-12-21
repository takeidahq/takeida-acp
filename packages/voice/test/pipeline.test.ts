import { describe, expect, it } from 'vitest';
import {
  EnergyVad,
  SentenceSegmenter,
  TurnDetector,
  heardText,
  parseWavHeader,
  resample,
  splitSentences,
  toWav,
  type TurnEvent,
} from '../src/index.js';
import { silence, speech } from './helpers.js';

function run(detector: TurnDetector, ...chunks: ReturnType<typeof speech>[]): TurnEvent[] {
  return chunks.flat().flatMap((f) => detector.push(f));
}

describe('EnergyVad', () => {
  it('hears a tone over silence and not silence', () => {
    const vad = new EnergyVad();
    silence(200).forEach((f) => vad.process(f));

    expect(vad.process(speech(20)[0]!).speech).toBe(true);
    expect(vad.process(silence(20)[0]!).speech).toBe(false);
  });
});

describe('TurnDetector', () => {
  it('completes a turn after 700 ms of silence and keeps the audio', () => {
    const events = run(new TurnDetector(new EnergyVad()), silence(200), speech(600), silence(800));

    const done = events.find((e) => e.type === 'turn.completed');
    expect(events.map((e) => e.type)).toContain('speech.started');
    expect(done).toMatchObject({ reason: 'silence' });
    if (done?.type === 'turn.completed') {
      expect(done.speechMs).toBeGreaterThanOrEqual(580);
      expect(done.audio.samples.length / 16).toBeGreaterThan(600);
    }
  });

  it('reports the silence it waited after the last voiced frame', () => {
    const plain = run(new TurnDetector(new EnergyVad()), silence(200), speech(600), silence(800)).find((e) => e.type === 'turn.completed');
    const detector = new TurnDetector(new EnergyVad());
    run(detector, speech(600));
    detector.setPartial('can you open my project and');
    const hesitant = run(detector, silence(1400)).find((e) => e.type === 'turn.completed');

    expect(plain?.type === 'turn.completed' && plain.trailingSilenceMs).toBeGreaterThanOrEqual(700);
    expect(plain?.type === 'turn.completed' && plain.trailingSilenceMs).toBeLessThan(760);
    expect(hesitant?.type === 'turn.completed' && hesitant.trailingSilenceMs).toBeGreaterThanOrEqual(1300);
    expect(hesitant?.type === 'turn.completed' && hesitant.trailingSilenceMs).toBeLessThan(1360);
  });

  it('does not end a turn on a short pause', () => {
    const events = run(new TurnDetector(new EnergyVad()), speech(400), silence(400), speech(400));

    expect(events.some((e) => e.type === 'turn.completed')).toBe(false);
  });

  it('discards a blip shorter than the minimum speech length', () => {
    const events = run(new TurnDetector(new EnergyVad()), silence(200), speech(100), silence(800));

    expect(events.some((e) => e.type === 'turn.discarded')).toBe(true);
    expect(events.some((e) => e.type === 'turn.completed')).toBe(false);
  });

  it('waits longer when the partial transcript sounds unfinished', () => {
    const detector = new TurnDetector(new EnergyVad());
    run(detector, speech(600));
    detector.setPartial('can you open my project and');

    expect(run(detector, silence(800)).some((e) => e.type === 'turn.completed')).toBe(false);
    expect(run(detector, silence(600)).some((e) => e.type === 'turn.completed')).toBe(true);
  });

  it('keeps the pre-roll in the turn audio handed to a stream that opens at speech start', () => {
    const detector = new TurnDetector(new EnergyVad());
    run(detector, silence(400), speech(20));

    const ms = detector.turnAudio.reduce((n, f) => n + (f.samples.length / f.sampleRate) * 1000, 0);
    expect(ms).toBeGreaterThanOrEqual(200);
  });

  it('cuts a turn at the maximum length', () => {
    const events = run(new TurnDetector(new EnergyVad(), { maxTurnMs: 1000 }), speech(1200));

    expect(events.find((e) => e.type === 'turn.completed')).toMatchObject({ reason: 'max_length' });
  });
});

describe('sentence segmentation', () => {
  it('splits on sentence ends but not on initials, abbreviations or decimals', () => {
    expect(splitSentences("I've checked the project. There are 3.5 issues, e.g. auth. J. Smith wrote it! Done?")).toEqual([
      "I've checked the project.",
      'There are 3.5 issues, e.g. auth.',
      'J. Smith wrote it!',
      'Done?',
    ]);
  });

  it('emits sentences incrementally as text streams in', () => {
    const s = new SentenceSegmenter();

    expect(s.push('Sure. I will')).toEqual(['Sure.']);
    expect(s.push(' check it now. Then')).toEqual(['I will check it now.']);
    expect(s.flush()).toEqual(['Then']);
  });

  it('breaks an overlong run-on sentence', () => {
    const long = `${'word '.repeat(80)}end`;

    expect(splitSentences(long, 100).every((p) => p.length <= 100)).toBe(true);
  });
});

describe('heardText', () => {
  const said = [
    { text: 'I found three issues.', writtenMs: 1000, done: true },
    { text: 'The first concerns the login flow.', writtenMs: 1000, done: true },
  ];

  it('reports whole sentences played and a cut-off partial', () => {
    expect(heardText(said, 1500)).toBe('I found three issues. The first concerns…');
  });

  it('reports nothing when nothing played', () => {
    expect(heardText(said, 0)).toBe('');
  });
});

describe('audio helpers', () => {
  it('round-trips PCM through a WAV header', () => {
    const wav = toWav({ samples: new Int16Array([1, -1, 2]), sampleRate: 16000 });

    expect(parseWavHeader(wav)).toEqual({ sampleRate: 16000, dataOffset: 44 });
  });

  it('resamples 48 kHz to 16 kHz with a third of the samples', () => {
    expect(resample({ samples: new Int16Array(960), sampleRate: 48000 }, 16000).samples.length).toBe(320);
  });
});
