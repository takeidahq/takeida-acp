import { EventEmitter } from 'node:events';
import { PIPELINE_RATE, concat, durationMs, resample, type PcmFrame } from './audio.js';
import type { StreamingSttSession, SttProvider, TtsProvider } from './providers/types.js';
import { Speaker, type AudioSink, type SpeakerOptions } from './speaker.js';
import { TurnDetector, type TurnDetectorOptions } from './turn-detector.js';
import { EnergyVad, type Vad } from './vad.js';

/** A finished spoken turn, handed to the agent harness. */
export interface VoiceTurn {
  readonly text: string;
  /** The caller spoke over the agent's previous reply. */
  readonly interrupted: boolean;
  /** What the caller heard of that reply before cutting in ('' if nothing). */
  readonly heard: string;
  readonly speechMs: number;
}

export interface SpeakRequest {
  readonly text: string;
}

/**
 * Whether speech was taken. Speech is void (`accepted: false`) once the
 * caller has started talking over the agent, until their new words have been
 * handed to the harness: what the agent prepared before that is stale.
 */
export type SpeakResult =
  | { readonly accepted: true }
  | { readonly accepted: false; readonly reason: 'interrupted' | 'caller-speaking' | 'inactive' };

/**
 * How ACP Voice talks to an existing text harness (spec §6.6). Capabilities
 * are declared honestly; optional methods exist only where the harness can do them.
 */
export interface VoiceAgentAdapter {
  readonly capabilities: { readonly streamingText: boolean; readonly cancelResponse: boolean; readonly cancelTask: boolean };
  submitTurn(turn: VoiceTurn): Promise<void>;
  /** Registers the handler for "the agent wants to say this"; returns an unsubscribe function. */
  onSpeak(handler: (request: SpeakRequest) => SpeakResult): () => void;
  interruptResponse?(): Promise<void>;
  cancelTask?(taskId: string): Promise<void>;
}

export interface ConversationOptions {
  readonly stt: SttProvider;
  readonly tts: TtsProvider;
  readonly sink: AudioSink;
  readonly adapter: VoiceAgentAdapter;
  readonly vad?: Vad;
  readonly turn?: TurnDetectorOptions;
  /** Caller speech over the agent longer than this interrupts it. */
  readonly bargeInMs?: number;
  /** Ignore caller speech this soon after the agent starts talking (echo / onset guard). */
  readonly onsetGuardMs?: number;
  /** How speech is generated: look-ahead, fades, the wait for first audio and retries. */
  readonly speaker?: SpeakerOptions;
  readonly now?: () => number;
}

/** Per-stage timings, in ms, emitted as `metrics` (spec §7.5). */
export interface TurnMetrics {
  /**
   * The end-of-turn wait: from the caller's last voiced frame until the turn
   * ended. `sttMs` starts where this stops, so the caller's whole wait is
   * this plus what follows. Absent for a held turn sent on later.
   */
  readonly endOfTurnMs?: number;
  readonly sttMs: number;
  readonly submitMs: number;
  /** Set when the transcript came from a provider's fallback path, with why. */
  readonly sttFallback?: string;
}

/**
 * The caller spoke a turn that could not be transcribed, after a retry. The
 * harness is told (`turn.failed`) so the agent can ask them to repeat it,
 * instead of the words vanishing.
 */
export interface FailedTurn {
  readonly error: string;
  /** The caller spoke over the agent's previous reply. */
  readonly interrupted: boolean;
  /** What the caller heard of that reply before cutting in ('' if nothing). */
  readonly heard: string;
  readonly speechMs: number;
}

/** A sentence the agent asked to say that was not played, after a retry (`speech.failed`). */
export interface FailedSpeech {
  readonly text: string;
  readonly error: string;
}

/**
 * The voice runtime for one call. Feed it caller audio with `pushAudio`; it
 * detects turns, transcribes them, hands them to the harness, speaks whatever
 * the harness asks to say, and stops speaking when the caller cuts in. Speech
 * interruption never cancels the harness's tasks.
 *
 * Events: `speech.started`, `turn.completed` (VoiceTurn), `turn.failed`
 * (FailedTurn), `speech.output.started`, `speech.output.completed`,
 * `speech.sentence.played` (text), `speech.failed` (FailedSpeech),
 * `conversation.interrupted` ({heard}), `interruption.noise` ({heard}),
 * `metrics` (TurnMetrics), `error` (Error).
 *
 * `interruption.noise`: the agent was cut off, but what cut it off turned out
 * to be noise (no words). Nothing from the caller will follow, so the harness
 * should tell the agent to carry on from `heard`.
 */
