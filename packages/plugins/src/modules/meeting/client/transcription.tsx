import { speechServices } from '@keeco/plugins/speech/client/services';
import {
  StreamingSpeechCapture,
  streamingSpeechCaptureSupported,
  streamingSpeechCaptureUnsupportedMessage
} from '../../speech/client/streamingSpeechCapture';
import type { SpeechAudioSource } from '../../speech/client/meetingAudioSource';
import type { CaptureInterruptionReason } from '@keeco/contracts';

/**
 * Meeting transcription is a long-running policy over the same PCM WebSocket
 * capture used by ordinary voice input. Only stable ASR finals enter the
 * delivery buffer; partial text remains local presentation state.
 */

export interface MeetingTranscriptionSnapshot {
  phase: 'idle' | 'recording' | 'stopping';
  startedAt: number | null;
  /** Stable text acknowledged by the session owner. */
  charCount: number;
  /** Stable text waiting for the next durable admission. */
  bufferedChars: number;
  /** Ephemeral ASR hypothesis; never sent to the model. */
  interimText: string;
}

export interface MeetingTranscriptionHandlers {
  onAudioCheckpoint?(value: {
    sequence: number;
    startMs: number;
    endMs: number;
    complete: boolean;
    blob: Blob;
  }): Promise<void>;
  onSnapshot(snapshot: MeetingTranscriptionSnapshot): void;
  onFlush(text: string, elapsedMs: number): void;
  onError(message: string): void;
  onSpeechStatus?(message: string): void;
  onClosed?(): void;
  onStable?(text: string, elapsedMs: number): void;
  onInterrupted?(result: MeetingRecordingResult): void;
}

export interface MeetingRecordingResult {
  audioBlob: Blob | null;
  audioLimitExceeded: boolean;
  remainingText: string;
  elapsedMs: number;
  charCount: number;
  interruption?: CaptureInterruptionReason;
  interruptionAtMs?: number;
}

const flushIntervalMs = 30_000;
const flushMaxChars = 400;
const meetingRecordingMaxBytes = 10 * 1024 * 1024;
export function meetingTranscriptionSupported(): boolean {
  return streamingSpeechCaptureSupported();
}

export function formatMeetingClock(elapsedMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (value: number) => String(value).padStart(2, '0');
  return hours > 0
    ? `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`
    : `${pad(minutes)}:${pad(seconds)}`;
}

export class MeetingTranscriptionController {
  private capture: StreamingSpeechCapture | null = null;
  private buffer = '';
  private interimText = '';
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private deliveredChars = 0;
  private originPerf: number | null = null;
  private startedAt: number | null = null;
  private phase: MeetingTranscriptionSnapshot['phase'] = 'idle';
  private stopping: Promise<MeetingRecordingResult> | null = null;
  private interrupted = false;

  constructor(
    private readonly handlers: MeetingTranscriptionHandlers,
    private readonly asrModelId?: string,
    private readonly preparedAudio?: SpeechAudioSource,
    private readonly gateSilence = false
  ) {}

  get recognizedAudio() {
    return this.capture?.recognizedAudio ?? null;
  }

  get snapshot(): MeetingTranscriptionSnapshot {
    return {
      phase: this.phase,
      startedAt: this.startedAt,
      charCount: this.deliveredChars,
      bufferedChars: this.buffer.length,
      interimText: this.interimText
    };
  }

