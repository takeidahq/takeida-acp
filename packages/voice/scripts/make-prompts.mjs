// Generates the placeholder call recordings shipped in packages/voice/prompts.
//
//   VOICESTUDIO_URL=http://<host>:<port> VOICESTUDIO_API_KEY=... node scripts/make-prompts.mjs [out]
//
// Any OpenAI-compatible /v1/audio/speech server works; the voice is chosen by
// a plain description plus a fixed seed so every recording of one set sounds
// like the same speaker. Output: <out>/<voice>/<name>.wav, 16-bit mono 16 kHz.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const base = process.env.VOICESTUDIO_URL;
if (!base) throw new Error('Set VOICESTUDIO_URL to the TTS server root, e.g. http://<host>:<port>.');
const [out = 'prompts'] = process.argv.slice(2);
const RATE = 16_000;

/** What each recording says. Keep the names in sync with PROMPT_NAMES in src/prompts.ts. */
const TEXTS = {
  unavailable: "Hi, I can't take your call right now. Leave a short message after the tone, and I'll get back to you as soon as I can.",
  'voicemail-saved': "Thanks, I've got your message. I'll get back to you soon. Bye for now.",
  trouble: "Sorry, I'm having trouble getting started right now. Please try again in a few minutes, or send me a message in the chat.",
  paused: "I'm sorry, I've reached my usage limit for now, so I have to hang up. I'll message you as soon as I'm back.",
  restarting: 'I have to restart now. Call me back in a minute.',
};

const VOICES = {
  female: { instructions: 'female, young adult, calm and friendly, moderate pitch, clear speech', seed: 4242 },
  male: { instructions: 'male, adult, calm and friendly, low to moderate pitch, clear speech', seed: 1717 },
};

function readWav(buf) {
  let off = 12;
  let rate = 0;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') rate = buf.readUInt32LE(off + 12);
    if (id === 'data') {
      const data = buf.subarray(off + 8, off + 8 + size - (size % 2));
      return { rate, samples: new Int16Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.length)) };
    }
    off += 8 + size + (size % 2);
  }
  throw new Error('no data chunk in WAV');
}

function resample(samples, from, to) {
  if (from === to) return samples;
  const ratio = from / to;
  const n = Math.floor(samples.length / ratio);
  const outSamples = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const p = i * ratio;
    const l = Math.floor(p);
    const r = Math.min(l + 1, samples.length - 1);
    const f = p - l;
    outSamples[i] = Math.round(samples[l] * (1 - f) + samples[r] * f);
  }
  return outSamples;
}

function toWav(samples, rate) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + samples.length * 2, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(samples.length * 2, 40);
  return Buffer.concat([header, Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength)]);
}

for (const [voice, style] of Object.entries(VOICES)) {
  mkdirSync(join(out, voice), { recursive: true });
  for (const [name, input] of Object.entries(TEXTS)) {
    const res = await fetch(`${base.replace(/\/+$/, '')}/v1/audio/speech`, {
      method: 'POST',
      headers: { authorization: `Bearer ${process.env.VOICESTUDIO_API_KEY ?? ''}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'tts-1', voice: 'alloy', response_format: 'wav', input, instructions: style.instructions, seed: style.seed, num_step: 32 }),
    });
    if (!res.ok) throw new Error(`${voice}/${name}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    const { rate, samples } = readWav(Buffer.from(await res.arrayBuffer()));
    const pcm = resample(samples, rate, RATE);
    writeFileSync(join(out, voice, `${name}.wav`), toWav(pcm, RATE));
    console.log(`${voice}/${name}.wav ${(pcm.length / RATE).toFixed(1)} s`);
  }
}
