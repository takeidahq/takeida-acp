import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import {
  AcpError,
  AgentClient,
  PlatformServer,
  type AgentCallEvent,
  type CallUpdate,
  type ChatEvent,
  type MediaProvider,
} from '../src/index.js';

const user = { kind: 'user', id: 'u1', display_name: 'Solomon' } as const;
const AGENT_KEY = 'test-agent-key';

const fakeMedia: MediaProvider = {
  transport: 'livekit',
  async join(call, party) {
    return { url: 'wss://media.test', room: call.callId, token: `token-for-${party.id}`, expires_at: Date.now() + 600_000 };
  },
};

function next<T>(emitter: EventEmitter, event: string, match: (value: T) => boolean = () => true, timeoutMs = 3000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      emitter.off(event, onEvent);
      reject(new Error(`timed out waiting for ${event}`));
    }, timeoutMs);
    const onEvent = (value: T): void => {
      if (!match(value)) return;
      clearTimeout(timer);
      emitter.off(event, onEvent);
      resolve(value);
    };
    emitter.on(event, onEvent);
  });
}

let http: Server;
let platform: PlatformServer;
let url: string;
const clients: AgentClient[] = [];

function agent(overrides: Partial<ConstructorParameters<typeof AgentClient>[0]> = {}): AgentClient {
  const client = new AgentClient({ url, agentId: 'levi', agentKey: AGENT_KEY, reconnectMinMs: 50, ...overrides });
  clients.push(client);
  return client;
}

beforeEach(async () => {
  http = createServer();
  platform = new PlatformServer({
    media: fakeMedia,
    graceMs: 300,
    authenticate: (key) => (key === AGENT_KEY ? { agentId: 'levi' } : null),
  });
  platform.attach(http);
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  url = `ws://127.0.0.1:${(http.address() as AddressInfo).port}/acp`;
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  platform.close();
  await new Promise<void>((resolve) => http.close(() => resolve()));
});

