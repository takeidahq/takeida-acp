import type { AudioSink, PcmFrame, TtsProvider } from '../src/index.js';

export const RATE = 16_000;
export const FRAME_MS = 20;

/** `ms` of a 300 Hz tone (speech stand-in) or silence, as 20 ms frames. */
export function frames(ms: number, amplitude: number): PcmFrame[] {
  const per = (RATE * FRAME_MS) / 1000;
  const out: PcmFrame[] = [];
  let phase = 0;
  for (let t = 0; t < ms; t += FRAME_MS) {
    const samples = new Int16Array(per);
    for (let i = 0; i < per; i++) {
      samples[i] = Math.round(Math.sin(phase) * amplitude);
      phase += (2 * Math.PI * 300) / RATE;
    }
    out.push({ samples, sampleRate: RATE });
  }
  return out;
}

export const speech = (ms: number): PcmFrame[] => frames(ms, 4000);
export const silence = (ms: number): PcmFrame[] => frames(ms, 0);

/** Sink that plays nothing on its own: the test says how much has been heard. */
export class FakeSink implements AudioSink {
  writtenMs = 0;
  playedMs = 0;
  cleared = 0;
  async write(frame: PcmFrame): Promise<void> {
    this.writtenMs += (frame.samples.length / frame.sampleRate) * 1000;
  }
  clear(): void {
    this.cleared += 1;
    this.playedMs = this.writtenMs;
  }
  queuedMs(): number {
    return Math.max(0, this.writtenMs - this.playedMs);
  }
}

/** TTS that returns 1 s of audio per sentence, optionally slowly. */
export function fakeTts(delayMs = 0): TtsProvider & { said: string[] } {
  const said: string[] = [];
  return {
    said,
    async *synthesize(text: string, signal: AbortSignal) {
      said.push(text);
      for (let i = 0; i < 10; i++) {
        if (signal.aborted) return;
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        yield { samples: new Int16Array(1600), sampleRate: RATE };
      }
    },
  };
}

export const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms));
