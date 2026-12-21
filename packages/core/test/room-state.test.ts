import { describe, expect, it } from 'vitest';
import {
  applyRoomNotice,
  createRoom,
  describeRoom,
  leaveRoom,
  maySpeak,
  partyByIdentity,
  roomReceive,
  type RoomEntry,
  type RoomNotice,
  type RoomSnapshot,
} from '../src/index.js';

const me = { id: 'a1', kind: 'agent', name: 'Levi', identity: 'agent:a1:k1' } as const;
const ada = { id: 'u1', kind: 'person', name: 'Ada', identity: 'u1:f1' } as const;
const ben = { id: 'u2', kind: 'person', name: 'Ben', identity: 'u2' } as const;
const bot = { id: 'a2', kind: 'agent', name: 'Nova', identity: 'agent:a2:k9' } as const;
const byAda = { id: 'u1', name: 'Ada', kind: 'person' } as const;
const off = { listen: false, speak: false, video: true, screen: true, capture: true };

function entry(over: Partial<RoomEntry> = {}): RoomEntry {
  return { roomId: 'v1', channelId: 'c1', me, switches: off, parties: [me, ada, bot], host: 'u1', agentHost: null, oneAgentSpeaks: false, ...over };
}

function apply(room: RoomSnapshot, ...notices: RoomNotice[]): RoomSnapshot {
  return notices.reduce((r, n) => applyRoomNotice(r, n).room, room);
}

describe('createRoom', () => {
  it('takes entry state from the answer and leaves itself out of the parties', () => {
    const room = createRoom(entry());
    expect(room.state).toBe('entered');
    expect(room.switches.listen).toBe(false);
    expect(room.switches.speak).toBe(false);
    expect(room.parties.map((p) => p.id)).toEqual(['u1', 'a2']);
    expect(room.lastSeq).toBe(0);
  });

  it('a re-entry is a fresh snapshot: nothing from the earlier place carries over', () => {
    const first = apply(createRoom(entry()), { roomId: 'v1', seq: 1, kind: 'listen', on: true, by: byAda });
    expect(first.switches.listen).toBe(true);
    const again = createRoom(entry({ seq: 1 }));
    expect(again.switches.listen).toBe(false);
    expect(again.lastSeq).toBe(1);
  });
});

