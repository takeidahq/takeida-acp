import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SileroVadModel, createVadFactory, type PcmFrame } from '../src/index.js';

const modelPath = fileURLToPath(new URL('../models/silero_vad.onnx', import.meta.url));

/** 20 ms frames at `rate`, as the call bridge delivers them. */
function frames(samples: Int16Array, rate: number): PcmFrame[] {
  const per = (rate * 20) / 1000;
  const out: PcmFrame[] = [];
  for (let i = 0; i + per <= samples.length; i += per) out.push({ samples: samples.slice(i, i + per), sampleRate: rate });
  return out;
}

async function speechShare(model: SileroVadModel, input: PcmFrame[]): Promise<number> {
  const vad = model.createVad();
  let speech = 0;
  for (const f of input) {
    await vad.settle();
    if (vad.process(f).speech) speech += 1;
  }
  return speech / input.length;
}

const raw = readFileSync(fileURLToPath(new URL('./fixtures/speech-24k.pcm', import.meta.url)));
const spoken = frames(new Int16Array(raw.buffer, raw.byteOffset, raw.length / 2), 24_000);
const len = 16_000 * 3;
const tone = frames(Int16Array.from({ length: len }, (_, i) => Math.round(9000 * Math.sin((2 * Math.PI * 440 * i) / 16_000))), 16_000);
const noise = frames(Int16Array.from({ length: len }, () => Math.round((Math.random() * 2 - 1) * 9000)), 16_000);
const knocks = frames(
  Int16Array.from({ length: len }, (_, i) => (i % 8000 < 800 ? Math.round((Math.random() * 2 - 1) * 26000 * Math.exp(-(i % 8000) / 150)) : 0)),
  16_000,
);

describe('SileroVad', () => {
  it('hears a person speaking', async () => {
    const model = await SileroVadModel.load(modelPath);
    expect(await speechShare(model, spoken)).toBeGreaterThan(0.5);
  });

  it('ignores a tone, white noise and knocks that an energy detector would call speech', async () => {
    const model = await SileroVadModel.load(modelPath);
    expect(await speechShare(model, tone)).toBe(0);
    expect(await speechShare(model, noise)).toBe(0);
    expect(await speechShare(model, knocks)).toBe(0);
  });

  it('starts clean after reset', async () => {
    const model = await SileroVadModel.load(modelPath);
    const vad = model.createVad();
    for (const f of spoken) vad.process(f);
    await vad.settle();
    vad.reset();
    expect(vad.process(tone[0]!).speech).toBe(false);
  });

  it('is chosen by config, energy staying the dependency-free default', async () => {
    const silero = await createVadFactory({ kind: 'silero', modelPath });
    const energy = await createVadFactory(undefined);
    expect(silero()).not.toBe(silero());
    expect(energy().constructor.name).toBe('EnergyVad');
  });
});
