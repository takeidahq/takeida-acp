import { rms, type PcmFrame } from './audio.js';

/** Per-frame verdict from a voice activity detector. */
export interface VadResult {
  readonly speech: boolean;
  readonly level: number;
}

/** Replaceable VAD contract; a Silero/ONNX implementation can slot in later (spec §6.4). */
export interface Vad {
  process(frame: PcmFrame): VadResult;
  reset(): void;
}

export interface EnergyVadOptions {
  /** Speech must be this many times louder than the noise floor. */
  readonly ratio?: number;
  /** Absolute level below which nothing counts as speech. */
  readonly minLevel?: number;
  /** How fast the noise floor follows quiet input (0..1 per frame). */
  readonly adapt?: number;
}

/**
 * Energy VAD with an adaptive noise floor. No native dependencies. It answers
 * "is there voice in this frame", not "has the person finished": that is the
 * turn detector's job.
 */
export class EnergyVad implements Vad {
  private floor = 0;
  private readonly ratio: number;
  private readonly minLevel: number;
  private readonly adapt: number;

  constructor(opts: EnergyVadOptions = {}) {
    this.ratio = opts.ratio ?? 3;
    this.minLevel = opts.minLevel ?? 300;
    this.adapt = opts.adapt ?? 0.05;
  }

  process(frame: PcmFrame): VadResult {
    const level = rms(frame.samples);
    const threshold = Math.max(this.minLevel, this.floor * this.ratio);
    const speech = level >= threshold;
    // Only quiet frames teach the floor, so a long sentence does not raise it.
    if (!speech) this.floor = this.floor === 0 ? level : this.floor + (level - this.floor) * this.adapt;
    return { speech, level };
  }

  reset(): void {
    this.floor = 0;
  }
}
