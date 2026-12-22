/** Mono 16-bit PCM with its sample rate. Every audio buffer in @takeida/acp-voice uses this shape. */
export interface PcmFrame {
  readonly samples: Int16Array;
  readonly sampleRate: number;
}

/** The rate VAD, turn detection and STT work at. Callers may push any rate; it is converted. */
export const PIPELINE_RATE = 16_000;

export function durationMs(frame: PcmFrame): number {
  return (frame.samples.length / frame.sampleRate) * 1000;
}

/** Root-mean-square level of a frame, 0..32767. */
export function rms(samples: Int16Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (const s of samples) sum += s * s;
  return Math.sqrt(sum / samples.length);
}

/**
 * Linear-interpolation resampler. Good enough for speech going to VAD/STT;
 * not meant for music. Returns the input untouched when rates already match.
 */
export function resample(frame: PcmFrame, targetRate: number): PcmFrame {
  if (frame.sampleRate === targetRate) return frame;
  const ratio = frame.sampleRate / targetRate;
  const outLength = Math.floor(frame.samples.length / ratio);
  const out = new Int16Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const pos = i * ratio;
    const left = Math.floor(pos);
    const right = Math.min(left + 1, frame.samples.length - 1);
    const frac = pos - left;
    out[i] = Math.round((frame.samples[left] ?? 0) * (1 - frac) + (frame.samples[right] ?? 0) * frac);
  }
  return { samples: out, sampleRate: targetRate };
}

export function concat(frames: readonly PcmFrame[]): PcmFrame {
  const sampleRate = frames[0]?.sampleRate ?? PIPELINE_RATE;
  const total = frames.reduce((n, f) => n + f.samples.length, 0);
  const out = new Int16Array(total);
  let offset = 0;
  for (const f of frames) {
    if (f.sampleRate !== sampleRate) throw new Error('concat needs frames of one sample rate');
    out.set(f.samples, offset);
    offset += f.samples.length;
  }
  return { samples: out, sampleRate };
}

/** Wraps PCM in a minimal WAV (RIFF) container, for HTTP STT uploads. */
export function toWav(frame: PcmFrame): Buffer {
  const dataBytes = frame.samples.length * 2;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(frame.sampleRate, 24);
  header.writeUInt32LE(frame.sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataBytes, 40);
  return Buffer.concat([header, Buffer.from(frame.samples.buffer, frame.samples.byteOffset, dataBytes)]);
}

/**
 * Reads a PCM16 mono/stereo WAV. Returns the sample rate and the byte offset of
 * the data chunk; stereo is rejected (TTS for calls is mono).
 */
export function parseWavHeader(buf: Buffer): { sampleRate: number; dataOffset: number } | null {
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  let offset = 12;
  let sampleRate = 0;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === 'fmt ') {
      const format = buf.readUInt16LE(offset + 8);
      const channels = buf.readUInt16LE(offset + 10);
      const bits = buf.readUInt16LE(offset + 22);
      if (format !== 1 || channels !== 1 || bits !== 16) throw new Error('WAV must be 16-bit PCM mono');
      sampleRate = buf.readUInt32LE(offset + 12);
    }
    if (id === 'data') return sampleRate > 0 ? { sampleRate, dataOffset: offset + 8 } : null;
    offset += 8 + size + (size % 2);
  }
  return null;
}

/** Turns a byte stream into whole Int16 samples, carrying an odd trailing byte forward. */
export class Pcm16Reader {
  private carry: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Int16Array {
    const buf = this.carry.length > 0 ? Buffer.concat([this.carry, chunk]) : chunk;
    const usable = buf.length - (buf.length % 2);
    this.carry = Buffer.from(buf.subarray(usable));
    const copy = Buffer.from(buf.subarray(0, usable));
    return new Int16Array(copy.buffer, copy.byteOffset, usable / 2);
  }
}

/**
 * A copy of `frame` with a linear fade-in over its first `inMs` and fade-out
 * over its last `outMs` (each capped at the frame's length). Clips joined end
 * to end, or cut off on interruption, then meet at zero instead of clicking.
 */
export function fadeEdges(frame: PcmFrame, inMs: number, outMs: number): PcmFrame {
  const n = frame.samples.length;
  const fadeIn = Math.min(n, Math.round((frame.sampleRate * inMs) / 1000));
  const fadeOut = Math.min(n, Math.round((frame.sampleRate * outMs) / 1000));
  if (fadeIn === 0 && fadeOut === 0) return frame;
  const out = Int16Array.from(frame.samples);
  for (let i = 0; i < fadeIn; i++) out[i] = Math.round((out[i] ?? 0) * (i / fadeIn));
  for (let i = 0; i < fadeOut; i++) {
    const at = n - 1 - i;
    out[at] = Math.round((out[at] ?? 0) * (i / fadeOut));
  }
  return { samples: out, sampleRate: frame.sampleRate };
}
