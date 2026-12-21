import { describe, expect, it } from 'vitest';
import { RoomListener, type BatchStt, type PcmFrame, type RoomListenerOptions, type RoomPiece } from '../src/index.js';
import { silence, speech, tick } from './helpers.js';

const ada = { id: 'u1', name: 'Ada', kind: 'person', identity: 'u1:f1' } as const;
const ben = { id: 'u2', name: 'Ben', kind: 'person', identity: 'u2' } as const;
const bot = { id: 'a2', name: 'Nova', kind: 'agent', identity: 'agent:a2:k9' } as const;

/** STT that names whose audio it got by its loudness, so a mixed stream would show. */
function sttByLevel(fail = 0): BatchStt & { calls: number } {
  const stt = {
    kind: 'batch' as const,
    calls: 0,
    async transcribe(audio: PcmFrame) {
      stt.calls += 1;
      if (stt.calls <= fail) throw new Error('GPU pool saturated');
      let peak = 0;
      for (const s of audio.samples) peak = Math.max(peak, Math.abs(s));
      return { text: `peak ${Math.round(peak / 1000)}k, ${Math.round((audio.samples.length / audio.sampleRate) * 10) / 10}s` };
    },
  };
  return stt;
}

const loud = (ms: number, amp: number): PcmFrame[] => speech(ms).map((f) => ({ ...f, samples: f.samples.map((s) => Math.round((s * amp) / 4000)) }));

function listener(opts: Partial<RoomListenerOptions> = {}): { l: RoomListener; pieces: RoomPiece[] } {
  const l = new RoomListener({ stt: sttByLevel(), retryDelayMs: 1, ...opts });
  const pieces: RoomPiece[] = [];
  l.on('piece', (p: RoomPiece) => pieces.push(p));
  l.addParticipant(ada);
  l.addParticipant(ben);
  l.addParticipant(bot);
  l.setListening(true);
  return { l, pieces };
}

/** Feeds several participants' frames interleaved, frame by frame, as the room delivers them. */
function feed(l: RoomListener, tracks: [string, PcmFrame[]][]): void {
  const n = Math.max(...tracks.map(([, f]) => f.length));
  for (let i = 0; i < n; i++) for (const [id, frames] of tracks) if (frames[i] !== undefined) l.pushAudio(id, frames[i]!);
}

