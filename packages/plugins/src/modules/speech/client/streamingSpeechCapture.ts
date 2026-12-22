import { acquireSpeechAudio, type SpeechAudioSource } from './meetingAudioSource';
import type { CreateSpeechStream, SpeechStream } from '@keeco/shared/pluginUI/speech';
import { readHostBridge } from '@keeco/shared/host/hostBridge';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { audioRecordingMimeType } from '@keeco/components/advanced/audioRecordingFormat';
import { SegmentedAudioRecorder, type AudioCheckpoint } from './segmentedAudioRecorder';
import type { CaptureInterruptionReason } from '@keeco/contracts';
import { SilenceGate } from './silenceGate';
// Keep the worklet on the page origin under script-src 'self'. Small assets must
// not be inlined as data: URLs, which the production CSP also rejects.
import captureWorkletURL from './asrCapture.worklet.js?url&no-inline';

const endGraceMs = 15_000;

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

export function streamingSpeechCaptureSupported(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  if (!window.isSecureContext) return false;
  return (
    typeof navigator.mediaDevices?.getUserMedia === 'function' &&
    typeof window.AudioContext === 'function' &&
    typeof AudioWorkletNode === 'function'
  );
}

export function streamingSpeechCaptureUnsupportedMessage(): string {
  if (hostCapability('mobileRuntime')) {
    if (typeof navigator.mediaDevices?.getUserMedia !== 'function')
      return '当前应用无法访问系统麦克风，请检查 KeeCo 的麦克风权限并重新打开应用。';
    return '当前应用无法启动音频采集，请检查系统和 KeeCo 更新后重试。';
  }
  if (typeof window !== 'undefined' && !window.isSecureContext) {
    return '语音识别只在 HTTPS 环境下可用，当前是不安全的 HTTP 连接';
  }
  return '当前浏览器不支持麦克风流式采集，请改用较新版本的 Chrome、Edge 或 Safari';
}

export function streamingSpeechCaptureErrorMessage(cause: unknown): string {
  const original =
    cause instanceof Error && cause.cause instanceof DOMException ? cause.cause : cause;
  const name = original instanceof DOMException ? original.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    if (readHostBridge() || hostCapability('mobileRuntime')) {
      return '无法访问麦克风，请在系统设置的隐私权限中允许 KeeCo 使用麦克风，然后重启应用重试';
    }
    return '麦克风权限被拒绝，请在浏览器设置中允许后重试';
  }
  if (name === 'NotFoundError') return '未检测到可用的麦克风';
  return cause instanceof Error && cause.message
    ? cause.message
    : readHostBridge() || hostCapability('mobileRuntime')
      ? '无法启动麦克风采集，请检查系统麦克风权限后重试'
      : '无法启动麦克风采集，请确认浏览器权限后重试';
}

/**
 * One browser capture path for short voice input and long-running meetings.
 * Audio is sampled once, then routed to the ASR WebSocket as PCM16LE/16k/mono;
 * meetings may additionally retain the original MediaStream as WebM/Opus.
 */
export class StreamingSpeechCapture {
  private client: SpeechStream | null = null;
  private stream: MediaStream | null = null;
  private inputRequest: AbortController | null = null;
  private context: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private node: AudioWorkletNode | null = null;
  private sink: GainNode | null = null;
  private recorder: MediaRecorder | null = null;
  private segmentedRecorder: SegmentedAudioRecorder | null = null;
  private recorderMimeType = 'audio/webm';
  private chunks: Blob[] = [];
  private recordedBytes = 0;
  private recordingLimitExceeded = false;
  private recordingLimitNotified = false;
  private active = false;
  private stopping: Promise<StreamingSpeechCaptureResult> | null = null;
  private acceptingEvents = false;
  private ended: Promise<void> = Promise.resolve();
  private resolveEnded: (() => void) | null = null;
  private resolveWorkletFlush: (() => void) | null = null;
  private interruption: CaptureInterruptionReason | undefined;
  private releaseDeviceListeners: (() => void) | undefined;
  private releaseCaptureLock: (() => void) | undefined;
  private startedPerf: number | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private connectDeadline: ReturnType<typeof setTimeout> | undefined;
  private reconnectAttempt = 0;
  private reconnecting = false;
  private bufferedAudio: ArrayBuffer[] = [];
  private bufferedBytes = 0;
  private speechGap = false;
  private reconnectStartedAtMs: number | undefined;
  private interruptionAtMs: number | undefined;
  private gate: SilenceGate | null = null;

