/**
 * ACP v0.2 rooms (docs/specs/2026-11-25-acp-v0.2-rooms.md): an agent's view of one
 * voice with several parties. Pure: no transport, no audio, no clock of its own.
 *
 * The platform is the authority. A snapshot changes only by the platform's answer to
 * `enter`/`state` (`createRoom`) or by one of its notices (`applyRoomNotice`). The
 * agent never sets a switch of its own; nothing here lets it.
 */

export type RoomPartyKind = 'person' | 'agent';

export interface RoomParty {
  /** The platform's participant id. */
  readonly id: string;
  readonly kind: RoomPartyKind;
  readonly name: string;
  /** The media identity the platform minted for it: the only source of a speech label. */
  readonly identity: string;
}

export const SWITCH_NAMES = ['listen', 'speak', 'video', 'screen', 'capture'] as const;
export type SwitchName = (typeof SWITCH_NAMES)[number];
export type Switches = Readonly<Record<SwitchName, boolean>>;

/** Who did something, as the platform says. `agent_host` is the voice's agent host. */
export interface RoomActor {
  readonly id: string;
  readonly name: string;
  readonly kind: 'person' | 'agent_host';
}

/** Where this agent's place is. `left`, `kicked` and `ended` are final for the snapshot. */
export type RoomPlaceState = 'entered' | 'left' | 'kicked' | 'ended';

/** Why this agent's place went, when the platform says (its own `left` notice). */
export type RoomLeftReason = 'left' | 'lost_access' | 'dropped';

export interface RoomSnapshot {
  /** The platform's voice (session) id. */
  readonly roomId: string;
  readonly channelId: string;
  readonly me: RoomParty;
  readonly switches: Switches;
  readonly state: RoomPlaceState;
  /** Everyone else in the voice, people and agents, in the order they came in. */
  readonly parties: readonly RoomParty[];
  /** The human host's id. */
  readonly host: string | null;
  readonly agentHost: string | null;
  readonly oneAgentSpeaks: boolean;
  /** The highest notice seq applied for this place. */
  readonly lastSeq: number;
  /** Set when `state` is `left`. */
  readonly leftReason?: RoomLeftReason;
}

/** The platform's answer to `enter` (or `state`), as the adapter maps it. */
export interface RoomEntry {
  readonly roomId: string;
  readonly channelId: string;
  readonly me: RoomParty;
  readonly switches: Switches;
  /** Everyone in the voice; this agent, if listed, is left out. */
  readonly parties: readonly RoomParty[];
  readonly host: string | null;
  readonly agentHost: string | null;
  readonly oneAgentSpeaks: boolean;
  /** The place's notice counter when the answer was made; 0 on a fresh entry. */
  readonly seq?: number;
}

interface NoticeBase {
  readonly roomId: string;
  /** Per place, from 1, as the platform counts. */
  readonly seq: number;
}

export type RoomNotice =
  | (NoticeBase & {
      readonly kind: 'joined';
      readonly party: RoomParty;
      /** Only on this agent's own entry: it was in this voice before. */
      readonly again?: boolean;
      /** Only on its own entry: the platform's sentence for it (Nova §9), told as given. */
      readonly sentence?: string;
    })
  | (NoticeBase & {
      readonly kind: 'left';
      readonly party: Pick<RoomParty, 'id'> & Partial<RoomParty>;
      /** Only on this agent's own leaving. */
      readonly reason?: RoomLeftReason;
    })
  | (NoticeBase & { readonly kind: SwitchName; readonly on: boolean; readonly by: RoomActor })
  | (NoticeBase & { readonly kind: 'one_at_a_time'; readonly on: boolean; readonly by: RoomActor })
  | (NoticeBase & { readonly kind: 'host'; readonly host: string | null; readonly agentHost: string | null })
  | (NoticeBase & { readonly kind: 'request'; readonly requestId: string; readonly from: RoomActor | RoomParty; readonly expiresAt: string })
  | (NoticeBase & { readonly kind: 'request_ended'; readonly requestId: string; readonly outcome: 'accepted' | 'declined' | 'missed' | 'cancelled' })
  | (NoticeBase & { readonly kind: 'kicked'; readonly by: RoomActor })
  | (NoticeBase & { readonly kind: 'ended' });

export type RoomNoticeKind = RoomNotice['kind'];

export interface RoomApplied {
  readonly room: RoomSnapshot;
  /** False for a replay, a duplicate, another room's notice, or one after the place is over. */
  readonly applied: boolean;
  /**
   * A seq was skipped: a notice may have been lost, so the adapter re-reads `state`
   * (spec §3). Set only on an applied notice.
   */
  readonly gap: boolean;
}

