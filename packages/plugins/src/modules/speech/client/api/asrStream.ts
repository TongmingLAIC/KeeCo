import { apiBaseUrl, apiQuery, apiUpdate } from '@keeco/shared/api/client';
import { getActiveTenantScope } from '@keeco/shared/api/tenantScope';
import { readNativeBridgeCarrier } from '@keeco/contracts/mobile-native-bridge';
import { MobileNativeSpeechClient } from '@keeco/shared/api/mobileNativeSpeech';
import {
  type ASRStreamEvent,
  type AsrPreference,
  type UpdateAsrPreferenceRequest,
  type SpeechModelChoice
} from '@keeco/shared/api/types/asrStream';

const asrStreamProtocol = 'tlaic.asr-stream.v1';

/**
 * 后端转接的流式语音识别通道：一次会话一次连接，不做自动重连。
 * 上行二进制帧为 PCM16LE/16kHz/mono 音频，文本帧 {"type":"stop"} 结束会话。
 */
export class ASRStreamClient {
  private socket?: WebSocket;
  private native?: MobileNativeSpeechClient;
  private onEvent: (event: ASRStreamEvent) => void;
  private stopped = false;
  private ended = false;
  private opened = false;
  private cancelOpen?: () => void;

  constructor(
    onEvent: (event: ASRStreamEvent) => void,
    private readonly modelId?: string
  ) {
    this.onEvent = onEvent;
  }

  /** 建立连接并等待服务端 ready，失败时抛出 Error（message 为中文提示）。 */
  open(): Promise<void> {
    const carrier = readNativeBridgeCarrier(globalThis);
    if (carrier) {
      this.native ??= new MobileNativeSpeechClient(carrier, this.onEvent, this.modelId);
      return this.native.open();
    }
    if (this.socket) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      this.cancelOpen = () => {
        if (settled) return;
        settled = true;
        reject(new Error('语音识别连接已取消'));
      };
      let socket: WebSocket;
      try {
        const url = asrStreamURL(this.modelId);
        socket = new WebSocket(url, asrStreamProtocol);
      } catch {
        reject(new Error('无法建立语音识别连接'));
        return;
      }
      socket.binaryType = 'arraybuffer';
      this.socket = socket;
      socket.onmessage = (event) => {
        const parsed = parseASRStreamEvent(event.data);
        if (!parsed) return;
        if (parsed.type === 'ready' && !settled) {
          settled = true;
          this.cancelOpen = undefined;
          resolve();
        }
        if (parsed.type === 'ended') this.ended = true;
        if (parsed.type === 'error' && !settled) {
          settled = true;
          reject(
            Object.assign(new Error(parsed.message || '语音识别服务不可用'), {
              retryable: parsed.retryable === true
            })
          );
          return;
        }
        this.onEvent(parsed);
      };
      socket.onerror = () => {
        if (settled) return;
        settled = true;
        reject(
          Object.assign(new Error('无法连接语音识别服务，请检查网络后重试'), { retryable: true })
        );
      };
      socket.onclose = () => {
        if (this.socket !== socket) return;
        this.socket = undefined;
        if (!settled) {
          settled = true;
          reject(Object.assign(new Error('语音识别连接已关闭'), { retryable: true }));
          return;
        }
        // 会话中途意外断开（未 stop 也未收到 ended）按错误上报。
        if (!this.stopped && !this.ended) {
          this.onEvent({ type: 'error', message: '语音识别连接已中断', retryable: true });
        }
      };
    });
  }

  /** 发送一帧 PCM16LE 音频；连接未就绪时静默丢弃。 */
  sendAudio(frame: Int16Array | ArrayBuffer): void {
    if (this.native) {
      this.native.sendAudio(frame);
      return;
    }
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN) return;
    const buffer = frame instanceof ArrayBuffer ? frame : new Int16Array(frame).buffer;
    if (buffer.byteLength === 0) return;
    socket.send(buffer);
  }

  /** 通知服务端音频结束；服务端可继续下发 final/ended。 */
  stop(): void {
    if (this.native) {
      this.native.stop();
      return;
    }
    const socket = this.socket;
    this.stopped = true;
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'stop' }));
  }

  /** 立即关闭连接，丢弃后续事件。 */
  close(): void {
    if (this.native) {
      this.native.close();
      return;
    }
    this.cancelOpen?.();
    this.cancelOpen = undefined;
    this.stopped = true;
    this.ended = true;
    const socket = this.socket;
    this.socket = undefined;
    if (socket) {
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      if (socket.readyState < 2) socket.close(1000, 'client-close');
    }
  }
}

export function fetchAsrPreference(): Promise<AsrPreference> {
  return apiQuery<AsrPreference>('/api/self/v1/asr-preference');
}

export const ASR_PREFERENCE_CHANGED = 'keeco:asr-preference-changed';

export async function updateAsrPreference(
  body: UpdateAsrPreferenceRequest
): Promise<AsrPreference> {
  const preference = await apiUpdate<AsrPreference>('/api/self/v1/asr-preference/update', body);
  window.dispatchEvent(new Event(ASR_PREFERENCE_CHANGED));
  return preference;
}

function parseASRStreamEvent(data: unknown): ASRStreamEvent | undefined {
  if (typeof data !== 'string') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const event = parsed as Record<string, unknown>;
  switch (event.type) {
    case 'ready':
      return { type: 'ready' };
    case 'partial':
    case 'final':
      return typeof event.text === 'string' ? { type: event.type, text: event.text } : undefined;
    case 'error':
      return {
        type: 'error',
        message: String(event.message ?? '语音识别失败'),
        ...(event.retryable === true ? { retryable: true } : {})
      };
    case 'ended':
      return { type: 'ended' };
    default:
      return undefined;
  }
}

function asrStreamURL(modelId?: string): string {
  const base = apiBaseUrl();
  const url = new URL(`${base}/api/self/v1/asr-stream`, window.location.href);
  if (modelId?.startsWith(enterpriseSelectionPrefix)) {
    url.searchParams.set('modelId', modelId.slice(enterpriseSelectionPrefix.length));
    url.searchParams.set('enterpriseBinding', '1');
  } else if (modelId) url.searchParams.set('modelId', modelId);
  const tenantScope = getActiveTenantScope();
  if (tenantScope) url.searchParams.set('tid', tenantScope);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

const enterpriseSelectionPrefix = 'enterprise-speech:';

export async function fetchSpeechModels(signal?: AbortSignal): Promise<SpeechModelChoice[]> {
  const { models } = await apiQuery<{ models: SpeechModelChoice[] }>(
    '/api/self/v1/asr-models',
    signal ? { signal } : undefined
  );
  return models.filter((model) => model.modelFeatures?.includes('realtime-transcription'));
}

/** Keep a saved direct model selection usable when its enterprise later designates it. */
export function speechModelSelections(models: SpeechModelChoice[], selected: string) {
  return models.flatMap((model) => {
    const direct = { ...model, value: model.modelId, designation: '' };
    if (!model.enterpriseBinding) return [direct];
    const designated = {
      ...model,
      value: enterpriseSelectionPrefix + model.modelId,
      designation: model.enterpriseBinding
    };
    return selected === model.modelId ? [direct, designated] : [designated];
  });
}
export type {
  ASRStreamEvent,
  AsrPreferenceMode,
  AsrSecretMask,
  AsrConfigValue,
  AsrPreference,
  UpdateAsrPreferenceRequest,
  SpeechModelChoice
} from '@keeco/shared/api/types/asrStream';