  /** Audio sent to the recognizer and silence withheld from it, when gating is on. */
  get recognizedAudio(): { sentMs: number; skippedMs: number } | null {
    return this.gate && { sentMs: this.gate.sentMs, skippedMs: this.gate.skippedMs };
  }

  /** Monotonic origin shared with audio checkpoints; excludes permission/connection wait. */
  get startedAtPerformance(): number | null {
    return this.startedPerf;
  }

  constructor(
    private readonly handlers: StreamingSpeechCaptureHandlers,
    private readonly options: StreamingSpeechCaptureOptions
  ) {}

  async start(): Promise<void> {
    if (this.active) return;
    if (!streamingSpeechCaptureSupported()) {
      this.options.preparedAudio?.dispose();
      throw new Error(streamingSpeechCaptureUnsupportedMessage());
    }
    this.active = true;
    this.startedPerf = null;
    this.reconnecting = false;
    this.reconnectAttempt = 0;
    this.speechGap = false;
    this.reconnectStartedAtMs = undefined;
    this.interruptionAtMs = undefined;
    this.gate = this.options.gateSilence ? new SilenceGate() : null;
    this.handlers.onSpeechStatus?.('');
    this.interruption = undefined;
    this.stopping = null;
    this.acceptingEvents = true;
    this.chunks = [];
    this.recordedBytes = 0;
    this.recordingLimitExceeded = false;
    this.recordingLimitNotified = false;
    this.ended = new Promise<void>((resolve) => {
      this.resolveEnded = resolve;
    });
    const client = this.createClient();
    this.client = client;
    try {
      const host = readHostBridge();
      if (host?.acquireCaptureWakeLock && host.releaseCaptureWakeLock) {
        const id = await host.acquireCaptureWakeLock();
        this.releaseCaptureLock = () => {
          void host.releaseCaptureWakeLock!(id).catch(() =>
            this.handlers.onSpeechStatus?.('录音已停止，但节能保护未释放，请关闭并重启客户端。')
          );
        };
        if (!this.active) {
          this.teardownGraph();
          return;
        }
      }
      await this.openClient(client);
      if (!this.active) return;
      this.inputRequest = new AbortController();
      const prepared =
        this.options.preparedAudio ??
        (await acquireSpeechAudio(this.inputRequest.signal, 'microphone'));
      const { stream, tracks, context: mixer, revoked } = prepared;
      if (!this.active) {
        prepared.dispose();
        return;
      }
      this.stream = stream;
      const deviceEnded = () => {
        if (this.active) this.fail('音频设备已断开，录音已停止；请检查设备后继续。', 'device');
      };
      const revoke = () => {
        if (this.active)
          this.fail('系统声音已停用，录音已停止。可选择仅录制麦克风后继续。', 'device');
      };
      const mixerChanged = () => {
        if (mixer && mixer.state !== 'running') deviceEnded();
      };
      if (
        revoked?.aborted ||
        tracks.some((track) => track.readyState !== 'live') ||
        (mixer && mixer.state !== 'running')
      )
        throw new Error('音频采集已中断，请重新开始录制');
      mixer?.addEventListener('statechange', mixerChanged);
      revoked?.addEventListener('abort', revoke);
      for (const track of tracks) track.addEventListener('ended', deviceEnded);
      this.releaseDeviceListeners = () => {
        for (const track of tracks) track.removeEventListener('ended', deviceEnded);
        mixer?.removeEventListener('statechange', mixerChanged);
        revoked?.removeEventListener('abort', revoke);
      };
      const origin = performance.now();
      if (this.options.recordAudio || this.options.requireAudio) this.startRecorder(stream, origin);
      this.startedPerf = origin;

      const context = new AudioContext();
      this.context = context;
      await context.resume();
      context.onstatechange = () => {
        if (this.active && context.state !== 'running')
          this.fail('音频采集已暂停，录音已停止；请唤醒设备后继续。', 'device');
      };
      await context.audioWorklet.addModule(captureWorkletURL);
      if (!this.active) return;
      const source = context.createMediaStreamSource(stream);
      const node = new AudioWorkletNode(context, 'asr-capture-processor');
      const sink = context.createGain();
      sink.gain.value = 0;
      node.port.onmessage = (event: MessageEvent<unknown>) => {
        const frame = event.data;
        if (frame instanceof Int16Array && this.gate) {
          for (const kept of this.gate.push(frame)) this.sendAudio(kept);
        } else if (frame instanceof Int16Array || frame instanceof ArrayBuffer) {
          this.sendAudio(frame);
        } else if (
          frame &&
          typeof frame === 'object' &&
          'type' in frame &&
          frame.type === 'flushed'
        ) {
          this.resolveWorkletFlushOnce();
        }
      };
      source.connect(node);
      node.connect(sink);
      sink.connect(context.destination);
      this.source = source;
      this.node = node;
      this.sink = sink;
    } catch (cause) {
      const message = streamingSpeechCaptureErrorMessage(cause);
      await this.cancel();
      throw new Error(message, { cause });
    }
  }