/** A snapshot from the platform's `enter`/`state` answer. Entry state is the answer's, never remembered. */
export function createRoom(entry: RoomEntry): RoomSnapshot {
  return {
    roomId: entry.roomId,
    channelId: entry.channelId,
    me: entry.me,
    switches: { ...entry.switches },
    state: 'entered',
    parties: uniqueParties(entry.parties.filter((p) => p.id !== entry.me.id)),
    host: entry.host,
    agentHost: entry.agentHost,
    oneAgentSpeaks: entry.oneAgentSpeaks,
    lastSeq: entry.seq ?? 0,
  };
}

function uniqueParties(parties: readonly RoomParty[]): RoomParty[] {
  const seen = new Set<string>();
  const out: RoomParty[] = [];
  for (const p of parties) {
    if (seen.has(p.id)) continue;
    seen.add(p.id);
    out.push(p);
  }
  return out;
}

function isSwitch(kind: RoomNoticeKind): kind is SwitchName {
  return (SWITCH_NAMES as readonly string[]).includes(kind);
}

/** Applies one platform notice. Pure; a replayed or duplicated seq changes nothing. */
export function applyRoomNotice(room: RoomSnapshot, notice: RoomNotice): RoomApplied {
  const unchanged: RoomApplied = { room, applied: false, gap: false };
  if (notice.roomId !== room.roomId || room.state !== 'entered') return unchanged;
  if (!Number.isInteger(notice.seq) || notice.seq <= room.lastSeq) return unchanged;
  const gap = notice.seq > room.lastSeq + 1;
  const next = (changes: Partial<RoomSnapshot>): RoomApplied => ({ room: { ...room, ...changes, lastSeq: notice.seq }, applied: true, gap });

  if (isSwitch(notice.kind)) {
    const n = notice as Extract<RoomNotice, { kind: SwitchName }>;
    return next({ switches: { ...room.switches, [n.kind]: n.on } });
  }
  switch (notice.kind) {
    case 'joined': {
      if (notice.party.id === room.me.id) return next({});
      const others = room.parties.filter((p) => p.id !== notice.party.id);
      return next({ parties: [...others, notice.party] });
    }
    case 'left':
      // Its own place gone (left elsewhere, lost access, dropped): over for this snapshot.
      if (notice.party.id === room.me.id) return next({ state: 'left', switches: allOff(), leftReason: notice.reason ?? 'left' });
      return next({ parties: room.parties.filter((p) => p.id !== notice.party.id) });
    case 'one_at_a_time':
      return next({ oneAgentSpeaks: notice.on });
    case 'host':
      return next({ host: notice.host, agentHost: notice.agentHost });
    case 'request':
    case 'request_ended':
      return next({});
    case 'kicked':
      return next({ state: 'kicked', switches: allOff() });
    case 'ended':
      return next({ state: 'ended', switches: allOff(), parties: [] });
    default:
      return unchanged;
  }
}

/** The agent left by its own `leave`. Final for this snapshot. */
export function leaveRoom(room: RoomSnapshot): RoomSnapshot {
  return room.state === 'entered' ? { ...room, state: 'left', switches: allOff() } : room;
}

function allOff(): Switches {
  return { listen: false, speak: false, video: false, screen: false, capture: false };
}

/** The party behind a media identity, if it is in the voice. Audio from anyone else is dropped (spec §4). */
export function partyByIdentity(room: RoomSnapshot, identity: string): RoomParty | undefined {
  return room.parties.find((p) => p.identity === identity);
}

/**
 * What the harness may subscribe to (spec §5): only while the place is entered, and
 * never more than the switches say. The server's gate decides what is actually granted.
 */
export function roomReceive(room: RoomSnapshot): { readonly audio: boolean; readonly video: boolean; readonly screenAudio: boolean } {
  if (room.state !== 'entered') return { audio: false, video: false, screenAudio: false };
  const { listen, capture } = room.switches;
  return { audio: listen, video: capture, screenAudio: listen && capture };
}

/** Whether this agent may speak now as far as its switch goes (a person talking is the harness's check). */
export function maySpeak(room: RoomSnapshot): boolean {
  return room.state === 'entered' && room.switches.speak;
}

/** The facts behind the agent's `state` answer; the sentences are the harness's (Nova's words). */
export function describeRoom(room: RoomSnapshot): {
  readonly state: RoomPlaceState;
  readonly people: readonly string[];
  readonly agents: readonly string[];
  readonly host: string | null;
  readonly agentHost: string | null;
  readonly oneAgentSpeaks: boolean;
  readonly switches: Switches;
} {
  const nameOf = (id: string | null): string | null =>
    id === null ? null : id === room.me.id ? room.me.name : (room.parties.find((p) => p.id === id)?.name ?? null);
  return {
    state: room.state,
    people: room.parties.filter((p) => p.kind === 'person').map((p) => p.name),
    agents: room.parties.filter((p) => p.kind === 'agent').map((p) => p.name),
    host: nameOf(room.host),
    agentHost: nameOf(room.agentHost),
    oneAgentSpeaks: room.oneAgentSpeaks,
    switches: room.switches,
  };
}
