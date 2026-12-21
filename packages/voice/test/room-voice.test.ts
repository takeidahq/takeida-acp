import { describe, expect, it } from 'vitest';
import { RoomVoice, type BatchStt } from '../src/index.js';
import { FakeSink, fakeTts, silence, speech, tick } from './helpers.js';

const ada = { id: 'u1', name: 'Ada', kind: 'person', identity: 'u1' } as const;
const bot = { id: 'a2', name: 'Nova', kind: 'agent', identity: 'agent:a2:k9' } as const;
const stt: BatchStt = { kind: 'batch', transcribe: async () => ({ text: 'hello' }) };

function voice(): { v: RoomVoice; sink: FakeSink; tts: ReturnType<typeof fakeTts> } {
  const sink = new FakeSink();
  const tts = fakeTts();
  const v = new RoomVoice({ stt, tts, sink, onsetGuardMs: 0 });
  v.addParticipant(ada);
  v.addParticipant(bot);
  v.setListening(true);
  return { v, sink, tts };
}

const feed = (v: RoomVoice, identity: string, frames: ReturnType<typeof speech>): void => frames.forEach((f) => v.pushAudio(identity, f));

describe('RoomVoice', () => {
  it('refuses to speak while Speak is off, and says nothing', async () => {
    const { v, tts } = voice();
    expect(v.speak('Hi all.')).toEqual({ accepted: false, reason: 'speak_off' });
    await tick(5);
    expect(tts.said).toEqual([]);
  });

  it('speaks with Speak on; Speak off stops it at once', async () => {
    const { v, sink, tts } = voice();
    v.setSpeak(true);
    expect(v.speak('Hi all.')).toEqual({ accepted: true });
    await tick(5);
    expect(tts.said).toEqual(['Hi all.']);
    v.setSpeak(false);
    expect(sink.cleared).toBeGreaterThan(0);
  });

  it('refuses while a person is talking', () => {
    const { v } = voice();
    v.setSpeak(true);
    feed(v, ada.identity, speech(700));
    expect(v.speak('Hi.')).toEqual({ accepted: false, reason: 'person_speaking' });
  });

  it('a person cuts it off; another agent never does', async () => {
    const { v } = voice();
    const cuts: unknown[] = [];
    v.on('interrupted', (e) => cuts.push(e));
    v.setSpeak(true);
    v.speak('A long answer. With several sentences. And more.');
    await tick(5);
    feed(v, bot.identity, speech(1500));
    expect(cuts).toEqual([]);
    feed(v, ada.identity, speech(700));
    expect(cuts).toHaveLength(1);
    // #21: `by` is the party the pieces name, never the raw media identity.
    expect(cuts[0]).toMatchObject({ by: { id: ada.id, name: ada.name, kind: ada.kind } });
    expect(Object.keys((cuts[0] as { by: object }).by).sort()).toEqual(['id', 'kind', 'name']);
  });

  it('interrupted.by is the person, even when an agent frame crosses the line (#21)', async () => {
    let clock = 1_000_000;
    const v = new RoomVoice({ stt, tts: fakeTts(), sink: new FakeSink(), onsetGuardMs: 1_000, now: () => clock });
    v.addParticipant(ada);
    v.addParticipant(bot);
    v.setListening(true);
    const cuts: { by: unknown }[] = [];
    v.on('interrupted', (e: { by: unknown }) => cuts.push(e));
    v.setSpeak(true);
    v.speak('A long answer. With several sentences. And more.');
    await tick(5);
    // Ada talks past the barge-in line inside the onset guard: nothing is cut yet.
    feed(v, ada.identity, speech(700));
    expect(cuts).toEqual([]);
    // The guard ends; the next frame to arrive is the other agent's, and that is the one that cuts.
    clock += 2_000;
    feed(v, bot.identity, speech(20));
    expect(cuts).toHaveLength(1);
    expect(cuts[0]!.by).toEqual({ id: ada.id, name: ada.name, kind: 'person' });
  });

  it('close stops speech and hearing', async () => {
    const { v } = voice();
    const pieces: unknown[] = [];
    v.on('piece', (p) => pieces.push(p));
    v.setSpeak(true);
    v.speak('Hello.');
    v.close();
    feed(v, ada.identity, [...speech(800), ...silence(1000)]);
    await tick(5);
    expect(pieces).toEqual([]);
    expect(v.speak('Again.')).toEqual({ accepted: false, reason: 'inactive' });
  });
});