export class ConversationController extends EventEmitter {
  private readonly detector: TurnDetector;
  private readonly speaker: Speaker;
  private readonly bargeInMs: number;
  private readonly onsetGuardMs: number;
  private readonly now: () => number;
  private readonly unsubscribe: () => void;
  private stream: Promise<StreamingSttSession> | null = null;
  private pending: { heard: string } | null = null;
  /** Set when the caller cut in; cleared once their next turn has been handed over. */
  private staleUntilNextTurn = false;
  /**
   * Speech that ended but has not been handed over yet, because the caller
   * went on before it was: it is joined with what they say next and sent as
   * one turn. With batch STT its audio is held, untranscribed, and the whole
   * turn is transcribed in one request at its real end.
   */
  private held: HeldSpeech | null = null;
  /** Turns ended and waiting in the transcription queue behind the one being finished. */
  private queuedTurns = 0;
  private paused = false;
  private closed = false;
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly opts: ConversationOptions) {
    super();
    this.now = opts.now ?? Date.now;
    // LiveKit's default minimum interruption: half a second of real speech.
    this.bargeInMs = opts.bargeInMs ?? 500;
    this.onsetGuardMs = opts.onsetGuardMs ?? 150;
    this.detector = new TurnDetector(opts.vad ?? new EnergyVad(), opts.turn);
    this.speaker = new Speaker(opts.tts, opts.sink, this.now, opts.speaker);
    this.speaker.on('started', () => this.emit('speech.output.started'));
    this.speaker.on('finished', () => this.emit('speech.output.completed'));
    this.speaker.on('played', (text: string) => this.emit('speech.sentence.played', text));
    this.speaker.on('error', (err: Error, text: string) => {
      this.emit('speech.failed', { text, error: err.message } satisfies FailedSpeech);
      this.fail(err);
    });
    this.unsubscribe = opts.adapter.onSpeak((req) => this.trySpeak(req.text));
  }

  get speaking(): boolean {
    return this.speaker.speaking;
  }

  /**
   * Plays a recording (voicemail greeting, a notice) through the same output
   * as speech. Unlike `speak` it is never refused for being stale: it is the
   * harness talking, not the agent. Ignored once the call is closed or held.
   */
  playRecording(frame: PcmFrame, label: string): boolean {
    if (this.closed || this.paused) return false;
    this.speaker.play(frame, label);
    return true;
  }

  /** The caller is mid-utterance: speech has started and their turn has not ended yet. */
  get callerSpeaking(): boolean {
    return this.detector.active;
  }

  /**
   * Speaks unless that would talk over the caller: refused while they are
   * mid-utterance, and after they cut in until their new turn is handed over,
   * so speech prepared before they spoke is never played.
   */
  trySpeak(text: string): SpeakResult {
    if (this.closed || this.paused) return { accepted: false, reason: 'inactive' };
    if (this.staleUntilNextTurn) return { accepted: false, reason: 'interrupted' };
    if (this.detector.active && this.detector.currentSpeechMs >= this.bargeInMs) return { accepted: false, reason: 'caller-speaking' };
    this.speaker.say(text);
    return { accepted: true };
  }

  pushAudio(frame: PcmFrame): void {
    if (this.paused || this.closed) return;
    const pcm = resample(frame, PIPELINE_RATE);
    if (this.stream) void this.stream.then((s) => s.push(pcm)).catch(() => undefined);

    for (const event of this.detector.push(pcm)) {
      if (event.type === 'speech.started') {
        this.emit('speech.started');
        if (this.opts.stt.kind === 'streaming' && this.stream === null) this.openStream(this.detector.turnAudio);
      } else if (event.type === 'turn.completed') {
        const stream = this.stream;
        this.stream = null;
        const ended = this.now();
        this.queuedTurns += 1;
        this.enqueue(() => {
          this.queuedTurns -= 1;
          return this.completeTurn(event.audio, event.speechMs, stream, ended, event.trailingSilenceMs);
        });
      } else if (event.type === 'turn.discarded') {
        void this.stream?.then((s) => s.cancel()).catch(() => undefined);
        this.stream = null;
        this.staleUntilNextTurn = false;
        this.noiseInterrupted();
        // The "more speech" a held turn waited for was only noise: send what was held.
        this.enqueue(() => this.releaseHeld());
      }
    }
    this.checkBargeIn();
  }

  /** Hold: stop listening and speaking, keep the harness untouched (spec §5.5). */
  pause(): void {
    this.paused = true;
    this.speaker.interrupt();
    this.detector.reset();
    void this.stream?.then((s) => s.cancel()).catch(() => undefined);
    this.stream = null;
    // The turn in progress is dropped with the hold, so nothing will arrive to
    // lift a pending interruption: without this the agent would stay refused
    // ("the caller cut in") after the call resumes.
    this.staleUntilNextTurn = false;
    this.pending = null;
    // A turn held for more speech goes now: no more is coming to join it.
    this.enqueue(() => this.releaseHeld());
  }

  resume(): void {
    this.paused = false;
  }

  /** Call over: release everything. The harness session is not touched. */
  close(): void {
    this.closed = true;
    this.unsubscribe();
    this.pause();
    this.removeAllListeners('metrics');
  }

  private checkBargeIn(): void {
    if (!this.speaker.speaking || !this.detector.active) return;
    if (this.now() - this.speaker.startedAt < this.onsetGuardMs) return;
    if (this.detector.currentSpeechMs < this.bargeInMs) return;
    const heard = this.speaker.interrupt();
    this.pending = { heard };
    this.staleUntilNextTurn = true;
    this.emit('conversation.interrupted', { heard });
  }

  /**
   * Opens a live transcription when speech starts and feeds it the turn so far,
   * pre-roll included: a short first word ("Hi.") lives in the audio from just
   * before the detector was sure it was speech.
   */
  private openStream(sofar: readonly PcmFrame[]): void {
    if (this.opts.stt.kind !== 'streaming') return;
    const opening = this.opts.stt.open();
    this.stream = opening;
    opening
      .then((s) => {
        s.onPartial((text) => this.detector.setPartial(text));
        for (const frame of sofar) s.push(frame);
      })
      .catch((err: Error) => {
        // Left in place: the turn's end finds the failed stream and reports the turn as failed.
        this.fail(err);
      });
  }

  private async completeTurn(
    audio: PcmFrame,
    speechMs: number,
    stream: Promise<StreamingSttSession> | null,
    endedAt: number,
    endOfTurnMs: number,
  ): Promise<void> {
    const held = this.hold(speechMs);
    let fallback: string | undefined;
    try {
      if (this.opts.stt.kind === 'batch') {
        await this.addAudio(held, audio);
        // They went on before this was handed over: no request yet, it is transcribed with what follows.
        if (this.resumed()) return this.emitHeld(held);
        const result = await this.transcribe(concat(held.audio), null);
        // They went on while it was transcribed: that text is dropped and the audio goes with what follows.
        if (this.resumed()) return this.emitHeld(held);
        held.audio.length = 0;
        held.audioMs = 0;
        held.texts.push(result.text.trim());
        fallback = result.fallback;
      } else {
        const result = await this.transcribe(audio, stream);
        held.texts.push(result.text.trim());
        fallback = result.fallback;
        if (this.resumed()) return this.emitHeld(held);
      }
    } catch (err) {
      if (this.closed) return;
      return this.failHeld(err as Error);
    }
    if (this.closed) return;
    return this.handOver(this.now(), endedAt, fallback, endOfTurnMs);
  }

  /** The caller is speaking again, or more of their speech is queued behind this. */
  private resumed(): boolean {
    return this.queuedTurns > 0 || this.detector.active;
  }

  /** The speech held for this turn, with a stretch of `speechMs` and any cut-in it carried added. */
  private hold(speechMs: number): HeldSpeech {
    const held = this.held ?? { texts: [], audio: [], audioMs: 0, speechMs: 0, interrupted: false, heard: '' };
    this.held = held;
    held.speechMs += speechMs;
    if (this.pending !== null && !held.interrupted) {
      held.interrupted = true;
      held.heard = this.pending.heard;
    }
    this.pending = null;
    return held;
  }

  /**
   * Adds a stretch of audio to what is held. One transcription never takes
   * more than a turn's maximum length: past that, what is held so far is
   * transcribed on its own first.
   */
  private async addAudio(held: HeldSpeech, audio: PcmFrame): Promise<void> {
    const ms = durationMs(audio);
    if (held.audio.length > 0 && held.audioMs + ms > this.detector.maxTurnMs) {
      const result = await this.transcribe(concat(held.audio), null);
      held.texts.push(result.text.trim());
      held.audio.length = 0;
      held.audioMs = 0;
    }
    held.audio.push(audio);
    held.audioMs += ms;
  }

  private emitHeld(held: HeldSpeech): void {
    this.emit('turn.held', heldTurn(held));
  }

  /**
   * Hands over everything held as one turn. No words at all (noise): nothing
   * new is coming, so the agent may speak again.
   */
  private async handOver(sttDone: number, endedAt: number, fallback?: string, endOfTurnMs?: number): Promise<void> {
    const held = this.held;
    this.held = null;
    if (held === null) return;
    const turn = heldTurn(held);
    if (turn.text.length === 0) {
      this.staleUntilNextTurn = false;
      if (held.interrupted) this.emit('interruption.noise', { heard: held.heard });
      return;
    }
    return this.submit(turn, sttDone, endedAt, fallback, endOfTurnMs);
  }

  /** One finished turn's transcript. Batch transcription is tried twice: the audio is still in hand. */
  private async transcribe(audio: PcmFrame, stream: Promise<StreamingSttSession> | null): Promise<{ text: string; fallback?: string }> {
    const stt = this.opts.stt;
    if (stt.kind === 'batch') {
      try {
        return await stt.transcribe(audio);
      } catch (err) {
        this.fail(err as Error);
        return stt.transcribe(audio);
      }
    }
    if (stream === null) throw new Error('no transcription stream was open for this turn');
    return (await stream).finish();
  }

  /**
   * The caller's words could not be transcribed. They did speak, so the
   * interruption (if any) is over and the agent may talk again: whatever of
   * the turn was transcribed is handed over, and the agent is told the rest
   * was lost rather than left waiting for words that never arrive.
   */
  private async failHeld(err: Error): Promise<void> {
    const held = this.held;
    this.held = null;
    this.staleUntilNextTurn = false;
    this.fail(err);
    if (held === null) return;
    const turn = heldTurn(held);
    // A cut-in is reported once: with the words that were handed over, else with the failure.
    const told = turn.text.length > 0;
    if (told) await this.submit(turn, this.now(), this.now());
    this.emit('turn.failed', {
      error: err.message,
      interrupted: !told && held.interrupted,
      heard: told ? '' : held.heard,
      speechMs: held.speechMs,
    } satisfies FailedTurn);
  }

  /**
   * If the agent was cut off by what turned out to be noise, says so (with
   * what the caller heard) and forgets the cut-off, so the caller's next real
   * turn is not marked as an interruption.
   */
  private noiseInterrupted(): void {
    if (this.pending === null) return;
    const { heard } = this.pending;
    this.pending = null;
    this.emit('interruption.noise', { heard });
  }

  /** Sends held speech once nothing more is coming to join it, transcribing any audio still held. */
  private async releaseHeld(): Promise<void> {
    const held = this.held;
    if (held === null || this.closed || this.resumed()) return;
    const startedAt = this.now();
    let fallback: string | undefined;
    if (held.audio.length > 0) {
      try {
        const result = await this.transcribe(concat(held.audio), null);
        if (this.closed) return;
        // They started again while it was transcribed: it waits for the rest after all.
        if (this.resumed()) return;
        held.texts.push(result.text.trim());
        held.audio.length = 0;
        held.audioMs = 0;
        fallback = result.fallback;
      } catch (err) {
        if (this.closed) return;
        return this.failHeld(err as Error);
      }
    }
    return this.handOver(this.now(), startedAt, fallback);
  }

  private async submit(turn: VoiceTurn, sttDone: number, endedAt: number, sttFallback?: string, endOfTurnMs?: number): Promise<void> {
    this.emit('turn.completed', turn);
    try {
      await this.opts.adapter.submitTurn(turn);
    } catch (err) {
      this.staleUntilNextTurn = false;
      return this.fail(err as Error);
    }
    // The harness now has the caller's words; what it says next answers them.
    this.staleUntilNextTurn = false;
    this.emit('metrics', {
      ...(endOfTurnMs !== undefined ? { endOfTurnMs } : {}),
      sttMs: sttDone - endedAt,
      submitMs: this.now() - sttDone,
      ...(sttFallback !== undefined ? { sttFallback } : {}),
    } satisfies TurnMetrics);
  }

  /** Turns are transcribed and submitted strictly in order. */
  private enqueue(task: () => Promise<void>): void {
    this.chain = this.chain.then(task, task);
  }

  private fail(err: Error): void {
    if (this.listenerCount('error') > 0) this.emit('error', err);
  }
}

/**
 * Speech not yet handed over: stretches separated by pauses, joined into one
 * turn. `texts` is what has been transcribed; `audio` (batch STT only) is
 * what has not, sent in one request once the turn really ends.
 */
interface HeldSpeech {
  readonly texts: string[];
  readonly audio: PcmFrame[];
  audioMs: number;
  speechMs: number;
  interrupted: boolean;
  heard: string;
}

/** The turn held speech makes; its text is only what has been transcribed so far. */
function heldTurn(held: HeldSpeech): VoiceTurn {
  return {
    text: held.texts.filter((t) => t.length > 0).join(' '),
    interrupted: held.interrupted,
    heard: held.heard,
    speechMs: held.speechMs,
  };
}