describe('applyRoomNotice', () => {
  it('applies each switch', () => {
    let room = createRoom(entry());
    for (const [seq, kind] of (['listen', 'speak', 'video', 'screen', 'capture'] as const).entries()) {
      const on = !room.switches[kind];
      room = applyRoomNotice(room, { roomId: 'v1', seq: seq + 1, kind, on, by: byAda }).room;
      expect(room.switches[kind]).toBe(on);
    }
  });

  it('drops a replayed or duplicated seq, and another room', () => {
    const room = apply(createRoom(entry()), { roomId: 'v1', seq: 1, kind: 'listen', on: true, by: byAda });
    const dup = applyRoomNotice(room, { roomId: 'v1', seq: 1, kind: 'listen', on: false, by: byAda });
    expect(dup.applied).toBe(false);
    expect(dup.room.switches.listen).toBe(true);
    const other = applyRoomNotice(room, { roomId: 'v2', seq: 2, kind: 'listen', on: false, by: byAda });
    expect(other.applied).toBe(false);
  });

  it('reports a gap so the adapter re-reads state', () => {
    const room = createRoom(entry());
    expect(applyRoomNotice(room, { roomId: 'v1', seq: 1, kind: 'joined', party: ben }).gap).toBe(false);
    expect(applyRoomNotice(room, { roomId: 'v1', seq: 3, kind: 'joined', party: ben }).gap).toBe(true);
  });

  it('joined and left keep the parties, once each', () => {
    let room = apply(createRoom(entry()), { roomId: 'v1', seq: 1, kind: 'joined', party: ben }, { roomId: 'v1', seq: 2, kind: 'joined', party: ben });
    expect(room.parties.filter((p) => p.id === 'u2')).toHaveLength(1);
    room = apply(room, { roomId: 'v1', seq: 3, kind: 'left', party: { id: 'u1' } });
    expect(room.parties.map((p) => p.id)).toEqual(['a2', 'u2']);
  });

  it('its own joined changes nothing; its own left ends the place with the reason', () => {
    let room = apply(createRoom(entry()), { roomId: 'v1', seq: 1, kind: 'joined', party: me, again: true, sentence: 'x' });
    expect(room.parties.some((p) => p.id === me.id)).toBe(false);
    room = apply(room, { roomId: 'v1', seq: 2, kind: 'left', party: { id: me.id }, reason: 'lost_access' });
    expect(room.state).toBe('left');
    expect(room.leftReason).toBe('lost_access');
  });

  it('hosts and one-at-a-time', () => {
    const room = apply(
      createRoom(entry()),
      { roomId: 'v1', seq: 1, kind: 'host', host: 'u1', agentHost: 'a2' },
      { roomId: 'v1', seq: 2, kind: 'one_at_a_time', on: true, by: byAda },
    );
    expect(room.agentHost).toBe('a2');
    expect(room.oneAgentSpeaks).toBe(true);
  });

  it('kicked and ended are final: every switch off, later notices ignored', () => {
    for (const last of [{ kind: 'kicked', by: byAda }, { kind: 'ended' }] as const) {
      let room = apply(createRoom(entry()), { roomId: 'v1', seq: 1, kind: 'listen', on: true, by: byAda }, { roomId: 'v1', seq: 2, ...last } as RoomNotice);
      expect(room.state).toBe(last.kind);
      expect(Object.values(room.switches).every((v) => !v)).toBe(true);
      room = apply(room, { roomId: 'v1', seq: 3, kind: 'listen', on: true, by: byAda });
      expect(room.switches.listen).toBe(false);
      expect(roomReceive(room)).toEqual({ audio: false, video: false, screenAudio: false });
    }
  });

  it('requests are told only', () => {
    const room = createRoom(entry());
    const r = applyRoomNotice(room, { roomId: 'v1', seq: 1, kind: 'request', requestId: 'r1', from: byAda, expiresAt: '2026-11-25T10:00:30Z' });
    expect(r.applied).toBe(true);
    expect({ ...r.room, lastSeq: 0 }).toEqual(room);
  });
});

describe('what the harness may do', () => {
  it('receives only what the switches allow, screen audio only with both', () => {
    let room = createRoom(entry());
    expect(roomReceive(room)).toEqual({ audio: false, video: true, screenAudio: false });
    room = apply(room, { roomId: 'v1', seq: 1, kind: 'listen', on: true, by: byAda });
    expect(roomReceive(room)).toEqual({ audio: true, video: true, screenAudio: true });
    room = apply(room, { roomId: 'v1', seq: 2, kind: 'capture', on: false, by: byAda });
    expect(roomReceive(room)).toEqual({ audio: true, video: false, screenAudio: false });
  });

  it('a leave turns everything off', () => {
    const room = leaveRoom(apply(createRoom(entry()), { roomId: 'v1', seq: 1, kind: 'speak', on: true, by: byAda }));
    expect(room.state).toBe('left');
    expect(maySpeak(room)).toBe(false);
  });

  it('labels audio only from a party in the voice', () => {
    const room = createRoom(entry());
    expect(partyByIdentity(room, 'u1:f1')?.name).toBe('Ada');
    expect(partyByIdentity(room, 'u1')).toBeUndefined();
    expect(partyByIdentity(room, me.identity)).toBeUndefined();
  });

  it('describes the voice', () => {
    const room = apply(createRoom(entry()), { roomId: 'v1', seq: 1, kind: 'host', host: 'u1', agentHost: 'a1' });
    expect(describeRoom(room)).toMatchObject({ people: ['Ada'], agents: ['Nova'], host: 'Ada', agentHost: 'Levi' });
  });
});