describe('signaling between AgentClient and PlatformServer', () => {
  it('refuses an agent with a wrong key', async () => {
    const client = agent({ agentKey: 'wrong' });

    await expect(client.connect()).rejects.toMatchObject({ code: 'unauthorized' });
    expect(client.stopped).toBe(true);
  });

  it('runs a user-to-agent call from invite to hangup', async () => {
    const client = agent();
    await client.connect();

    const invited = next<{ callId: string; chatId: string | undefined }>(client, 'invite');
    const call = platform.callAgent(user, 'levi', 'phone-1');
    const invite = await invited;
    expect(invite).toMatchObject({ callId: call.callId, chatId: 'phone-1' });

    const agentConnecting = next<AgentCallEvent>(client, 'call', (e) => e.event === 'call.connecting');
    const userConnecting = next<CallUpdate>(platform, 'call', (u) => u.event === 'call.connecting');
    await client.accept(call.callId);
    expect((await agentConnecting).media).toMatchObject({ token: 'token-for-levi', room: call.callId });
    expect((await userConnecting).userMedia).toMatchObject({ token: 'token-for-u1' });

    const connected = next<AgentCallEvent>(client, 'call', (e) => e.event === 'call.connected');
    platform.markMediaReady(call.callId, 'u1');
    platform.markMediaReady(call.callId, 'levi');
    expect((await connected).call.state).toBe('connected');

    const ended = next<CallUpdate>(platform, 'call', (u) => u.event === 'call.ended');
    await client.hangup(call.callId);
    expect((await ended).call).toMatchObject({ state: 'ended', endReason: 'completed' });
  });

  it('lets the agent ring the user and the user hang up', async () => {
    const client = agent();
    await client.connect();

    const ringing = next<CallUpdate>(platform, 'call', (u) => u.event === 'call.ringing');
    const callId = await client.call(user, 'phone-1');
    expect((await ringing).call).toMatchObject({ callId, caller: { id: 'levi' }, callee: { id: 'u1' } });

    const connecting = next<AgentCallEvent>(client, 'call', (e) => e.event === 'call.connecting');
    await platform.userCommand(callId, 'call.accept', user, { transport: 'livekit' });
    await connecting;

    const ended = next<AgentCallEvent>(client, 'call', (e) => e.event === 'call.ended');
    await platform.userCommand(callId, 'call.hangup', user, {});
    expect((await ended).call.endReason).toBe('completed');
  });

  it('rejects commands from the wrong side with the protocol error code', async () => {
    const client = agent();
    await client.connect();
    const callId = await client.call(user, 'phone-1');

    await expect(client.accept(callId)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(client.hangup(callId)).rejects.toMatchObject({ code: 'invalid_transition' });
  });

  it('reports busy for a second call in the same chat', async () => {
    const client = agent();
    await client.connect();
    platform.callAgent(user, 'levi', 'phone-1');

    expect(() => platform.callAgent(user, 'levi', 'phone-1')).toThrow(AcpError);
  });

  it('ends a call to an offline agent as unavailable', () => {
    const call = platform.callAgent(user, 'levi', 'phone-1');

    expect(call).toMatchObject({ state: 'ended', endReason: 'unavailable' });
  });

  it('carries chat both ways', async () => {
    const client = agent();
    await client.connect();

    const toPlatform = next<ChatEvent>(platform, 'chat');
    await client.sendChat('phone-1', 'hello from the agent', 'm1');
    expect((await toPlatform).message).toMatchObject({ chat_id: 'phone-1', text: 'hello from the agent' });

    const toAgent = next<{ text: string }>(client, 'chat');
    platform.sendChat('levi', { chat_id: 'phone-1', from: user, text: 'hi agent', message_id: 'm2' });
    expect((await toAgent).text).toBe('hi agent');
  });

  it('keeps the call through a reconnect inside the grace period', async () => {
    const client = agent();
    await client.connect();
    const invited = next(client, 'invite');
    const call = platform.callAgent(user, 'levi', 'phone-1');
    await invited;
    await client.accept(call.callId);

    const resumed = next<{ resumed: boolean }>(client, 'connected');
    (client as unknown as { ws: { terminate(): void } }).ws.terminate();
    expect((await resumed).resumed).toBe(true);

    expect(platform.calls.get(call.callId)?.state).toBe('connecting');
    await client.hangup(call.callId);
    expect(platform.calls.get(call.callId)?.state).toBe('ended');
  });

  it('ends the call as disconnected when the agent does not come back', async () => {
    const client = agent();
    await client.connect();
    const invited = next(client, 'invite');
    const call = platform.callAgent(user, 'levi', 'phone-1');
    await invited;

    const ended = next<CallUpdate>(platform, 'call', (u) => u.event === 'call.ended');
    client.close();
    expect((await ended).call.endReason).toBe('disconnected');
  });

  it('replays an event the agent missed while detached', async () => {
    const client = agent({ reconnectMinMs: 150 });
    await client.connect();
    const invited = next(client, 'invite');
    const call = platform.callAgent(user, 'levi', 'phone-1');
    await invited;

    (client as unknown as { ws: { terminate(): void } }).ws.terminate();
    await next(platform, 'agent', (e: { status: string }) => e.status === 'detached');
    const replayed = next<AgentCallEvent>(client, 'call', (e) => e.event === 'call.ended');
    await platform.userCommand(call.callId, 'call.cancel', user, {});
    expect((await replayed).call.endReason).toBe('cancelled');
  });
});

describe('AgentClient against an unreachable or repeating platform', () => {
  it('rejects connect() after its timeout when nothing answers, instead of waiting forever', async () => {
    // A port with nothing listening: every attempt is refused and retried.
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const client = new AgentClient({ url: `ws://127.0.0.1:${port}/acp`, agentId: 'levi', agentKey: AGENT_KEY, reconnectMinMs: 20, connectTimeoutMs: 200 });
    clients.push(client);
    const started = Date.now();

    await expect(client.connect()).rejects.toThrow(/did not answer within 200 ms/);
    expect(Date.now() - started).toBeLessThan(2000);
    // Not given up: it keeps trying in the background.
    expect(client.stopped).toBe(false);
    client.close();
    expect(client.stopped).toBe(true);
  });

  it('handles a message once when the platform resends it after a reconnect', async () => {
    const raw = createServer();
    const wss = new WebSocketServer({ server: raw });
    let connections = 0;
    wss.on('connection', (ws) => {
      connections += 1;
      const first = connections === 1;
      ws.on('message', (data) => {
        const env = JSON.parse(data.toString()) as { type: string; id: string };
        if (env.type !== 'hello') return;
        ws.send(JSON.stringify({ acp: '0.1', id: `w${connections}`, type: 'welcome', ts: Date.now(), reply_to: env.id, payload: { session_id: 's1', version: '0.1', heartbeat_ms: 10_000 } }));
        // The same chat message on both connections, as a replay of an unacknowledged message would be.
        ws.send(JSON.stringify({ acp: '0.1', id: 'm-once', type: 'chat.message', ts: Date.now(), payload: { chat_id: 'u1', from: user, text: 'hello', message_id: 'pm1' } }));
        if (first) setTimeout(() => ws.terminate(), 30);
      });
    });
    await new Promise<void>((resolve) => raw.listen(0, '127.0.0.1', resolve));
    const client = new AgentClient({ url: `ws://127.0.0.1:${(raw.address() as AddressInfo).port}/acp`, agentId: 'levi', agentKey: AGENT_KEY, reconnectMinMs: 20 });
    clients.push(client);
    const chats: unknown[] = [];
    client.on('chat', (m) => chats.push(m));

    await client.connect();
    await next(client, 'connected');
    await new Promise((r) => setTimeout(r, 80));

    expect(connections).toBe(2);
    expect(chats).toHaveLength(1);
    client.close();
    wss.close();
    await new Promise<void>((resolve) => raw.close(() => resolve()));
  });
});
