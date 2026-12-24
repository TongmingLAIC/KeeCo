import type { CaptureInterruptionReason } from '@keeco/contracts';
import type { CreateSpeechStream } from './speech';

/** Owned input shared by the meeting recorder and streaming recognizer. */
export interface SpeechAudioSource {
  stream: MediaStream;
  tracks: MediaStreamTrack[];
  context?: AudioContext;
  readonly revoked?: AbortSignal;
  /** Who was heard since the last call. Only a source with separate inputs can tell. */
  takeSpeaker?(): 'me' | 'others' | undefined;
  dispose(): void;
}

/** Positions and times describe capture transport, never data entity identities. */
export interface AudioCheckpoint {
  sequence: number;
  startMs: number;
  endMs: number;
  complete: boolean;
  blob: Blob;
}

export interface StreamingSpeechCaptureHandlers {
  onFinal(text: string): void;
  onPartial(text: string): void;
  onError(message: string): void;
  onEnded?(): void;
  onRecordingLimit?(): void;
  onSpeechStatus?(message: string): void;
}

export interface StreamingSpeechCaptureOptions {
  createSpeechClient: CreateSpeechStream;
  preparedAudio?: SpeechAudioSource;
  /** Meetings keep recording while a transient speech transport reconnects. */
  reconnectSpeech?: boolean;
  asrModelId?: string | undefined;
  /** Withhold sustained silence from the recognizer; the local recording is unaffected. */
  gateSilence?: boolean;
  /** Keep a local WebM/Opus copy while sending PCM frames to ASR. */
  recordAudio?: boolean;
  /** Meeting mode must not silently degrade to transcript-only capture. */
  requireAudio?: boolean;
  /** Discard the optional local copy once it exceeds this bound. */
  maxRecordingBytes?: number;
  /** Durable meeting recording replaces the bounded in-memory optional copy. */
  audioCheckpoint?: (value: AudioCheckpoint) => Promise<void>;
}

export interface StreamingSpeechCaptureResult {
  audioBlob: Blob | null;
  audioLimitExceeded: boolean;
  interruption?: CaptureInterruptionReason;
  /** Observed interruption time relative to capture start, not an ASR sample timestamp. */
  interruptionAtMs?: number;
}

export interface StreamingSpeechCapture {
  readonly startedAtPerformance: number | null;
  readonly recognizedAudio: { sentMs: number; skippedMs: number } | null;
  start(): Promise<void>;
  stop(): Promise<StreamingSpeechCaptureResult>;
  cancel(): Promise<void>;
}
