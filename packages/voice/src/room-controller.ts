import { EventEmitter } from 'node:events';
import { PIPELINE_RATE, concat, durationMs, resample, type PcmFrame } from './audio.js';
import type { SttProvider, SttResult } from './providers/types.js';
import { TurnDetector, type TurnDetectorOptions } from './turn-detector.js';
import { EnergyVad, type Vad } from './vad.js';

/**
 * The listening half of a voice with several parties (ACP v0.2 rooms, spec §4–§6).
 * One turn detector per heard participant; each finished stretch of a participant's
 * speech (and, in trailing mode, each 15 s of it) becomes one labelled piece.
 *
 * Transport-agnostic like the call controller: the harness feeds each participant's
 * audio with `pushAudio(identity, frame)`. Who a participant is comes only from
 * `addParticipant` (the platform's members, by media identity); audio on any other
 * identity is dropped.
 *
 * Events: `piece` (RoomPiece), `speech.started` / `speech.stopped` ({ party }),
 * `limit` ({ identity, max }), `error` (Error).
 */

export interface RoomListenerParty {
  readonly id: string;
  readonly name: string;
  readonly kind: 'person' | 'agent';
  /** The media identity the platform minted: the only source of the label. */
  readonly identity: string;
}

export type RoomDelivery = 'wait' | 'trailing';

export interface RoomPiece {
  readonly speaker: RoomListenerParty;
  /** `final`: they stopped. `trailing`: still talking (a trailing cut, or the longest turn reached). */
  readonly piece: 'final' | 'trailing';
  /** Per speaker, from 1. */
  readonly seq: number;
  /** The words, or null when no speech service could transcribe it (`failed` says why). */
  readonly text: string | null;
  readonly failed?: string;
  /** Epoch ms of the audio in this piece. */
  readonly startedAt: number;
  readonly endedAt: number;
  /** Who was talking when the piece was cut (the speaker too, for a trailing piece). */
  readonly stillSpeaking: readonly string[];
}

export interface RoomListenerOptions {
  readonly stt: SttProvider;
  /** The owner's second speech provider, tried after `stt` and its retries fail. */
  readonly fallbackStt?: SttProvider;
  readonly delivery?: RoomDelivery;
  /** Trailing mode: the longest stretch of one speaker's audio before a piece is sent. */
  readonly trailingMs?: number;
  /** At most this many heard participants (the voice's capacity). */
  readonly maxParticipants?: number;
  /** A VAD per participant; the energy VAD by default. */
  readonly vad?: () => Vad;
  readonly turn?: TurnDetectorOptions;
  /** Retries of `stt` before the fallback, each after `retryDelayMs` × attempt. */
  readonly sttRetries?: number;
  readonly retryDelayMs?: number;
  readonly now?: () => number;
}

export const ROOM_TRAILING_MS = 15_000;
export const ROOM_MAX_PARTICIPANTS = 25;
/** At most this many of one speaker's pieces wait for the speech service; a newer one is dropped and counted (#20). */
export const ROOM_MAX_WAITING = 4;
/** What a piece's `failed` says: fixed words, never the provider's own error text (#19). */
export const PIECE_FAILED_LISTEN_OFF = 'listen off';
export const PIECE_FAILED_SPEECH = 'the speech service failed';
export const PIECE_FAILED_BEHIND = 'dropped: the speech service is behind';

interface Heard {
  party: RoomListenerParty;
  readonly detector: TurnDetector;
  /** This turn's audio not yet sent in a piece. */
  pending: PcmFrame[];
  pendingMs: number;
  seq: number;
  /** Voiced right now (between speech.started and speech.stopped): what "still speaking" means. */
  voiced: boolean;
  /** One speaker's pieces are transcribed one after another, so they arrive in order. */
  chain: Promise<void>;
  /** Pieces cut and not yet transcribed (at most ROOM_MAX_WAITING; issue #20). */
  waiting: number;
  /** Pieces dropped because the speech service was behind. */
  dropped: number;
}

export class RoomListener extends EventEmitter {
  private readonly heard = new Map<string, Heard>();
  private readonly delivery: RoomDelivery;
  private readonly trailingMs: number;
  private readonly maxParticipants: number;
  private readonly now: () => number;
  private listening = false;
  /** Bumped on every Listen off and on close: a piece cut before it is never delivered. */
  private generation = 0;
  private closed = false;

  constructor(private readonly opts: RoomListenerOptions) {
    super();
    this.delivery = opts.delivery ?? 'wait';
    this.trailingMs = opts.trailingMs ?? ROOM_TRAILING_MS;
    this.maxParticipants = opts.maxParticipants ?? ROOM_MAX_PARTICIPANTS;
    this.now = opts.now ?? Date.now;
  }

