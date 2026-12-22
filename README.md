# Takeida ACP — Agent Call Protocol

ACP, from Takeida, lets a person **call an AI agent and talk to it in real time**, and lets the agent call the person back. The call isn't a separate voice bot. It joins the conversation the agent already has with that person: the same chat, the same memory, the same work in progress. You can text an agent about a task, call it to talk the task through, hang up, and keep texting. The agent never loses its place.

ACP is three things:

1. **A protocol.** A small JSON-over-WebSocket protocol for placing, answering, holding and ending calls between an agent and a *platform* (the app a person calls from).
2. **Two TypeScript packages that implement it.**
   - `@takeida/acp-core` handles signaling: wire schemas, the call state machine, the agent client and a platform server.
   - `@takeida/acp-voice` is an optional voice runtime that lets an agent that only understands text hold a spoken conversation: speech detection, turn-taking, speech-to-text, text-to-speech and barge-in.
3. **A reference platform.** The ACP Test Phone is a small server and browser page you can call agents from.

The full design is in [`docs/specs/2026-11-04-acp-v0.1-design.md`](docs/specs/2026-11-04-acp-v0.1-design.md). This README explains the ideas and how to use the pieces.

---

## Why ACP exists

Most "voice agents" are built voice-first: a speech model wired to a few tools, living apart from wherever you normally talk to your agent. ACP starts from the other end. Your agent already exists. It runs in a harness (for example AgentHub on Claude Code or Codex), you reach it on Telegram, WhatsApp, Discord and so on, and it has sessions, memory, tools and long-running tasks. ACP adds **calling** to that agent without changing what it is:

- **A call belongs to a chat.** Every call carries the chat it belongs to, and the agent joins it to that chat's existing session. What you say on the call and what you type in the chat reach the same session, in order.
- **Ending a call ends only the call.** The audio connection and voice pipeline are released, but the agent's session and any task it started keep running. It can report back by text, or call you again.
- **The agent needs no public address.** The agent opens one outbound WebSocket to the platform, so it can run behind NAT or in a home lab.
- **Text agents can talk.** `@takeida/acp-voice` turns the caller's speech into finished text turns and turns the agent's text back into speech, so a harness that only exchanges text (and answers through tool calls rather than a token stream) can still hold a natural conversation, including being interrupted.

---

## How a call works

ACP separates **signaling** (who calls whom, and what state the call is in) from **media** (the audio itself).

```
   Person (browser / app)                     Platform                          Agent
 ┌────────────────────────┐        ┌─────────────────────────┐        ┌──────────────────────────┐
 │ Call / Accept / Hang up│◀──────▶│ ACP platform server      │◀──────▶│ ACP agent client         │
 │ chat box               │  its   │ (call state = authority) │  ACP   │ (@takeida/acp-core)              │
 │                        │  own   │ mints media tokens       │  over  │                          │
 │                        │  API   │                          │  wss   │ voice runtime            │
 │                        │        │                          │ /acp   │ (@takeida/acp-voice)             │
 └───────────┬────────────┘        └─────────────────────────┘        └────────────┬─────────────┘
             │                                                                      │
             │                     audio (WebRTC)                                   │
             └──────────────────────▶   LiveKit SFU   ◀─────────────────────────────┘
```

