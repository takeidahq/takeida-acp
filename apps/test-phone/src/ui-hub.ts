import { randomUUID } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { AcpError, type AcpLogger, type CallUpdate, type ChatEvent, type Party, type PlatformServer } from '@takeida/acp-core';
import { matchesHash, type Directory, type PhoneUser } from './config.js';

const COMMANDS = ['call.accept', 'call.reject', 'call.cancel', 'call.hangup', 'call.hold', 'call.resume'] as const;
type UiCommand = (typeof COMMANDS)[number];
const MAX_TEXT = 4000;

/** Messages the page sends. Everything is validated before use. */
type FromPage =
  | { t: 'login'; user: string; secret: string }
  | { t: 'call'; agentId: string }
  | { t: 'cmd'; callId: string; type: UiCommand }
  | { t: 'chat'; agentId: string; text: string };

/**
 * The browser side of the test phone: logs people in against the directory and
 * relays their calls and chat to the ACP platform server, and platform events
 * back to the right person's open pages.
 */
export class UiHub {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  private readonly pages = new Map<string, Set<WebSocket>>();
  /**
   * The one page that placed or answered each call. Only it gets the media
   * token, so a second open tab can neither join the room under the same
   * identity nor hang the call up by failing to get a microphone.
   */
  private readonly owners = new Map<string, WebSocket>();

  constructor(
    private readonly platform: PlatformServer,
    private readonly directory: () => Directory,
    private readonly log: AcpLogger,
  ) {
    platform.on('call', (u: CallUpdate) => this.onCall(u));
    platform.on('chat', (c: ChatEvent) => this.onChat(c));
    platform.on('agent', () => this.broadcastAgents());
  }