  /** Participants with a detector now: for the leak test and the logs. */
  get heardCount(): number {
    return this.heard.size;
  }

  get isListening(): boolean {
    return this.listening;
  }

  /** True while any person (not an agent) is mid-utterance: barge-in and the `speak` check. */
  get personSpeaking(): boolean {
    for (const h of this.heard.values()) if (h.party.kind === 'person' && h.detector.active) return true;
    return false;
  }

  /** The longest current stretch of voiced speech by any one person (agents not counted), in ms. */
  get personSpeechMs(): number {
    return this.longestPersonSpeaking()?.ms ?? 0;
  }

  /** The person talking longest right now (what personSpeechMs measures), or null: who a barge-in is by (#21). */
  longestPersonSpeaking(): { readonly party: RoomListenerParty; readonly ms: number } | null {
    let best: { party: RoomListenerParty; ms: number } | null = null;
    for (const h of this.heard.values()) {
      if (h.party.kind !== 'person' || !h.detector.active) continue;
      const ms = h.detector.currentSpeechMs;
      if (best === null || ms > best.ms) best = { party: h.party, ms };
    }
    return best;
  }

  /** A participant to hear. False (and a `limit` event) past the cap; a repeat only updates the label. */
  addParticipant(party: RoomListenerParty): boolean {
    if (this.closed) return false;
    const known = this.heard.get(party.identity);
    if (known !== undefined) {
      known.party = party;
      return true;
    }
    if (this.heard.size >= this.maxParticipants) {
      this.emit('limit', { identity: party.identity, max: this.maxParticipants });
      return false;
    }
    // Trailing mode cuts pieces itself, so a long talker's turn is not ended early by the detector.
    const turn = this.delivery === 'trailing' ? { ...this.opts.turn, maxTurnMs: Math.max(this.opts.turn?.maxTurnMs ?? 30_000, this.trailingMs * 8) } : this.opts.turn;
    this.heard.set(party.identity, {
      party,
      detector: new TurnDetector(this.opts.vad?.() ?? new EnergyVad(), turn),
      pending: [],
      pendingMs: 0,
      seq: 0,
      voiced: false,
      chain: Promise.resolve(),
      waiting: 0,
      dropped: 0,
    });
    return true;
  }

  /**
   * Their track went or they left: the detector goes. What they already finished is
   * still delivered; a turn they were in the middle of is sent as it stands.
   */
  removeParticipant(identity: string): void {
    const h = this.heard.get(identity);
    if (h === undefined) return;
    this.heard.delete(identity);
    if (this.listening && h.detector.active) this.cut(h, 'final');
    this.drop(h);
  }

  /**
   * Listen on or off, from the room model (on only once audio flows: the harness's
   * call). Off drops every turn in progress and every piece not yet delivered,
   * including one being transcribed.
   */
  setListening(on: boolean): void {
    if (this.closed || on === this.listening) return;
    this.listening = on;
    if (on) return;
    this.generation += 1;
    for (const h of this.heard.values()) this.drop(h);
  }

  /** One frame of a participant's audio, in order. Dropped while not listening or from an unknown identity. */
  pushAudio(identity: string, frame: PcmFrame): void {
    if (this.closed || !this.listening) return;
    const h = this.heard.get(identity);
    if (h === undefined) return;
    const pcm = resample(frame, PIPELINE_RATE);
    const wasActive = h.detector.active;
    const events = h.detector.push(pcm);
    if (wasActive) {
      h.pending.push(pcm);
      h.pendingMs += durationMs(pcm);
    } else if (h.detector.active) {
      // A turn began: its audio so far is the pre-roll and this frame.
      h.pending = [...h.detector.turnAudio];
      h.pendingMs = h.pending.reduce((n, f) => n + durationMs(f), 0);
    }
    for (const e of events) {
      switch (e.type) {
        case 'speech.started':
          h.voiced = true;
          this.emit('speech.started', { party: h.party });
          break;
        case 'speech.stopped':
          h.voiced = false;
          this.emit('speech.stopped', { party: h.party });
          break;
        case 'turn.completed':
          h.voiced = false;
          this.cut(h, e.reason === 'silence' ? 'final' : 'trailing');
          break;
        case 'turn.discarded':
          // Too short to be speech (a cough, a click): unless part of it went out already, nothing is sent.
          h.pending = [];
          h.pendingMs = 0;
          break;
      }
    }
    if (this.delivery === 'trailing' && h.detector.active && h.pendingMs >= this.trailingMs) this.cut(h, 'trailing');
  }