  stop(): Promise<StreamingSpeechCaptureResult> {
    this.stopping ??= this.finishCapture();
    return this.stopping;
  }

  private async finishCapture(): Promise<StreamingSpeechCaptureResult> {
    if (!this.stream) {
      await this.cancel();
      return { audioBlob: null, audioLimitExceeded: this.recordingLimitExceeded };
    }
    if (!this.active && !this.client && !this.recorder) {
      return { audioBlob: null, audioLimitExceeded: this.recordingLimitExceeded };
    }
    this.active = false;
    this.clearReconnect();
    if (this.reconnecting) {
      this.client?.close();
      this.client = null;
      this.resolveEndedOnce();
      if (!this.interruption) {
        this.interruption = 'speech';
        this.interruptionAtMs = this.reconnectStartedAtMs;
      }
    }
    const audio = this.stopRecorder();
    await this.flushPendingAudio();
    this.teardownGraph();
    const client = this.client;
    if (client) client.stop();
    let timeout: ReturnType<typeof globalThis.setTimeout> | undefined;
    await Promise.race([
      this.ended,
      new Promise<void>((resolve) => {
        timeout = globalThis.setTimeout(() => {
          this.fail('等待语音识别结果超时，请检查服务后重试', 'timeout');
          resolve();
        }, endGraceMs);
      })
    ]);
    globalThis.clearTimeout(timeout);
    client?.close();
    if (this.client === client) this.client = null;
    this.acceptingEvents = false;
    this.resolveEndedOnce();
    return {
      audioBlob: await audio,
      audioLimitExceeded: this.recordingLimitExceeded,
      ...(this.interruption
        ? { interruption: this.interruption, interruptionAtMs: this.interruptionAtMs }
        : {})
    };
  }

  cancel(): Promise<void> {
    this.active = false;
    this.clearReconnect();
    this.acceptingEvents = false;
    this.resolveEndedOnce();
    const saved = this.discardRecorder();
    this.chunks = [];
    this.teardownGraph();
    this.client?.close();
    this.client = null;
    return saved;
  }

  private fail(message: string, reason: CaptureInterruptionReason = 'speech'): void {
    if (!this.acceptingEvents) return;
    this.interruption ??= reason;
    this.active = false;
    this.clearReconnect();
    this.acceptingEvents = false;
    this.resolveEndedOnce();
    const audio = this.stopRecorder();
    this.stopping ??= audio.then((audioBlob) => ({
      audioBlob,
      audioLimitExceeded: this.recordingLimitExceeded,
      ...(this.interruption
        ? { interruption: this.interruption, interruptionAtMs: this.interruptionAtMs }
        : {})
    }));
    this.teardownGraph();
    this.client?.close();
    this.client = null;
    this.handlers.onError(message);
  }

  private createClient(): SpeechStream {
    const client = this.options.createSpeechClient((event) => {
      if (!this.acceptingEvents || this.client !== client) return;
      if (event.type === 'final' || event.type === 'partial') {
        if (this.startedPerf !== null) {
          if (event.type === 'final' && event.text.trim()) this.handlers.onFinal(event.text);
          if (event.type === 'partial') this.handlers.onPartial(event.text);
        }
      } else if (event.type === 'ended') {
        if (this.active && this.startedPerf !== null && this.options.reconnectSpeech) {
          this.reconnect();
        } else if (this.active) {
          this.fail('语音服务已结束连接，请重新开始录音。');
        } else {
          this.handlers.onPartial('');
          this.resolveEndedOnce();
          this.handlers.onEnded?.();
        }
      } else if (event.type === 'error') {
        if (
          event.retryable &&
          this.active &&
          this.startedPerf !== null &&
          this.options.reconnectSpeech
        )
          this.reconnect();
        else this.fail(event.message);
      }
    }, this.options.asrModelId);
    return client;
  }