  attach(server: Server, path = '/ui'): void {
    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (new URL(req.url ?? '/', 'http://x').pathname !== path) return;
      this.wss.handleUpgrade(req, socket, head, (ws) => this.onPage(ws));
    });
  }

  private onPage(ws: WebSocket): void {
    let me: PhoneUser | null = null;
    ws.on('message', (data) => {
      let msg: FromPage;
      try {
        msg = parse(data.toString());
      } catch (err) {
        return send(ws, { t: 'error', message: (err as Error).message });
      }
      if (msg.t === 'login') {
        me = this.login(ws, msg);
        return;
      }
      if (me === null) return send(ws, { t: 'error', message: 'log in first' });
      void this.handle(ws, me, msg);
    });
    ws.on('close', () => {
      if (me === null) return;
      this.pages.get(me.id)?.delete(ws);
      const party: Party = { kind: 'user', id: me.id, display_name: me.display_name };
      // Closing the tab that holds a call is hanging up.
      for (const [callId, owner] of this.owners) {
        if (owner !== ws) continue;
        this.owners.delete(callId);
        const state = this.platform.calls.get(callId)?.state;
        const type = state === 'ringing' ? 'call.cancel' : 'call.hangup';
        this.platform.userCommand(callId, type, party, {}).catch(() => undefined);
      }
    });
  }

  private login(ws: WebSocket, msg: { user: string; secret: string }): PhoneUser | null {
    const user = this.directory().users.find((u) => u.id === msg.user);
    if (user === undefined || !matchesHash(msg.secret, user.secret_sha256)) {
      send(ws, { t: 'error', message: 'wrong user name or secret' });
      return null;
    }
    this.pages.set(user.id, new Set([...(this.pages.get(user.id) ?? []), ws]));
    send(ws, { t: 'ready', me: { id: user.id, name: user.display_name }, agents: this.agentList() });
    for (const call of this.platform.calls.activeFor(user.id)) send(ws, { t: 'call', event: 'resync', call });
    this.log.info({ user: user.id }, 'page logged in');
    return user;
  }

  private async handle(ws: WebSocket, me: PhoneUser, msg: Exclude<FromPage, { t: 'login' }>): Promise<void> {
    const party: Party = { kind: 'user', id: me.id, display_name: me.display_name };
    try {
      switch (msg.t) {
        case 'call': {
          this.requireAgent(msg.agentId);
          // One chat per (user, agent): the chat id is the user's id, so AgentHub keys it acp:dm:<user>.
          const call = this.platform.callAgent(party, msg.agentId, me.id);
          if (call.state !== 'ended') this.owners.set(call.callId, ws);
          send(ws, { t: 'call', event: 'owned', call, owner: true });
          return;
        }
        case 'cmd': {
          const payload = msg.type === 'call.accept' ? { transport: 'livekit' as const } : msg.type === 'call.reject' ? { reason: 'declined' as const } : {};
          if (msg.type === 'call.accept') this.owners.set(msg.callId, ws);
          await this.platform.userCommand(msg.callId, msg.type, party, payload as never);
          return;
        }
        case 'chat': {
          this.requireAgent(msg.agentId);
          const message = { chat_id: me.id, from: party, text: msg.text, message_id: randomUUID() };
          this.platform.sendChat(msg.agentId, message);
          this.toUser(me.id, { t: 'chat', agentId: msg.agentId, from: party, text: msg.text, at: Date.now() });
          return;
        }
      }
    } catch (err) {
      const message = err instanceof AcpError ? `${err.code}: ${err.message}` : 'something went wrong';
      if (!(err instanceof AcpError)) this.log.error({ err }, 'page request failed');
      send(ws, { t: 'error', message });
    }
  }

  private onCall(update: CallUpdate): void {
    const user = update.call.caller.kind === 'user' ? update.call.caller : update.call.callee;
    const owner = this.owners.get(update.call.callId);
    if (update.call.state === 'ended') this.owners.delete(update.call.callId);
    for (const ws of this.pages.get(user.id) ?? []) {
      const mine = ws === owner;
      send(ws, {
        t: 'call',
        event: update.event,
        call: update.call,
        owner: mine,
        ...(mine && update.userMedia !== undefined ? { media: update.userMedia } : {}),
      });
    }
  }

  private onChat(chat: ChatEvent): void {
    this.toUser(chat.message.chat_id, { t: 'chat', agentId: chat.agentId, from: chat.message.from, text: chat.message.text, at: Date.now() });
  }

  private broadcastAgents(): void {
    const agents = this.agentList();
    for (const set of this.pages.values()) for (const ws of set) send(ws, { t: 'agents', agents });
  }

  private agentList(): { id: string; name: string; online: boolean }[] {
    return this.directory().agents.map((a) => ({ id: a.id, name: a.display_name, online: this.platform.isAgentOnline(a.id) }));
  }

  private requireAgent(agentId: string): void {
    if (!this.directory().agents.some((a) => a.id === agentId)) throw new AcpError('call_not_found', `no agent ${agentId}`);
  }

  private toUser(userId: string, msg: object): void {
    for (const ws of this.pages.get(userId) ?? []) send(ws, msg);
  }
}

function send(ws: WebSocket, msg: object): void {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

function str(v: unknown, name: string, max = 200): string {
  if (typeof v !== 'string' || v.length === 0 || v.length > max) throw new Error(`${name} must be a non-empty string`);
  return v;
}

function parse(raw: string): FromPage {
  const m = JSON.parse(raw) as Record<string, unknown>;
  switch (m.t) {
    case 'login':
      return { t: 'login', user: str(m.user, 'user'), secret: str(m.secret, 'secret') };
    case 'call':
      return { t: 'call', agentId: str(m.agentId, 'agentId') };
    case 'cmd': {
      const type = str(m.type, 'type');
      if (!(COMMANDS as readonly string[]).includes(type)) throw new Error(`unknown command ${type}`);
      return { t: 'cmd', callId: str(m.callId, 'callId'), type: type as UiCommand };
    }
    case 'chat':
      return { t: 'chat', agentId: str(m.agentId, 'agentId'), text: str(m.text, 'text', MAX_TEXT) };
    default:
      throw new Error('unknown message');
  }
}
