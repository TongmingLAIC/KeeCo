import {
  createMobileNativeBridge,
  readNativeBridgeCarrier,
  type MobileNativeBridge,
  type MobileNativeBridgeCarrier,
  type MobileNativeOperation
} from '@keeco/contracts/mobile-native-bridge';
import { encodeBase64Text } from '@keeco/contracts/base64';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { ASRStreamEvent } from '@keeco/shared/api/types/asrStream';

/** Bridge detail text is English diagnostics; only fixed codes become UI copy. */
function localizeBridgeFailure(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined;
  if (!code || !code.startsWith('mobile_bridge_')) return error;
  const source =
    code === 'mobile_bridge_cancelled'
      ? '语音识别连接已取消'
      : code === 'mobile_bridge_deadline_exceeded'
        ? '语音服务响应超时，请重新开始录音。'
        : code === 'mobile_bridge_protocol_incompatible'
          ? '手机应用版本与当前页面不兼容，请更新后重试。'
          : '语音服务暂不可用，请稍后重试。';
  return new Error(interfaceCopy(source), { cause: error });
}

/** Only PCM and selected resource references cross this renderer boundary. */
export class MobileNativeSpeechClient {
  private readonly bridge: MobileNativeBridge;
  private streamId?: string;
  private closed = false;
  private timer?: ReturnType<typeof setTimeout>;
  private queued = 0;
  private writes = Promise.resolve();
  private rejectOpen?: (error: Error) => void;
  private opening?: Promise<void>;

  constructor(
    private readonly carrier: MobileNativeBridgeCarrier,
    private readonly onEvent: (event: ASRStreamEvent) => void,
    private readonly modelId?: string
  ) {
    this.bridge = createMobileNativeBridge({ carrier });
  }

  private async request(operation: MobileNativeOperation, payload: Record<string, unknown>) {
    if (readNativeBridgeCarrier(globalThis) !== this.carrier)
      throw new Error('语音连接已变化，请重新开始录音。');
    let result: unknown;
    try {
      result = await this.bridge.request(operation, payload);
    } catch (error) {
      throw localizeBridgeFailure(error);
    }
    if (result && typeof result === 'object' && 'ok' in result && result.ok === false) {
      const message =
        'message' in result && typeof result.message === 'string'
          ? result.message
          : '语音识别服务不可用';
      throw new Error(message);
    }
    return result;
  }

  open(): Promise<void> {
    return (this.opening ??= this.openConnection());
  }

  private openConnection(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.rejectOpen = reject;
      void (async () => {
        let handshake: Awaited<ReturnType<MobileNativeBridge['describe']>>;
        try {
          handshake = await this.bridge.describe();
        } catch (error) {
          throw localizeBridgeFailure(error);
        }
        if (handshake.description.capabilities.verified_mobile_runtime !== true)
          throw new Error('语音服务尚未就绪，请稍后重试。');
        if (this.closed) throw new Error('语音识别连接已取消');
        const result = await this.request(
          'speech.open',
          this.modelId ? { modelId: this.modelId } : {}
        );
        if (
          !result ||
          typeof result !== 'object' ||
          !('streamId' in result) ||
          typeof result.streamId !== 'string'
        )
          throw new Error('语音服务返回了无效连接');
        this.streamId = result.streamId;
        if (this.closed) {
          await this.request('speech.close', { streamId: this.streamId });
          throw new Error('语音识别连接已取消');
        }
        this.rejectOpen = undefined;
        this.onEvent({ type: 'ready' });
        resolve();
        void this.poll();
      })().catch((error) => {
        this.rejectOpen = undefined;
        reject(error);
        this.close();
      });
    });
  }

  private fail() {
    if (!this.closed)
      this.onEvent({ type: 'error', message: '语音识别连接已中断，请重新开始录音。' });
    this.close();
  }

  private async poll() {
    if (this.closed || !this.streamId) return;
    try {
      const result = await this.request('speech.poll', { streamId: this.streamId });
      if (this.closed) return;
      if (
        !result ||
        typeof result !== 'object' ||
        !('events' in result) ||
        !Array.isArray(result.events) ||
        result.events.length > 256
      )
        throw new Error('invalid_speech_events');
      for (const value of result.events) {
        if (!value || typeof value !== 'object') throw new Error('invalid_speech_event');
        if ((value.type === 'partial' || value.type === 'final') && typeof value.text === 'string')
          this.onEvent({ type: value.type, text: value.text });
        else if (value.type === 'error') {
          this.onEvent({
            type: 'error',
            message: typeof value.message === 'string' ? value.message : '语音识别失败'
          });
          this.close();
          return;
        } else if (value.type === 'ended') {
          this.onEvent({ type: 'ended' });
          this.close();
          return;
        } else if (value.type !== 'ready') throw new Error('invalid_speech_event');
      }
      this.timer = setTimeout(() => {
        void this.poll();
      }, 100);
    } catch {
      this.fail();
    }
  }

  sendAudio(frame: Int16Array | ArrayBuffer) {
    if (this.closed || !this.streamId) return;
    const buffer = frame instanceof ArrayBuffer ? frame : new Int16Array(frame).buffer;
    if (!buffer.byteLength) return;
    if (buffer.byteLength > 65536 || this.queued >= 32) {
      this.fail();
      return;
    }
    const pcmBase64 = encodeBase64Text(new Uint8Array(buffer));
    this.queued += 1;
    this.writes = this.writes
      .then(async () => {
        if (!this.closed) await this.request('speech.send', { streamId: this.streamId, pcmBase64 });
      })
      .catch(() => this.fail())
      .finally(() => {
        this.queued -= 1;
      });
  }

  stop() {
    this.writes = this.writes
      .then(async () => {
        if (!this.closed && this.streamId)
          await this.request('speech.finish', { streamId: this.streamId });
      })
      .catch(() => this.fail());
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.rejectOpen?.(new Error('语音识别连接已取消'));
    this.rejectOpen = undefined;
    if (this.streamId)
      void this.request('speech.close', { streamId: this.streamId }).catch(() => undefined);
  }
}
