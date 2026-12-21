import { resample, rms, type PcmFrame } from './audio.js';
import type { Vad, VadResult } from './vad.js';

/**
 * The parts of onnxruntime-node this module uses. Declared here so
 * `onnxruntime-node` stays an optional peer dependency: it is loaded only
 * when a Silero model is.
 */
interface OrtTensor {
  readonly data: ArrayLike<number> | ArrayLike<bigint>;
}
interface OrtSession {
  run(feeds: Record<string, OrtTensor>): Promise<Record<string, OrtTensor>>;
}
interface OrtModule {
  Tensor: new (type: string, data: Float32Array | BigInt64Array, dims: readonly number[]) => OrtTensor;
  InferenceSession: { create(path: string, opts?: Record<string, unknown>): Promise<OrtSession> };
}

/** Silero v5 works on 512-sample windows at 16 kHz, with the last 64 samples of the previous window as context. */
const RATE = 16_000;
const WINDOW = 512;
const CONTEXT = 64;
const STATE_SIZE = 2 * 1 * 128;

export interface SileroVadOptions {
  /** Speech starts when the model's probability reaches this (Silero's default 0.5). */
  readonly threshold?: number;
  /** Speech continues until the probability drops below this (Silero's default: threshold − 0.15). */
  readonly negThreshold?: number;
}

/**
 * A loaded Silero VAD model (MIT, github.com/snakers4/silero-vad). One model
 * serves every call; each call gets its own detector state from `createVad`.
 */
export class SileroVadModel {
  private constructor(
    private readonly ort: OrtModule,
    private readonly session: OrtSession,
  ) {}

  static async load(modelPath: string): Promise<SileroVadModel> {
    let ort: OrtModule;
    try {
      ort = (await import('onnxruntime-node' as string)) as OrtModule;
    } catch {
      throw new Error('Silero VAD needs the optional dependency onnxruntime-node');
    }
    // Explicit thread counts: in containers ONNX Runtime's default affinity pinning fails noisily.
    const session = await ort.InferenceSession.create(modelPath, { intraOpNumThreads: 1, interOpNumThreads: 1 });
    return new SileroVadModel(ort, session);
  }

  createVad(opts: SileroVadOptions = {}): SileroVad {
    return new SileroVad(this.ort, this.session, opts);
  }
}

/**
 * Neural voice activity detection: tells a person speaking apart from
 * noise, knocks, music and tones, which an energy detector cannot. `process`
 * stays synchronous for the turn detector: windows are scored in the
 * background and the answer lags the audio by at most one window (~32 ms).
 */
export class SileroVad implements Vad {
  private readonly threshold: number;
  private readonly negThreshold: number;
  private pending = new Float32Array(0);
  private state = new Float32Array(STATE_SIZE);
  private context = new Float32Array(CONTEXT);
  private speech = false;
  private chain: Promise<void> = Promise.resolve();
  private generation = 0;
  private lastProbability = 0;

  constructor(
    private readonly ort: OrtModule,
    private readonly session: OrtSession,
    opts: SileroVadOptions,
  ) {
    this.threshold = opts.threshold ?? 0.5;
    this.negThreshold = opts.negThreshold ?? Math.max(0.01, this.threshold - 0.15);
  }

  /** The latest speech probability (0..1), for diagnostics. */
  get probability(): number {
    return this.lastProbability;
  }

  process(frame: PcmFrame): VadResult {
    const pcm = resample(frame, RATE).samples;
    const merged = new Float32Array(this.pending.length + pcm.length);
    merged.set(this.pending, 0);
    for (let i = 0; i < pcm.length; i++) merged[this.pending.length + i] = (pcm[i] ?? 0) / 32768;
    let offset = 0;
    for (; offset + WINDOW <= merged.length; offset += WINDOW) {
      const window = merged.slice(offset, offset + WINDOW);
      const gen = this.generation;
      this.chain = this.chain.then(() => this.score(window, gen)).catch(() => undefined);
    }
    this.pending = merged.slice(offset);
    return { speech: this.speech, level: rms(frame.samples) };
  }

  reset(): void {
    this.generation += 1;
    this.pending = new Float32Array(0);
    this.state = new Float32Array(STATE_SIZE);
    this.context = new Float32Array(CONTEXT);
    this.speech = false;
    this.lastProbability = 0;
  }

  /** Resolves once every window pushed so far has been scored (tests, diagnostics). */
  settle(): Promise<void> {
    return this.chain;
  }

  private async score(window: Float32Array, gen: number): Promise<void> {
    if (gen !== this.generation) return;
    const input = new Float32Array(CONTEXT + WINDOW);
    input.set(this.context, 0);
    input.set(window, CONTEXT);
    const out = await this.session.run({
      input: new this.ort.Tensor('float32', input, [1, CONTEXT + WINDOW]),
      state: new this.ort.Tensor('float32', this.state, [2, 1, 128]),
      sr: new this.ort.Tensor('int64', BigInt64Array.from([BigInt(RATE)]), []),
    });
    if (gen !== this.generation) return;
    const probability = Number((out['output']?.data as ArrayLike<number>)[0] ?? 0);
    this.state = Float32Array.from((out['stateN']?.data as ArrayLike<number>) ?? this.state);
    this.context = window.slice(WINDOW - CONTEXT);
    this.lastProbability = probability;
    // Hysteresis: start on a confident window, stop only when clearly not speech.
    if (!this.speech && probability >= this.threshold) this.speech = true;
    else if (this.speech && probability < this.negThreshold) this.speech = false;
  }
}