describe('RoomListener', () => {
  it('two people at once are two labelled pieces, never mixed', async () => {
    const { l, pieces } = listener();
    feed(l, [
      [ada.identity, [...loud(1000, 4000), ...silence(1000)]],
      [ben.identity, [...loud(1000, 12000), ...silence(1000)]],
    ]);
    await tick(10);
    expect(pieces.map((p) => [p.speaker.name, p.piece, p.seq, p.text?.split(',')[0]])).toEqual([
      ['Ada', 'final', 1, 'peak 4k'],
      ['Ben', 'final', 1, 'peak 12k'],
    ]);
    expect(pieces[0]!.stillSpeaking).toEqual([]);
  });

  it("another agent's speech is a piece labelled agent", async () => {
    const { l, pieces } = listener();
    feed(l, [[bot.identity, [...speech(800), ...silence(1000)]]]);
    await tick(10);
    expect(pieces[0]?.speaker.kind).toBe('agent');
  });

  it('drops audio from an identity that is not a party', async () => {
    const { l, pieces } = listener();
    feed(l, [['u9', [...speech(800), ...silence(1000)]]]);
    await tick(10);
    expect(pieces).toEqual([]);
  });

  it('trailing mode: a piece every 15 s while they talk, then the rest as final', async () => {
    const { l, pieces } = listener({ delivery: 'trailing', trailingMs: 15_000 });
    feed(l, [[ada.identity, [...speech(34_000), ...silence(1000)]]]);
    await tick(20);
    expect(pieces.map((p) => [p.piece, p.seq])).toEqual([
      ['trailing', 1],
      ['trailing', 2],
      ['final', 3],
    ]);
    expect(pieces[0]!.stillSpeaking).toEqual(['Ada']);
    const secs = pieces.map((p) => Number(p.text!.split(', ')[1]!.replace('s', '')));
    expect(secs[0]).toBeCloseTo(15, 0);
    expect(secs.reduce((a, b) => a + b, 0)).toBeGreaterThan(34);
  });

  it('a stalled speech service: at most 4 pieces wait per speaker; newer ones are dropped, counted and said (#20)', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const stalled: BatchStt = {
      kind: 'batch',
      async transcribe() {
        await gate;
        return { text: 'late' };
      },
    };
    const { l, pieces } = listener({ stt: stalled, delivery: 'trailing', trailingMs: 1_000 });
    feed(l, [[ada.identity, loud(7_500, 4000)]]);
    await tick(5);
    // Counted at once; said only after the pieces waiting ahead of it, so nothing is out yet.
    const counted = l.droppedPieces(ada.identity);
    expect(counted).toBeGreaterThan(0);
    expect(pieces).toEqual([]);
    release();
    await tick(10);
    const dropped = pieces.filter((p) => p.failed === 'dropped: the speech service is behind');
    expect(dropped).toHaveLength(counted);
    expect(dropped.every((p) => p.text === null && p.speaker.name === 'Ada')).toBe(true);
    // In order (Geen): seqs rise, dropped pieces included, and the first 4 are the ones that waited.
    const seqs = pieces.map((p) => p.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(pieces.slice(0, 4).every((p) => p.text === 'late')).toBe(true);
    expect(pieces.filter((p) => p.text === 'late').length).toBeLessThanOrEqual(5);
  });

  it('wait mode: a long talker is cut at the longest turn, marked trailing', async () => {
    const { l, pieces } = listener({ turn: { maxTurnMs: 10_000 } });
    feed(l, [[ada.identity, [...speech(12_000), ...silence(1000)]]]);
    await tick(10);
    expect(pieces.map((p) => p.piece)).toEqual(['trailing', 'final']);
  });

  it('Listen off drops a piece being transcribed, a turn in progress, and later audio', async () => {
    let release: () => void = () => undefined;
    const slow: BatchStt = { kind: 'batch', transcribe: () => new Promise((r) => (release = () => r({ text: 'secret' }))) };
    const { l, pieces } = listener({ stt: slow });
    feed(l, [[ada.identity, [...speech(800), ...silence(1000)]]]);
    feed(l, [[ben.identity, speech(500)]]);
    l.setListening(false);
    release();
    feed(l, [[ben.identity, [...speech(800), ...silence(1000)]]]);
    l.setListening(true);
    feed(l, [[ben.identity, silence(1000)]]);
    await tick(10);
    expect(pieces).toEqual([]);
  });

  // Mark, 25 Nov: the harness's own second layer. After Listen off, no audio reaches the speech service.
  it('after Listen off nothing more reaches the speech recogniser: not a queued piece, not a retry, not the fallback', async () => {
    const sent: number[] = [];
    let release: (ok: boolean) => void = () => undefined;
    // The first call hangs, then fails (so a retry would follow), the rest answer at once.
    const stt: BatchStt = {
      kind: 'batch',
      transcribe: (audio) => {
        sent.push(audio.samples.length);
        if (sent.length === 1) return new Promise((r, j) => (release = (ok) => (ok ? r({ text: 'x' }) : j(new Error('busy')))));
        return Promise.resolve({ text: 'secret' });
      },
    };
    const fallback = sttByLevel();
    const { l, pieces } = listener({ stt, fallbackStt: fallback, delivery: 'trailing', trailingMs: 1000 });
    // Ada talks for 3 s: the first trailing piece goes out and hangs; the next two queue behind it.
    feed(l, [[ada.identity, speech(3000)]]);
    await tick(5);
    expect(sent.length).toBe(1);
    l.setListening(false);
    release(false);
    feed(l, [[ada.identity, [...speech(1500), ...silence(1000)]]]);
    await tick(20);
    expect(sent.length).toBe(1);
    expect(fallback.calls).toBe(0);
    expect(pieces).toEqual([]);
  });

  it('retries, then the fallback, then a piece with no words', async () => {
    const a = listener({ stt: sttByLevel(1) });
    feed(a.l, [[ada.identity, [...speech(800), ...silence(1000)]]]);
    await tick(20);
    expect(a.pieces[0]?.text).toMatch(/^peak/);

    const fallback = sttByLevel();
    const b = listener({ stt: sttByLevel(9), fallbackStt: fallback });
    feed(b.l, [[ada.identity, [...speech(800), ...silence(1000)]]]);
    await tick(20);
    expect(b.pieces[0]?.text).toMatch(/^peak/);
    expect(fallback.calls).toBe(1);

    const c = listener({ stt: sttByLevel(9) });
    feed(c.l, [[ada.identity, [...speech(800), ...silence(1000)]]]);
    await tick(20);
    // #19: the piece says fixed words; the provider's own error text ("GPU pool saturated") never leaves.
    expect(c.pieces[0]).toMatchObject({ text: null, failed: 'the speech service failed' });
    expect(JSON.stringify(c.pieces)).not.toContain('GPU pool saturated');
  });

  it('knows when a person is talking, not an agent', () => {
    const { l } = listener();
    feed(l, [[bot.identity, speech(500)]]);
    expect(l.personSpeaking).toBe(false);
    feed(l, [[ada.identity, speech(500)]]);
    expect(l.personSpeaking).toBe(true);
  });

  it('caps the participants and leaks nothing over many joins and leaves', async () => {
    const { l } = listener({ maxParticipants: 4 });
    const limits: unknown[] = [];
    l.on('limit', (e) => limits.push(e));
    expect(l.addParticipant({ id: 'u3', name: 'Cy', kind: 'person', identity: 'u3' })).toBe(true);
    expect(l.addParticipant({ id: 'u4', name: 'Di', kind: 'person', identity: 'u4' })).toBe(false);
    expect(limits).toHaveLength(1);
    for (let i = 0; i < 500; i++) {
      const p = { id: `x${i}`, name: `X${i}`, kind: 'person', identity: `x${i}` } as const;
      l.removeParticipant('u3');
      expect(l.addParticipant(p)).toBe(true);
      feed(l, [[p.identity, speech(100)]]);
      l.removeParticipant(p.identity);
      l.addParticipant({ id: 'u3', name: 'Cy', kind: 'person', identity: 'u3' });
    }
    expect(l.heardCount).toBe(4);
    l.close();
    expect(l.heardCount).toBe(0);
  });

  it('a leaver mid-sentence: what they said so far is sent', async () => {
    const { l, pieces } = listener();
    feed(l, [[ada.identity, speech(800)]]);
    l.removeParticipant(ada.identity);
    await tick(10);
    expect(pieces.map((p) => [p.speaker.name, p.piece])).toEqual([['Ada', 'final']]);
  });
});
