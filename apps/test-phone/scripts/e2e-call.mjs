#!/usr/bin/env node
// End-to-end check of a running test phone, without a browser: logs in on /ui
// like the page does, calls an agent, joins the LiveKit room as the user,
// sends a tone, measures the agent's audio, checks chat echo, hangs up.
//   PHONE_URL=ws://127.0.0.1:8790/ui PHONE_USER=owner PHONE_SECRET=… AGENT=demo node scripts/e2e-call.mjs
import WebSocket from 'ws';
import { AudioFrame, AudioSource, AudioStream, LocalAudioTrack, Room, RoomEvent, TrackKind, TrackPublishOptions, TrackSource } from '@livekit/rtc-node';

const { PHONE_URL = 'ws://127.0.0.1:8790/ui', PHONE_USER, PHONE_SECRET, AGENT = 'demo' } = process.env;
const results = {};
const fail = (why) => { console.error(JSON.stringify({ ok: false, why, results })); process.exit(1); };
setTimeout(() => fail('overall timeout'), 40_000).unref();

const ws = new WebSocket(PHONE_URL);
const inbox = [];
const waiters = [];
ws.on('message', (d) => {
  const m = JSON.parse(d.toString());
  inbox.push(m);
  for (const w of [...waiters]) if (w.match(m)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(m); }
});
const next = (match, ms = 10_000, what = 'message') => new Promise((resolve, reject) => {
  const hit = inbox.find(match);
  if (hit) { inbox.splice(inbox.indexOf(hit), 1); return resolve(hit); }
  const t = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms);
  waiters.push({ match, resolve: (m) => { clearTimeout(t); resolve(m); } });
});
const send = (m) => ws.send(JSON.stringify(m));
await new Promise((r) => ws.once('open', r));

try {
  send({ t: 'login', user: PHONE_USER, secret: PHONE_SECRET });
  const ready = await next((m) => m.t === 'ready' || m.t === 'error', 5000, 'login');
  if (ready.t !== 'ready') fail(`login: ${ready.message}`);
  results.agentOnline = ready.agents.find((a) => a.id === AGENT)?.online === true;

  const t0 = Date.now();
  send({ t: 'call', agentId: AGENT });
  const connecting = await next((m) => m.t === 'call' && m.event === 'call.connecting', 10_000, 'call.connecting');
  results.acceptMs = Date.now() - t0;
  const callId = connecting.call.callId;

  const room = new Room();
  let peakRms = 0;
  room.on(RoomEvent.TrackSubscribed, async (track) => {
    if (track.kind !== TrackKind.KIND_AUDIO) return;
    results.agentTrack = true;
    let sum = 0, n = 0;
    for await (const f of new AudioStream(track, { sampleRate: 16000, numChannels: 1 })) {
      for (const s of f.data) sum += s * s;
      n += f.data.length;
      if (n >= 1600) { peakRms = Math.max(peakRms, Math.sqrt(sum / n)); sum = 0; n = 0; }
    }
  });
  await room.connect(connecting.media.url, connecting.media.token, { autoSubscribe: true, dynacast: false });
  const source = new AudioSource(48000, 1);
  const opts = new TrackPublishOptions();
  opts.source = TrackSource.SOURCE_MICROPHONE;
  await room.localParticipant.publishTrack(LocalAudioTrack.createAudioTrack('e2e-mic', source), opts);
  let sending = true, phase = 0;
  (async () => { while (sending) { const f = AudioFrame.create(48000, 1, 960); for (let i = 0; i < 960; i++) { f.data[i] = Math.round(Math.sin(phase) * 5000); phase += 2 * Math.PI * 1000 / 48000; } await source.captureFrame(f); } })();

  const connected = await next((m) => m.t === 'call' && m.event === 'call.connected', 10_000, 'call.connected (LiveKit webhook)');
  results.connectedMs = Date.now() - t0;
  results.state = connected.call.state;

  send({ t: 'chat', agentId: AGENT, text: 'ping from e2e' });
  const echo = await next((m) => m.t === 'chat' && m.from.kind === 'agent', 5000, 'chat echo');
  results.chatEcho = echo.text;

  await new Promise((r) => setTimeout(r, 4000)); // agent beeps every 3 s
  results.agentPeakRms = Math.round(peakRms);

  send({ t: 'cmd', callId, type: 'call.hangup' });
  const ended = await next((m) => m.t === 'call' && m.event === 'call.ended', 5000, 'call.ended');
  results.endReason = ended.call.endReason;
  sending = false;
  await room.disconnect();
  ws.close();

  const ok = results.agentOnline && results.state === 'connected' && results.agentTrack && results.agentPeakRms > 500 && results.chatEcho === 'echo: ping from e2e' && results.endReason === 'completed';
  console.log(JSON.stringify({ ok, results }));
  process.exit(ok ? 0 : 1);
} catch (err) {
  fail(err.message);
}
