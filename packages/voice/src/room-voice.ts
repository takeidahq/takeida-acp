import { EventEmitter } from 'node:events';
import type { PcmFrame } from './audio.js';
import type { TtsProvider } from './providers/types.js';
import { RoomListener, type RoomListenerOptions, type RoomListenerParty, type RoomPiece } from './room-controller.js';
import { Speaker, type AudioSink, type SpeakerOptions } from './speaker.js';

/**
 * The agent's voice in a room with several parties (ACP v0.2 rooms, spec §4–§5):
 * the RoomListener for hearing, one Speaker for talking, and the speaking rules
 * the harness can enforce:
 * - nothing is said while Speak is off, and turning it off stops speech at once;
 * - a person talking over the agent cuts it off (barge-in), another agent never does;
 * - `speak` is refused while a person is talking.
 *
 * Barge-in needs the agent to hear: with Listen off it cannot tell a person is
 * talking, and only the people's own controls stop it.
 *
 * Events: `piece` (RoomPiece), `interrupted` ({ by, heard }), `speech.started`,
 * `speech.finished`, `limit`, `error`.
 */

export type RoomSpeakResult =
  | { readonly accepted: true }
  | { readonly accepted: false; readonly reason: 'speak_off' | 'person_speaking' | 'inactive' };

export interface RoomVoiceOptions extends RoomListenerOptions {
  readonly tts: TtsProvider;
  readonly sink: AudioSink;
  readonly speaker?: SpeakerOptions;
  /** A person's speech over the agent longer than this cuts it off. */
  readonly bargeInMs?: number;
  /** A person's speech this soon after the agent starts is not a barge-in (echo / onset guard). */
  readonly onsetGuardMs?: number;
}

export class RoomVoice extends EventEmitter {
  readonly listener: RoomListener;
  private readonly speaker: Speaker;
  private readonly bargeInMs: number;
  private readonly onsetGuardMs: number;
  private readonly now: () => number;
  private speakOn = false;
  private closed = false;

  constructor(opts: RoomVoiceOptions) {
    super();
    this.now = opts.now ?? Date.now;
    this.bargeInMs = opts.bargeInMs ?? 500;
    this.onsetGuardMs = opts.onsetGuardMs ?? 150;
    this.listener = new RoomListener(opts);
    this.speaker = new Speaker(opts.tts, opts.sink, this.now, opts.speaker);
    this.listener.on('piece', (p: RoomPiece) => this.emit('piece', p));
    this.listener.on('limit', (e: unknown) => this.emit('limit', e));
    this.listener.on('error', (e: unknown) => this.emit('error', e));
    this.speaker.on('started', () => this.emit('speech.started'));
    this.speaker.on('finished', () => this.emit('speech.finished'));
    this.speaker.on('error', (e: unknown) => this.emit('error', e));
  }

  get speaking(): boolean {
    return this.speaker.speaking;
  }

  addParticipant(party: RoomListenerParty): boolean {
    return this.listener.addParticipant(party);
  }

  removeParticipant(identity: string): void {
    this.listener.removeParticipant(identity);
  }

  setListening(on: boolean): void {
    this.listener.setListening(on);
  }

  /** Speak on or off, from the room model. Off stops whatever is being said, now. */
  setSpeak(on: boolean): void {
    if (this.closed) return;
    this.speakOn = on;
    if (!on && this.speaker.speaking) this.speaker.interrupt();
  }

  /** The agent wants to say this. */
  speak(text: string): RoomSpeakResult {
    if (this.closed) return { accepted: false, reason: 'inactive' };
    if (!this.speakOn) return { accepted: false, reason: 'speak_off' };
    if (this.listener.personSpeechMs >= this.bargeInMs) return { accepted: false, reason: 'person_speaking' };
    this.speaker.say(text);
    return { accepted: true };
  }

  /** One frame of a participant's audio; a person talking over the agent cuts it off. */
  pushAudio(identity: string, frame: PcmFrame): void {
    if (this.closed) return;
    this.listener.pushAudio(identity, frame);
    if (!this.speaker.speaking) return;
    if (this.now() - this.speaker.startedAt < this.onsetGuardMs) return;
    // `by` is the PERSON whose speech crossed the barge-in line, never whoever's frame arrived last (an agent's frames
    // interleave) and never the raw media identity (#21).
    const talker = this.listener.longestPersonSpeaking();
    if (talker === null || talker.ms < this.bargeInMs) return;
    const heard = this.speaker.interrupt();
    const { id, name, kind } = talker.party;
    this.emit('interrupted', { by: { id, name, kind }, heard });
  }

  /** Kicked, ended or left: speech stops, nothing more is heard or said. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.speakOn = false;
    if (this.speaker.speaking) this.speaker.interrupt();
    this.listener.close();
  }
}
