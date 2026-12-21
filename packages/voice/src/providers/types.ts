import type { PcmFrame } from '../audio.js';

export interface SttResult {
  readonly text: string;
  readonly language?: string;
  /** Set when the text came from the provider's fallback path (e.g. HTTP instead of the live stream), with why. */
  readonly fallback?: string;
}

/** Transcribes one finished utterance (HTTP-style providers). */
export interface BatchStt {
  readonly kind: 'batch';
  transcribe(audio: PcmFrame, signal?: AbortSignal): Promise<SttResult>;
}

/** One live transcription stream, opened when speech starts. */
export interface StreamingSttSession {
  push(frame: PcmFrame): void;
  /** Ends the audio and resolves with the final transcript of everything pushed. */
  finish(): Promise<SttResult>;
  cancel(): void;
  onPartial(listener: (text: string) => void): void;
}

/** Transcribes while the person speaks (socket-style providers). */
export interface StreamingStt {
  readonly kind: 'streaming';
  open(signal?: AbortSignal): Promise<StreamingSttSession>;
}

export type SttProvider = BatchStt | StreamingStt;

/** Turns text into audio, streamed as it is generated. Aborting the signal must stop generation. */
export interface TtsProvider {
  synthesize(text: string, signal: AbortSignal): AsyncIterable<PcmFrame>;
}

/** Error from a speech provider, carrying whether retrying could help. */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}