- **Signaling plane:** one WebSocket per agent, opened by the agent to the platform's `/acp` endpoint, carrying JSON envelopes.
- **Media plane:** WebRTC through [LiveKit](https://livekit.io). ACP agrees on the media transport and hands each side its own short-lived join token; ACP itself never carries audio in v0.1.

### A call, step by step (person calls agent)

1. The person presses **Call** on the platform. The platform sends the agent `call.invite` with the caller, the media offered and `context.chat_id`, the chat the call belongs to.
2. The agent decides whether this caller may call. In AgentHub only paired people can; anyone else is rejected with `unavailable`, which gives no hint that the agent exists. Otherwise it answers `call.accept`.
3. The platform sends both sides `call.connecting`, each with its own LiveKit URL, room and token. Tokens go only to their holder, never in broadcast events.
4. Both sides join the room. Once audio is up, the platform sends `call.connected`.
5. The two talk. Either side can `call.hold` / `call.resume`; while on hold, nobody publishes audio and the agent's voice pipeline pauses.
6. Either side sends `call.hangup`. The platform ends the call and sends `call.ended` with the reason (`completed`, `declined`, `busy`, `cancelled`, `missed`, `failed`, `disconnected` or `unavailable`).

An agent can also **place** a call (`AgentClient.call(person, chatId)`). The flow is the same in the other direction.

### Call states

The platform is the authority on call state; agents check incoming events against the same rules (`checkCommand` / `applyEvent` in `@takeida/acp-core`) and reject impossible ones.

```
idle ──invite──▶ ringing ──accept──▶ connecting ──media up──▶ connected ⇄ held
  ringing ──reject / cancel / timeout (45 s)──▶ ended
  connecting ──timeout (20 s) / failure──▶ ended (failed)
  connected | held ──hangup / disconnect──▶ ended
```

- There is one active call per chat. A second invite for a busy chat is rejected as `busy`.
- **Glare** (both sides invite each other at once): the platform keeps the invite with the lower `call_id` and cancels the other.
- `ended` is final. Any later command for that call gets `error call_not_active`.

---

## The protocol in brief

Every message is an **envelope**:

```json
{ "acp": "0.1", "id": "01J…", "type": "call.invite", "ts": 1762243200000,
  "call_id": "c_…", "reply_to": "01J…", "payload": { } }
```

| Class | Meaning | Types |
|---|---|---|
| **Command** | A request to change state; always answered by an `ack` | `call.invite`, `call.accept`, `call.reject`, `call.cancel`, `call.hangup`, `call.hold`, `call.resume`, `presence.set` |
| **Event** | A fact, sent only by the platform | `call.ringing`, `call.connecting`, `call.connected`, `call.held`, `call.resumed`, `call.ended` |
| **Ack** | `{ ok: true }` or `{ ok: false, error: { code, message } }` | `ack` |
| **Session** | Connection lifecycle and chat | `hello`, `welcome`, `ping`, `pong`, `chat.message` |

Commands ask, events report: `call.hangup` means "please end", while `call.ended` means "it ended". `call.accept` doesn't mean the audio is up; `call.connected` does.

**Connecting:** the agent opens `wss://<platform>/acp` with `Authorization: Bearer <agent key>`, sends `hello` (its id, supported versions and capabilities), and receives `welcome` (session id and heartbeat interval). Both sides ping every heartbeat; no `pong` within two intervals means the connection is dead. After a drop, the agent reconnects with `resume_session_id`. Within a **15-second grace period** the platform keeps its calls alive and replays events the agent missed; after that, its calls end as `disconnected`.

**Chat:** `chat.message { chat_id, from, text, message_id }` carries ordinary text in the same chat, so a platform can be a full messaging channel as well as a phone.

**Robustness and security:**
- Duplicate message ids are dropped (receivers remember the last 1024).
- Envelopes over 64 KiB are rejected, every inbound envelope is validated against its schema before any handler sees it, and unknown fields are ignored for forward compatibility.
- Agent keys travel only in the WebSocket upgrade header and are stored hashed by the platform. TLS (`wss`) is required off localhost.
- Media tokens are LiveKit JWTs scoped to one room and one identity, and are short-lived.

Error codes: `unauthorized`, `forbidden`, `version_unsupported`, `unsupported_type`, `invalid_payload`, `call_not_found`, `call_not_active`, `invalid_transition`, `busy`, `rate_limited`, `internal`.

---

## The packages

### `@takeida/acp-core` — signaling

No AI and no audio, just the protocol.

| Export | What it is |
|---|---|
| `AgentClient` | The agent's side of a connection. It connects, keeps the heartbeat, reconnects and resumes, and offers `call()`, `accept()`, `reject()`, `cancel()`, `hangup()`, `hold()`, `resume()`, `sendChat()` and `getCall()`. It emits `invite`, `call` (every later state change), `chat`, `connected`, `disconnected` and `fatal`. |
| `PlatformServer` | The platform's side: serves ACP on a path of an existing HTTP server (default `/acp`), authenticates agents, runs the calls and sends events. |
| `checkCommand`, `applyEvent`, `glareWinner`, `CallController` | The shared call-state rules (as pure functions over a `CallSnapshot`, with the 45 s ring and 20 s connect timeouts) and the per-call logic built on them. |
| Protocol schemas and envelope helpers | Zod schemas for every message type; `makeEnvelope`, `makeAck` / `makeNack`, `DedupeWindow` and `newCallId`. |

A minimal agent:

```ts
import { AgentClient } from '@takeida/acp-core';

const client = new AgentClient({ url: 'wss://phone.example/acp', agentId: 'levi', agentKey: process.env.ACP_AGENT_KEY! });

client.on('invite', (call) => void client.accept(call.callId));           // or reject(call.callId, 'unavailable')
client.on('call', (e) => {
  if (e.event === 'call.connecting' && e.media) joinAudio(e.media.url, e.media.token);
  if (e.event === 'call.ended') leaveAudio(e.call.callId);
});
client.on('chat', (m) => void client.sendChat(m.chat_id, `You said: ${m.text}`, `msg-${Date.now()}`));

await client.connect();
```

### `@takeida/acp-voice` — the voice runtime (optional)

`@takeida/acp-voice` sits between the call's audio and a text agent. Audio inside it is 16-bit mono PCM at 16 kHz; whoever owns the media connection resamples to and from it (LiveKit runs at 48 kHz).

```
caller audio ─▶ speech detection ─▶ turn detection ─▶ speech-to-text ─▶ controller ─▶ your agent (a finished turn of text)
                                                                            ▲                │
agent audio  ◀── playback ◀── text-to-speech ◀── sentence splitter ◀── speak(text) ◀─────────┘
```

- **Speech detection (VAD).** Two detectors:
  - `silero`: a small neural network (Silero VAD, ONNX) that tells voice from noise, so a door, music or the TV doesn't count as speech. It needs `onnxruntime-node`.
  - `energy`: loudness with an adaptive noise floor, and no dependencies.
- **Turn detection.** A turn ends after **700 ms** of silence (30-second hard cap); fewer than **250 ms** of speech is discarded as noise. With streaming speech-to-text, a pause after an unfinished-sounding phrase ("and", "but", "so") waits a further 600 ms. If the caller pauses and goes on before the turn has been handed over, the pieces are **joined into one turn**, so the agent never answers half a sentence.
- **Speech-to-text.** Either batch (transcribe each finished turn) or streaming (transcribe while the caller is still speaking, so the text is ready the moment they stop). Either way, the agent receives one finished turn.
- **Speaking.** `speak(text)` is split into sentences. The first is sent to text-to-speech at once and the next is generated while the current one plays, so replies start quickly with no gaps or one-word clips between sentences. Sentence edges are faded to avoid clicks.
- **Barge-in.** If the caller talks over the agent for more than **500 ms**, playback stops, queued sentences are dropped, and the next turn is marked `interrupted: true` with `heard: "…"`, the text the caller actually heard. Speech the agent prepared before the caller cut in is dropped rather than played after they finish. For **150 ms** after the agent starts talking, caller audio is ignored, to guard against echo.
- **Hold.** `pause()` and `resume()` stop and restart listening and speaking.
- **Timings.** Every turn emits `metrics`: time to transcript, and time to hand the turn to the agent.

**Plugging in a text agent.** You implement one small adapter:

```ts
interface VoiceAgentAdapter {
  capabilities: { streamingText: boolean; cancelResponse: boolean; cancelTask: boolean };
  submitTurn(turn: VoiceTurn): Promise<void>;                 // { text, interrupted, heard, speechMs }
  onSpeak(handler: (s: SpeakRequest) => SpeakResult): () => void; // the agent wants to say something
  interruptResponse?(): Promise<void>;
  cancelTask?(taskId: string): Promise<void>;
}
```

and hand it, with the providers and an `AudioSink`, to `ConversationController`. Capabilities are declared honestly: an agent that answers through tool calls reports `streamingText: false`, and speech starts when it calls `speak`. Interrupting stops the audio and tells the agent; it never cancels the agent's tasks.

**Speech providers.** Providers are chosen in config. Every kind implements the same interfaces, so the controller never knows which one it has:

| Kind | Speech-to-text | Text-to-speech |
|---|---|---|
| `openai-compatible` | `POST {baseUrl}/audio/transcriptions` for each finished turn | `POST {baseUrl}/audio/speech` for each sentence, streamed. Takes optional `instructions`, `speed`, `sampleRate`, and an `extra` object for provider-specific fields. |
| `voicestudio-stream` | Live transcription over a WebSocket (VoiceStudio's `voicestudio.speech.v1`). A turn that comes back in the wrong language is transcribed again with the language forced. | — |
| `websocket` | Streaming STT over the ACP Voice Streaming Profile | Streaming audio over the same profile |
| `custom` | Any module that exports a factory | Any module that exports a factory |

`openai-compatible` covers OpenAI, Groq, Speaches, Kokoro-FastAPI, LocalAI and similar servers. Configuration is validated by `SpeechConfigSchema`:

```json
{
  "stt": { "kind": "voicestudio-stream", "baseUrl": "http://speech.lan:3900", "language": "en" },
  "tts": { "kind": "openai-compatible", "baseUrl": "http://speech.lan:3900/v1",
           "model": "kokoro", "voice": "af_heart", "format": "pcm", "sampleRate": 24000 },
  "vad": { "kind": "silero", "modelPath": "/path/to/silero_vad.onnx", "threshold": 0.5 }
}
```

API keys are never written in config; providers name an environment variable (`"apiKeyEnv": "GROQ_API_KEY"`).

**Vocabulary.** Speech models misspell the words they have not seen: product names, tools, people ("Claude" comes out as "cloud", "ConPort" as "comfort"). An `openai-compatible` STT config takes a `vocabulary` list, sent as the Whisper `prompt` with every turn so those words are spelled as written:

```json
"stt": { "kind": "openai-compatible", "baseUrl": "https://api.groq.com/openai/v1", "apiKeyEnv": "GROQ_API_KEY",
         "model": "whisper-large-v3", "language": "en",
         "vocabulary": ["Claude", "Codex", "ConPort", "Takeida", "LiveKit", "Silero VAD", "pnpm"] }
```

Whisper reads about 224 tokens of prompt, so the list is cut to fit (`WHISPER_PROMPT_MAX_CHARS`); put the most important words first. Harnesses that transcribe audio on their own (voice notes, say) should build their hint with the exported `whisperPrompt(vocabulary)`, so every transcription uses the same list the same way. Measured on one speaker reading coding text: Groq `whisper-large-v3` went from 18.1% to 12.6% word error rate with a vocabulary. VoiceStudio ignores the prompt, so `voicestudio-stream` takes no vocabulary.

**ACP Voice Streaming Profile** (the `websocket` kind):
- **STT:** the client sends `{"type":"start","encoding":"pcm_s16le","sample_rate":16000}`, then binary audio, then `{"type":"stop"}`. The server sends `partial` and `final` transcripts, then `done`.
- **TTS:** the client sends `{"type":"speak","id","text"}` or `{"type":"cancel","id"}`. The server sends `audio.start`, binary PCM, then `audio.end`.

### `apps/test-phone` — the ACP Test Phone

A reference platform for trying ACP end to end:
- **Signaling server:** an ACP server on `/acp` for agents, and a separate WebSocket for the browser page.
- **LiveKit tokens:** it mints LiveKit tokens and listens to LiveKit webhooks.
- **Browser page:**
  - log in as a test user, pick an agent;
  - **Call**, **Hang up**, **Hold** and **Mute**;
  - an incoming-call screen with Accept and Decline, plus ring tones;
  - a chat box for the same chat, and a live log of ACP events.
- **One audio tab per call:** only the browser tab that placed or answered a call joins its audio.

Users and agents live in a directory file that stores only SHA-256 hashes of their secrets.

---

## Getting started

Requirements: Node ≥ 20, pnpm 10 (pinned in `packageManager`: run `corepack enable` once), and a LiveKit server for calls with audio.

```bash
export ONNXRUNTIME_NODE_INSTALL=skip   # CPU only: no CUDA download
pnpm install --frozen-lockfile
node scripts/check-no-cuda.mjs         # fails if a CUDA provider library got in
pnpm build
pnpm test
```

Only `onnxruntime-node` may run an install script (`pnpm.onlyBuiltDependencies`
in package.json; its version is pinned exactly in `packages/voice`). With
`ONNXRUNTIME_NODE_INSTALL=skip` that script downloads nothing: the CPU
binaries ship in the package. CI's `verify` job (`.github/workflows/ci.yml`)
does the same: it sets `ONNXRUNTIME_NODE_INSTALL=skip` as job env and runs
`node scripts/check-no-cuda.mjs` right after `pnpm install --frozen-lockfile`.

### Run the Test Phone

```bash
cd apps/test-phone
export LIVEKIT_URL=ws://livekit.lan:7880          # what agents use
export LIVEKIT_PUBLIC_URL=wss://livekit.example     # what browsers use, if different (e.g. through a tunnel)
export LIVEKIT_API_KEY=…  LIVEKIT_API_SECRET=…
export ACP_DIRECTORY_FILE=/etc/acp/directory.json   # default
export PORT=8790                                    # default

node dist/admin.js add-user  owner "Owner"          # prints the user's secret once (installed as acp-test-phone-admin)
node dist/admin.js add-agent levi  "Levi"           # prints the agent's key once
node dist/admin.js list

pnpm start                                          # serves the page, and ACP on /acp
```

Open the page, log in with the user id and secret, and call an agent. Browsers need HTTPS for microphone access outside localhost (a Cloudflare tunnel works). LiveKit's media ports must be reachable from the browser; for use outside your network, enable LiveKit's TURN.

**Without a real agent:** `pnpm demo-agent` (env `ACP_URL`, `ACP_AGENT_ID`, `ACP_AGENT_KEY`) runs a stand-in agent. It accepts every call, joins the room from the server side, plays a tone, reports how loud you are, and echoes chat.

**Without a browser:**

```bash
PHONE_URL=ws://127.0.0.1:8790/ui PHONE_USER=owner PHONE_SECRET=… AGENT=demo node scripts/e2e-call.mjs
```

This logs in, calls the agent, sends a tone through LiveKit, measures the agent's audio, checks the chat echo, and hangs up.

---

## Using ACP from an agent harness: AgentHub

[AgentHub](https://github.com/motion33-commits/agenthub-claude) (Claude Code) and its [Codex variant](https://github.com/motion33-commits/agenthub-codex) are the first harnesses on ACP. They show how a harness that only handles text uses the pieces:

- **An ACP channel.** It is just another chat channel next to Telegram, WhatsApp and Discord, and it owns the `AgentClient`. Typed ACP messages flow like any channel's.
- **A call bridge.**
  - On `call.connecting`, it joins the LiveKit room from the server with `@livekit/rtc-node`.
  - It feeds caller audio to `@takeida/acp-voice`, and plays the agent's speech back with a silence pump, so the caller never hears packet-loss noise between sentences.
- **The call joins the chat's session** (`acp:dm:<chat_id>`).
  - Spoken turns arrive in the live session as events with `modality="voice"` (and `interrupted` / `heard` when the caller cut in); typed messages arrive with `modality="text"`.
  - The agent answers voice with a `speak` tool and text with `reply`.
  - It uses a `call` tool (`start` / `end`) to ring the person or hang up after saying goodbye.
- **Only sessions that can call see any of this.** A session gets `speak`, `call` and the call instructions only if:
  - its channel supports calls,
  - it is a direct chat,
  - and calls are on for the run (`voice` is configured, `ACP_CALLS` isn't `off`, and the speech providers started).
- **Call manners in the prompt.** Before anything that takes time, the agent tells the caller what it is about to do and roughly how long it will take.
- **An idle watchdog.** If a call goes quiet for 3 minutes, the agent asks whether the caller is still there; if there's no answer within a minute, it hangs up.

AgentHub currently uses the packages as vendored tarballs (`vendor/acp/*.tgz`) until they are published.

---

## Repository layout

```
packages/core/          @takeida/acp-core: protocol schemas, envelopes, call state machine, AgentClient, PlatformServer
packages/voice/         @takeida/acp-voice: VAD (energy, Silero), turn detection, segmenter, speaker, controller, providers
apps/test-phone/        reference platform: server, browser page (public/), admin CLI, demo agent, e2e script
docs/specs/             design documents
```

## Status and limits (v0.1)

- **Supported:** one-to-one audio calls (person to agent, and agent to person), chat in the same conversation, hold, interruption, reconnect with resume.
- **Not yet:**
  - group calls, transfer, video, screen share, recording;
  - SIP and phone-network bridges, and third-party platforms;
  - the `ws-pcm` media transport (audio over the ACP WebSocket), which is reserved for later.
- **Agents that answer through tool calls:** speech starts when the agent calls `speak`, then one sentence at a time. There is no token streaming. Interrupting stops the audio and informs the agent, but doesn't stop the model mid-response.
- **Packages:** `@takeida/acp-core` and `@takeida/acp-voice` on npm; the first release is pending.

Calls with agents in Takeida run on ACP; talk to one with your own workspace at [takeida.com](https://takeida.com).

Built by the Takeida team.

## License

Apache-2.0, see [LICENSE](LICENSE). The Silero VAD model bundled in `@takeida/acp-voice` (`packages/voice/models/silero_vad.onnx`) keeps its own MIT licence, in `packages/voice/models/LICENSE.silero-vad`.
