import { concat, durationMs, type PcmFrame } from './audio.js';
import type { Vad } from './vad.js';

export interface TurnDetectorOptions {
  /** Silence that ends a turn (spec §6.4). */
  readonly endSilenceMs?: number;
  /** Extra wait when the partial transcript sounds unfinished. */
  readonly hesitationMs?: number;
  /** Hard cap on one utterance. */
  readonly maxTurnMs?: number;
  /** Less speech than this is treated as noise and dropped. */
  readonly minSpeechMs?: number;
  /** Audio kept from before speech starts so the first syllable is not clipped. */
  readonly preRollMs?: number;
  /**
   * Words that, ending a partial transcript, mean the speaker is not done
   * ("and…", "um…"): the turn waits `hesitationMs` longer. English by default.
   */
  readonly unfinishedWords?: readonly string[];
}

/** The default `unfinishedWords` (English). */
export const DEFAULT_UNFINISHED_WORDS: readonly string[] = ['and', 'but', 'so', 'or', 'because', 'actually', 'then', 'um+', 'uh+', 'like', 'the', 'a', 'to'];

export type TurnEvent =
  | { readonly type: 'speech.started' }
  | { readonly type: 'speech.stopped' }
  | {
      readonly type: 'turn.completed';
      readonly audio: PcmFrame;
      readonly speechMs: number;
      readonly reason: 'silence' | 'max_length';
      /** Silence after the caller's last voiced frame, waited before the turn ended (the end-of-turn wait). */
      readonly trailingSilenceMs: number;
    }
  | { readonly type: 'turn.discarded'; readonly speechMs: number };


/**
 * Groups VAD frames into turns. Feed it audio in order with `push`; it returns
 * the events that frame caused. A stable partial transcript can be supplied
 * with `setPartial` so a trailing "and…" waits a little longer.
 */
export class TurnDetector {
  private readonly endSilenceMs: number;
  private readonly hesitationMs: number;
  /** The longest a turn may run before it is ended; also the most audio sent in one transcription. */
  readonly maxTurnMs: number;
  private readonly minSpeechMs: number;
  private readonly preRollMs: number;
  private readonly unfinished: RegExp;

  private inTurn = false;
  private speaking = false;
  private frames: PcmFrame[] = [];
  private preRoll: PcmFrame[] = [];
  private turnMs = 0;
  private speechMs = 0;
  private silenceMs = 0;
  private partial = '';

  constructor(
    private readonly vad: Vad,
    opts: TurnDetectorOptions = {},
  ) {
    this.endSilenceMs = opts.endSilenceMs ?? 700;
    this.hesitationMs = opts.hesitationMs ?? 600;
    this.maxTurnMs = opts.maxTurnMs ?? 30_000;
    this.minSpeechMs = opts.minSpeechMs ?? 250;
    this.preRollMs = opts.preRollMs ?? 200;
    this.unfinished = unfinishedPattern(opts.unfinishedWords ?? DEFAULT_UNFINISHED_WORDS);
  }

  /** True while the caller is mid-utterance (between speech start and turn end). */
  get active(): boolean {
    return this.inTurn;
  }

  /** The current turn's audio so far, starting with the pre-roll from before speech began. */
  get turnAudio(): readonly PcmFrame[] {
    return this.inTurn ? [...this.frames] : [];
  }

  /** Milliseconds of voiced audio in the current turn so far. */
  get currentSpeechMs(): number {
    return this.speechMs;
  }

  setPartial(text: string): void {
    this.partial = text.trim();
  }

  push(frame: PcmFrame): TurnEvent[] {
    const ms = durationMs(frame);
    const { speech } = this.vad.process(frame);
    const events: TurnEvent[] = [];

    if (!this.inTurn) {
      this.keepPreRoll(frame, ms);
      if (!speech) return events;
      this.inTurn = true;
      this.frames = [...this.preRoll];
      this.preRoll = [];
      this.turnMs = this.frames.reduce((n, f) => n + durationMs(f), 0);
      this.speechMs = 0;
      this.silenceMs = 0;
      this.partial = '';
    } else {
      this.frames.push(frame);
      this.turnMs += ms;
    }

    if (speech) {
      if (!this.speaking) events.push({ type: 'speech.started' });
      this.speaking = true;
      this.speechMs += ms;
      this.silenceMs = 0;
    } else {
      if (this.speaking) events.push({ type: 'speech.stopped' });
      this.speaking = false;
      this.silenceMs += ms;
    }

    const wait = this.endSilenceMs + (this.unfinished.test(this.partial) ? this.hesitationMs : 0);
    if (this.silenceMs >= wait) events.push(this.finish('silence'));
    else if (this.turnMs >= this.maxTurnMs) events.push(this.finish('max_length'));
    return events;
  }

  /** Drops any turn in progress (e.g. the call was put on hold). */
  reset(): void {
    this.inTurn = false;
    this.speaking = false;
    this.frames = [];
    this.preRoll = [];
    this.partial = '';
    this.vad.reset();
  }

  private finish(reason: 'silence' | 'max_length'): TurnEvent {
    const speechMs = this.speechMs;
    const trailingSilenceMs = this.silenceMs;
    const audio = concat(this.frames);
    this.inTurn = false;
    this.speaking = false;
    this.frames = [];
    if (speechMs < this.minSpeechMs) return { type: 'turn.discarded', speechMs };
    return { type: 'turn.completed', audio, speechMs, reason, trailingSilenceMs };
  }

  private keepPreRoll(frame: PcmFrame, ms: number): void {
    this.preRoll.push(frame);
    let total = this.preRoll.reduce((n, f) => n + durationMs(f), 0);
    while (total - ms >= this.preRollMs && this.preRoll.length > 1) {
      const dropped = this.preRoll.shift();
      total -= dropped ? durationMs(dropped) : 0;
    }
  }
}

/**
 * A trailing-word test for the words given. Each word is a regex fragment
 * (the defaults use `um+`); anything else in it is matched literally.
 */
function unfinishedPattern(words: readonly string[]): RegExp {
  const parts = words
    .map((w) => w.trim())
    .filter((w) => w.length > 0)
    .map((w) => (/^[\p{L}\p{M}]+\+?$/u.test(w) ? w : w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  if (parts.length === 0) return /$^/;
  return new RegExp(`(?:^|[^\\p{L}])(?:${parts.join('|')})\\s*[,.…]*$`, 'iu');
}