  async start(): Promise<void> {
    if (this.phase !== 'idle') return;
    if (!meetingTranscriptionSupported()) {
      throw new Error(streamingSpeechCaptureUnsupportedMessage());
    }
    this.originPerf = null;
    this.stopping = null;
    this.interrupted = false;
    this.startedAt = null;
    this.deliveredChars = 0;
    this.buffer = '';
    this.interimText = '';
    this.phase = 'recording';
    this.emit();
    const capture = new StreamingSpeechCapture(
      {
        onFinal: (text) => {
          if (capture.startedAtPerformance === null) return;
          const stable = text.trim();
          if (!stable) return;
          this.buffer += stable;
          this.handlers.onStable?.(stable, this.elapsedMs());
          this.interimText = '';
          this.emit();
          if (this.buffer.length >= flushMaxChars) this.flush();
        },
        onPartial: (text) => {
          if (capture.startedAtPerformance === null) return;
          this.interimText = text.trim();
          this.emit();
        },
        onError: (message) => this.fail(capture, message),
        onSpeechStatus: (message) => this.handlers.onSpeechStatus?.(message),
        onRecordingLimit: () =>
          this.fail(capture, '录音已接近单段容量上限，正在停止并保存。可继续录制下一段。'),
        onEnded: () => {
          this.interimText = '';
          this.emit();
          if (this.phase === 'recording') this.fail(capture, '语音服务已结束，会议录音已停止。');
        }
      },
      {
        ...(this.preparedAudio ? { preparedAudio: this.preparedAudio } : {}),
        recordAudio: true,
        gateSilence: this.gateSilence,
        reconnectSpeech: true,
        requireAudio: true,
        ...(this.handlers.onAudioCheckpoint
          ? { audioCheckpoint: this.handlers.onAudioCheckpoint }
          : {}),
        maxRecordingBytes: meetingRecordingMaxBytes,
        createSpeechClient: speechServices.createStream,
        asrModelId: this.asrModelId
      }
    );
    this.capture = capture;
    try {
      await capture.start();
    } catch (cause) {
      if (this.capture === capture) this.capture = null;
      this.phase = 'idle';
      this.startedAt = null;
      this.emit();
      throw cause;
    }
    if (this.capture !== capture || this.phase !== 'recording')
      throw new Error('录音启动期间已中断，请检查设备或语音服务后重试。');
    this.originPerf = capture.startedAtPerformance ?? performance.now();
    this.startedAt = Date.now() - (performance.now() - this.originPerf);
    this.emit();
    this.flushTimer = setInterval(() => this.flush(), flushIntervalMs);
  }

  stop(): Promise<MeetingRecordingResult> {
    this.stopping ??= this.finish();
    return this.stopping;
  }

  private async finish(): Promise<MeetingRecordingResult> {
    if (this.phase === 'idle') {
      return {
        audioBlob: null,
        audioLimitExceeded: false,
        remainingText: '',
        elapsedMs: 0,
        charCount: 0
      };
    }
    this.phase = 'stopping';
    this.emit();
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.flushTimer = null;
    const elapsedMs = this.elapsedMs();
    const capture = this.capture;
    const result = capture ? await capture.stop() : { audioBlob: null, audioLimitExceeded: false };
    if (this.capture === capture) this.capture = null;
    const response = {
      audioBlob: result.audioBlob,
      audioLimitExceeded: result.audioLimitExceeded,
      remainingText: this.buffer.trim(),
      elapsedMs,
      charCount: this.deliveredChars,
      ...(result.interruption || this.interrupted
        ? {
            interruption: result.interruption ?? ('speech' as const),
            interruptionAtMs: result.interruptionAtMs
          }
        : {})
    };
    this.buffer = '';
    this.interimText = '';
    this.phase = 'idle';
    this.startedAt = null;
    this.emit();
    this.handlers.onClosed?.();
    return response;
  }

  /** Release browser resources without emitting UI work during React unmount. */
  dispose(): Promise<void> {
    this.clearFlushTimer();
    const saved = this.capture?.cancel();
    this.capture = null;
    this.buffer = '';
    this.interimText = '';
    this.phase = 'idle';
    this.startedAt = null;
    return Promise.resolve(saved).finally(() => this.preparedAudio?.dispose());
  }

  /** Count text only after the session owner acknowledges persistence. */
  acknowledge(characters: number): void {
    if (!Number.isFinite(characters) || characters <= 0) return;
    this.deliveredChars += Math.floor(characters);
    this.emit();
  }

  private flush(): void {
    if (this.phase !== 'recording') return;
    const text = this.buffer.trim();
    if (!text) return;
    this.buffer = '';
    this.handlers.onFlush(text, this.elapsedMs());
    this.emit();
  }

  private emit(): void {
    this.handlers.onSnapshot(this.snapshot);
  }

  private elapsedMs(): number {
    const origin = this.capture?.startedAtPerformance ?? this.originPerf;
    return origin === null ? 0 : Math.max(0, performance.now() - origin);
  }

  private fail(capture: StreamingSpeechCapture, message: string): void {
    if (this.capture !== capture) return;
    this.interrupted = true;
    // Preserve every stable final received before a transport or device error.
    this.flush();
    this.clearFlushTimer();
    this.handlers.onError(message);
    if (this.phase !== 'stopping')
      void this.stop().then((result) => this.handlers.onInterrupted?.(result));
  }

  private clearFlushTimer(): void {
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.flushTimer = null;
  }
}