  private async openClient(client: SpeechStream): Promise<void> {
    // A half-open transport must not strand either start or recovery forever.
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        client.open(),
        new Promise<never>((_, reject) => {
          deadline = setTimeout(() => {
            reject(Object.assign(new Error('语音连接超时'), { retryable: true }));
            client.close();
          }, 10_000);
          this.connectDeadline = deadline;
        })
      ]);
    } finally {
      clearTimeout(deadline);
      if (this.connectDeadline === deadline) this.connectDeadline = undefined;
    }
  }

  private sendAudio(frame: Int16Array | ArrayBuffer): void {
    if (!this.reconnecting) {
      this.client?.sendAudio(frame);
      return;
    }
    if (!this.active) return;
    const copy = frame instanceof ArrayBuffer ? frame.slice(0) : new Int16Array(frame).buffer;
    this.bufferedAudio.push(copy);
    this.bufferedBytes += copy.byteLength;
    // At most 30 seconds of PCM16/16kHz. Original audio remains in the journal.
    while (this.bufferedBytes > 16_000 * 2 * 30) {
      this.bufferedBytes -= this.bufferedAudio.shift()!.byteLength;
      this.speechGap = true;
    }
    if (this.speechGap)
      this.handlers.onSpeechStatus?.('转写正在重连，部分语音未转写；原始录音仍在保存。');
  }

  private reconnect(): void {
    if (!this.active || !this.acceptingEvents) return;
    if (!this.reconnecting && this.startedPerf !== null)
      this.reconnectStartedAtMs = Math.max(0, Math.round(performance.now() - this.startedPerf));
    // Replaying the local buffer cannot prove delivery of frames already sent
    // to the disconnected stream. Preserve the first observed interruption,
    // even when reconnect succeeds before the buffer limit is reached.
    if (!this.interruption) {
      this.interruption = 'speech';
      this.interruptionAtMs = this.reconnectStartedAtMs;
    }
    this.client?.close();
    this.client = null;
    this.reconnecting = true;
    this.handlers.onPartial('');
    this.handlers.onSpeechStatus?.('转写连接中断，正在重连；录音继续。');
    if (this.reconnectTimer !== undefined) return;
    this.reconnectTimer = setTimeout(
      () => {
        this.reconnectTimer = undefined;
        if (!this.active || !this.acceptingEvents) return;
        const client = this.createClient();
        this.client = client;
        void this.openClient(client)
          .then(() => {
            if (!this.active || this.client !== client) return;
            this.reconnecting = false;
            this.reconnectAttempt = 0;
            for (const frame of this.bufferedAudio) client.sendAudio(frame);
            this.bufferedAudio = [];
            this.bufferedBytes = 0;
            this.handlers.onSpeechStatus?.(
              this.speechGap
                ? '转写已恢复，断线期间部分语音请查阅原始录音。'
                : '转写已恢复，中断处请核对原始录音。'
            );
          })
          .catch((cause: unknown) => {
            if (!this.active || this.client !== client) return;
            if (cause instanceof Error && 'retryable' in cause && cause.retryable === true)
              this.reconnect();
            else this.fail(streamingSpeechCaptureErrorMessage(cause));
          });
      },
      Math.min(1000 * 2 ** Math.min(this.reconnectAttempt++, 4), 15_000)
    );
  }

  private clearReconnect(): void {
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.connectDeadline);
    this.reconnectTimer = undefined;
    this.connectDeadline = undefined;
    this.bufferedAudio = [];
    this.bufferedBytes = 0;
  }

  private resolveEndedOnce(): void {
    const resolve = this.resolveEnded;
    this.resolveEnded = null;
    resolve?.();
  }

  private flushPendingAudio(): Promise<void> {
    const node = this.node;
    if (!node) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const timer = globalThis.setTimeout(() => {
        if (this.resolveWorkletFlush === settle) this.resolveWorkletFlush = null;
        resolve();
      }, 250);
      const settle = () => {
        globalThis.clearTimeout(timer);
        if (this.resolveWorkletFlush === settle) this.resolveWorkletFlush = null;
        resolve();
      };
      this.resolveWorkletFlush = settle;
      try {
        node.port.postMessage({ type: 'flush' });
      } catch {
        settle();
      }
    });
  }

  private resolveWorkletFlushOnce(): void {
    this.resolveWorkletFlush?.();
  }

  private startRecorder(stream: MediaStream, origin: number): void {
    if (typeof MediaRecorder === 'undefined') {
      if (this.options.requireAudio)
        throw new Error('当前浏览器无法保存原始录音，请使用支持录音的浏览器或桌面客户端。');
      return;
    }
    if (this.options.audioCheckpoint) {
      const recorder = new SegmentedAudioRecorder(stream, this.options.audioCheckpoint, (message) =>
        this.fail(message, 'recording')
      );
      this.segmentedRecorder = recorder;
      recorder.start(origin);
      return;
    }
    try {
      const mimeType = audioRecordingMimeType();
      if (!mimeType) throw new Error('当前设备不支持保存录音。');
      this.recorderMimeType = mimeType;
      const recorder = new MediaRecorder(stream, { mimeType });
      recorder.ondataavailable = (event) => {
        if (event.data.size <= 0 || this.recordingLimitExceeded) return;
        const limit = this.options.maxRecordingBytes ?? 0;
        if (limit > 0 && this.recordedBytes + event.data.size > limit) {
          this.recordingLimitExceeded = true;
          this.recordedBytes = 0;
          this.chunks = [];
          try {
            recorder.stop();
          } catch {
            // The optional recorder may already be stopping; ASR continues.
          }
          return;
        }
        this.recordedBytes += event.data.size;
        this.chunks.push(event.data);
        // Leave room for the final recorder chunk while the meeting stops.
        if (limit > 0 && this.recordedBytes >= limit * 0.9 && !this.recordingLimitNotified) {
          this.recordingLimitNotified = true;
          this.handlers.onRecordingLimit?.();
        }
      };
      recorder.start(1_000);
      this.recorder = recorder;
    } catch (cause) {
      this.recorder = null;
      if (this.options.requireAudio)
        throw new Error('无法启动原始录音保存，请检查麦克风或更换浏览器后重试。', { cause });
    }
  }

  private stopRecorder(): Promise<Blob | null> {
    if (this.segmentedRecorder) {
      const recorder = this.segmentedRecorder;
      this.segmentedRecorder = null;
      return recorder.stop().then(() => null);
    }
    const recorder = this.recorder;
    this.recorder = null;
    if (!recorder) return Promise.resolve(null);
    if (recorder.state === 'inactive') return Promise.resolve(this.recordingBlob());
    return new Promise<Blob | null>((resolve) => {
      recorder.addEventListener('stop', () => resolve(this.recordingBlob()), { once: true });
      recorder.addEventListener('error', () => resolve(this.recordingBlob()), { once: true });
      try {
        recorder.stop();
      } catch {
        resolve(this.recordingBlob());
      }
    });
  }

  private discardRecorder(): Promise<void> {
    let saved = Promise.resolve();
    if (this.segmentedRecorder) {
      saved = this.segmentedRecorder.stop();
      this.segmentedRecorder = null;
    }
    const recorder = this.recorder;
    this.recorder = null;
    if (recorder && recorder.state !== 'inactive') {
      try {
        recorder.stop();
      } catch {
        // Recording is best-effort and must never keep the microphone alive.
      }
    }
    return saved;
  }

  private recordingBlob(): Blob | null {
    return !this.recordingLimitExceeded && this.chunks.length
      ? new Blob(this.chunks, { type: this.recorderMimeType })
      : null;
  }

  private teardownGraph(): void {
    this.releaseCaptureLock?.();
    this.releaseCaptureLock = undefined;
    this.releaseDeviceListeners?.();
    this.releaseDeviceListeners = undefined;
    this.resolveWorkletFlushOnce();
    if (this.node) this.node.port.onmessage = null;
    for (const graphNode of [this.source, this.node, this.sink]) {
      try {
        graphNode?.disconnect();
      } catch {
        // The browser may already have torn down the audio graph.
      }
    }
    this.source = null;
    this.node = null;
    this.sink = null;
    const context = this.context;
    this.context = null;
    if (context) context.onstatechange = null;
    if (context && context.state !== 'closed') void context.close().catch(() => undefined);
    this.inputRequest?.abort();
    this.inputRequest = null;
    this.stream = null;
    this.options.preparedAudio?.dispose();
  }
}