  /** Stops everything; nothing more is delivered. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.generation += 1;
    for (const h of this.heard.values()) this.drop(h);
    this.heard.clear();
  }

  private drop(h: Heard): void {
    h.pending = [];
    h.pendingMs = 0;
    h.voiced = false;
    if (h.detector.active) h.detector.reset();
  }

  private cut(h: Heard, piece: 'final' | 'trailing'): void {
    if (h.pending.length === 0) return;
    const audio = concat(h.pending);
    const endedAt = this.now();
    const startedAt = endedAt - Math.round(h.pendingMs);
    h.pending = [];
    h.pendingMs = 0;
    h.seq += 1;
    const seq = h.seq;
    const generation = this.generation;
    const talking = [...this.heard.values()].filter((o) => o !== h && o.voiced).map((o) => o.party.name);
    const stillSpeaking = piece === 'trailing' && h.voiced ? [h.party.name, ...talking] : talking;
    const speaker = h.party;
    // The speech service is behind: this piece is dropped, counted and said, never queued without end (#20).
    if (h.waiting >= ROOM_MAX_WAITING) {
      h.dropped += 1;
      const dropped: RoomPiece = { speaker, piece, seq, text: null, failed: PIECE_FAILED_BEHIND, startedAt, endedAt, stillSpeaking };
      // Said in order, after the pieces still waiting ahead of it (Geen).
      h.chain = h.chain.then(() => void this.emit('piece', dropped));
      return;
    }
    h.waiting += 1;
    // Listen went off (or the room closed) since this piece was cut: its audio goes nowhere,
    // not even to the speech service (Mark, 25 Nov: none of ours hears the tail).
    const wanted = (): boolean => !this.closed && generation === this.generation && this.listening;
    h.chain = h.chain
      .then(async () => {
        if (!wanted()) return;
        const result = await this.transcribe(audio, wanted);
        if (!wanted()) return;
        if (result.text !== null && result.text.trim().length === 0) return;
        const out: RoomPiece = {
          speaker,
          piece,
          seq,
          text: result.text === null ? null : result.text.trim(),
          ...(result.failed !== undefined ? { failed: result.failed } : {}),
          startedAt,
          endedAt,
          stillSpeaking,
        };
        this.emit('piece', out);
      })
      .catch((err: unknown) => {
        this.emit('error', err instanceof Error ? err : new Error(String(err)));
      })
      .finally(() => {
        h.waiting -= 1;
      });
  }

  /** The party heard under `identity` (the same one its pieces name), or undefined. */
  partyOf(identity: string): RoomListenerParty | undefined {
    return this.heard.get(identity)?.party;
  }

  /** How many of `identity`'s pieces were dropped because the speech service was behind (#20). */
  droppedPieces(identity: string): number {
    return this.heard.get(identity)?.dropped ?? 0;
  }

  /** `stt` with retries, then the fallback provider; null text (never invented words) when both fail. */
  private async transcribe(audio: PcmFrame, wanted: () => boolean = () => true): Promise<{ text: string | null; failed?: string }> {
    const retries = this.opts.sttRetries ?? 1;
    const delay = this.opts.retryDelayMs ?? 250;
    // The provider's own error text never leaves here (#19): it can carry request details; the piece says fixed words.
    for (let attempt = 0; attempt <= retries; attempt++) {
      // No retry, and no fallback, once Listen is off.
      if (!wanted()) return { text: null, failed: PIECE_FAILED_LISTEN_OFF };
      try {
        return { text: (await transcribeOnce(this.opts.stt, audio)).text };
      } catch {
        if (attempt < retries) await new Promise((r) => setTimeout(r, delay * (attempt + 1)));
      }
    }
    if (this.opts.fallbackStt !== undefined && wanted()) {
      try {
        return { text: (await transcribeOnce(this.opts.fallbackStt, audio)).text };
      } catch {
        // Said below, in the same fixed words.
      }
    }
    return { text: null, failed: PIECE_FAILED_SPEECH };
  }
}

/** One finished piece of audio through either kind of provider: a streaming one gets it in one push. */
async function transcribeOnce(stt: SttProvider, audio: PcmFrame): Promise<SttResult> {
  if (stt.kind === 'batch') return stt.transcribe(audio);
  const session = await stt.open();
  try {
    session.push(audio);
    return await session.finish();
  } catch (err) {
    session.cancel();
    throw err;
  }
}
