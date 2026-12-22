#!/usr/bin/env node
import {
  AudioFrame,
  AudioSource,
  AudioStream,
  LocalAudioTrack,
  Room,
  RoomEvent,
  TrackKind,
  TrackPublishOptions,
  TrackSource,
  type RemoteTrack,
} from '@livekit/rtc-node';
import { AgentClient, type AgentCallEvent, type CallSnapshot } from '@takeida/acp-core';

/**
 * A stand-in ACP agent for testing the phone without AgentHub. It accepts every
 * call, joins the LiveKit room server-side (the same path AgentHub's call bridge
 * will use), plays a short tone every few seconds, logs how loud the caller is,
 * and echoes chat messages. Env: ACP_URL, ACP_AGENT_ID, ACP_AGENT_KEY.
 */
const SAMPLE_RATE = 48_000;
const FRAME_MS = 20;
const SAMPLES = (SAMPLE_RATE * FRAME_MS) / 1000;

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing ${name}`);
  return v;
}

const client = new AgentClient({ url: env('ACP_URL'), agentId: env('ACP_AGENT_ID'), agentKey: env('ACP_AGENT_KEY') });
const rooms = new Map<string, { room: Room; stop: () => void }>();

client.on('invite', (call: CallSnapshot) => {
  console.log(`incoming call ${call.callId} from ${call.caller.id}; accepting`);
  client.accept(call.callId).catch((err: Error) => console.error('accept failed:', err.message));
});

client.on('call', (e: AgentCallEvent) => {
  console.log(`${e.event} ${e.call.callId} -> ${e.call.state}${e.call.endReason ? ` (${e.call.endReason})` : ''}`);
  if (e.event === 'call.connecting' && e.media) void join(e.call.callId, e.media.url, e.media.token);
  if (e.call.state === 'ended') void leave(e.call.callId);
});

client.on('chat', (m: { chat_id: string; text: string }) => {
  console.log(`chat from ${m.chat_id}: ${m.text}`);
  client.sendChat(m.chat_id, `echo: ${m.text}`, `echo-${Date.now()}`).catch((err: Error) => console.error('chat failed:', err.message));
});

async function join(callId: string, url: string, token: string): Promise<void> {
  const room = new Room();
  room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack) => {
    if (track.kind === TrackKind.KIND_AUDIO) void meter(callId, track);
  });
  await room.connect(url, token, { autoSubscribe: true, dynacast: false });
  const source = new AudioSource(SAMPLE_RATE, 1);
  const track = LocalAudioTrack.createAudioTrack('demo-tone', source);
  const options = new TrackPublishOptions();
  options.source = TrackSource.SOURCE_MICROPHONE;
  await room.localParticipant!.publishTrack(track, options);
  console.log(`joined media for ${callId}`);

  let running = true;
  void (async () => {
    let phase = 0;
    let frameNo = 0;
    while (running) {
      // 400 ms beep at 440 Hz every 3 s, silence otherwise.
      const beeping = frameNo % 150 < 20;
      const frame = AudioFrame.create(SAMPLE_RATE, 1, SAMPLES);
      for (let i = 0; i < SAMPLES; i++) {
        frame.data[i] = beeping ? Math.round(Math.sin(phase) * 6000) : 0;
        phase += (2 * Math.PI * 440) / SAMPLE_RATE;
      }
      await source.captureFrame(frame);
      frameNo += 1;
    }
  })();
  rooms.set(callId, { room, stop: () => { running = false; void source.close(); } });
}

/** Logs the caller's loudness once a second: proof that inbound audio arrives. */
async function meter(callId: string, track: RemoteTrack): Promise<void> {
  const stream = new AudioStream(track, { sampleRate: 16_000, numChannels: 1 });
  let sum = 0;
  let count = 0;
  let last = Date.now();
  for await (const frame of stream) {
    for (const s of frame.data) sum += s * s;
    count += frame.data.length;
    if (Date.now() - last >= 1000) {
      const rms = Math.sqrt(sum / Math.max(1, count));
      console.log(`[${callId.slice(0, 10)}] caller level ${rms.toFixed(0)} ${'#'.repeat(Math.min(40, Math.round(rms / 100)))}`);
      sum = 0;
      count = 0;
      last = Date.now();
    }
  }
}

async function leave(callId: string): Promise<void> {
  const entry = rooms.get(callId);
  if (!entry) return;
  rooms.delete(callId);
  entry.stop();
  await entry.room.disconnect();
  console.log(`left media for ${callId}`);
}

await client.connect();
console.log(`demo agent ${env('ACP_AGENT_ID')} connected; waiting for calls`);
process.on('SIGINT', () => { client.close(); process.exit(0); });
process.on('SIGTERM', () => { client.close(); process.exit(0); });
