import { newEntityId } from '@keeco/ids';
import { decodeBase64Text } from '@keeco/contracts/base64';
import { mobileSpeechPayloads } from '@keeco/contracts/mobile-native-bridge';
import {
  AsrError,
  AsrService,
  openSqliteAsrStore,
  guardSpeechStream,
  dialOpenAICompatibleWithSocket,
  asrPreferenceRoutes,
  asrRefusal,
  type AsrPreferenceRouteContext,
  type AsrStreamClient,
  type SpeechSocketDialer
} from '@keeco/asr/portable';
import type { LocalConnectedSpeechModels } from '@keeco/execution-plane/portable';
import type { MobileSqliteDriver } from './sqlite-driver.js';
import type { TrustedLocalOwnerView } from './trusted-entries.js';
import {
  MobileSecretsOutboundSealer,
  type TrustedAadSecretsFacility
} from './trusted-account-connection-entries.js';
import { TrustedEntryFailure, type TrustedEntryHandler } from './trusted-engine-core.js';
import { RouteError } from '@keeco/contracts/host-route';
import { refused, trustedRouteEntry } from './trusted-route-entry.js';

type SpeechEvent =
  | { type: 'partial' | 'final'; text: string }
  | { type: 'error'; message: string }
  | { type: 'ended' };
type ActiveSpeech = {
  ownerId: string;
  client: AsrStreamClient;
  events: SpeechEvent[];
  ended: boolean;
  startedAt: number;
  touchedAt: number;
  writes: Promise<void>;
  pendingWrites: number;
  stopping: boolean;
};

export async function openTrustedSpeech(options: {
  driver: MobileSqliteDriver;
  resolveCurrent(): Promise<TrustedLocalOwnerView | null>;
  secrets: TrustedAadSecretsFacility;
  nativeDial: SpeechSocketDialer;
  connectedModels?: Pick<LocalConnectedSpeechModels, 'speechModels' | 'openSpeech'>;
}) {
  let disposed = false;
  let opening = 0;
  const cancelOpenRequests = new Set<() => void>();
  const streams = new Map<string, ActiveSpeech>();
  const actor = async () => {
    if (disposed) throw new AsrError('asr_unavailable', '语音服务已关闭。');
    const account = await options.resolveCurrent();
    if (!account?.scope) throw new AsrError('asr_unavailable', '请重新打开 KeeCo。');
    return {
      ownerId: account.ownerId,
      tenantId: account.scope.tenantId,
      userId: account.scope.userId
    };
  };
  let pending: Promise<AsrService> | undefined;
  async function openService() {
    const store = await openSqliteAsrStore(
      options.driver,
      new MobileSecretsOutboundSealer(options.secrets)
    );
    return new AsrService(store, async (settings) => {
      if (settings.provider !== 'openai_compatible')
        throw new AsrError(
          'asr_invalid',
          '此设备暂不支持该个人语音服务，请选择已授权的转写模型或 OpenAI 兼容服务。'
        );
      const url = new URL(settings.config.baseUrl ?? '');
      if (url.protocol !== 'wss:' || url.username || url.password)
        throw new AsrError('asr_invalid', '个人语音服务需要安全的 WSS 地址。');
      return dialOpenAICompatibleWithSocket(options.nativeDial, settings.config);
    });
  }
  async function personalService() {
    if (disposed) throw new AsrError('asr_unavailable', '语音服务已关闭。');
    const service = await (pending ??= openService().catch((error: unknown) => {
      pending = undefined;
      throw error;
    }));
    if (disposed) throw new AsrError('asr_unavailable', '语音服务已关闭。');
    return service;
  }
  let expiry: ReturnType<typeof setTimeout> | undefined;
  function deadline(stream: ActiveSpeech) {
    return stream.ended
      ? stream.touchedAt + 60_000
      : Math.min(stream.touchedAt + 300_000, stream.startedAt + 8 * 3600_000);
  }
  function scheduleExpiry() {
    if (expiry !== undefined) clearTimeout(expiry);
    expiry = undefined;
    if (disposed || !streams.size) return;
    let next = Infinity;
    for (const stream of streams.values()) next = Math.min(next, deadline(stream));
    // Recheck the last send at expiry so each audio frame needs no native timer update.
    expiry = setTimeout(
      () => {
        expiry = undefined;
        const now = Date.now();
        for (const [id, stream] of streams) {
          if (deadline(stream) > now) continue;
          if (stream.ended) streams.delete(id);
          else void end(stream, '语音连接已超时，请重新开始录音。');
        }
        scheduleExpiry();
      },
      Math.max(0, next - Date.now())
    );
    expiry.unref?.();
  }
  const end = async (stream: ActiveSpeech, error?: string) => {
    if (stream.ended) return;
    stream.ended = true;
    stream.touchedAt = Date.now();
    stream.events.push(error ? { type: 'error', message: error } : { type: 'ended' });
    scheduleExpiry();
    await stream.client.close().catch(() => undefined);
  };
  const remove = async (streamId: string, stream: ActiveSpeech) => {
    streams.delete(streamId);
    if (stream.ended) scheduleExpiry();
    else await end(stream);
  };
  const owned = async (id: string) => {
    const current = await actor();
    const stream = streams.get(id);
    if (!stream || stream.ownerId !== current.ownerId)
      throw new AsrError('asr_unavailable', '语音连接不可用，请重新开始录音。');
    return stream;
  };
  const entries = new Map<string, TrustedEntryHandler>();
  for (const operation of Object.keys(
    mobileSpeechPayloads
  ) as (keyof typeof mobileSpeechPayloads)[]) {
    const handler: TrustedEntryHandler = async (raw) => {
      const parsed = mobileSpeechPayloads[operation].safeParse(raw ?? {});
      if (!parsed.success)
        throw new TrustedEntryFailure('trusted_payload_invalid', 'Invalid speech request');
      try {
        const current = await actor();
        if (operation === 'speech.models')
          return { models: (await options.connectedModels?.speechModels(current)) ?? [] };
        if (operation === 'speech.open') {
          if (opening + [...streams.values()].filter((stream) => !stream.ended).length >= 4)
            throw new AsrError('asr_unavailable', '正在进行的录音过多，请先结束其他录音。');
          const { modelId } = mobileSpeechPayloads['speech.open'].parse(raw ?? {});
          const validate = async () => {
            const next = await actor();
            if (
              next.ownerId !== current.ownerId ||
              next.tenantId !== current.tenantId ||
              next.userId !== current.userId
            )
              throw new AsrError('asr_unavailable', '语音连接的账号已变化。');
          };
          opening += 1;
          let client: AsrStreamClient;
          try {
            client = await guardSpeechStream(async () => {
              if (modelId) {
                if (!options.connectedModels)
                  throw new AsrError('asr_not_configured', '此转写模型暂不可用。');
                return options.connectedModels.openSpeech(current, modelId);
              }
              const service = await personalService();
              await validate();
              return (await service.openStream(current.tenantId, current.userId)).client;
            }, validate);
          } finally {
            opening -= 1;
          }
          const streamId = newEntityId();
          const stream: ActiveSpeech = {
            ownerId: current.ownerId,
            client,
            events: [],
            ended: false,
            startedAt: Date.now(),
            touchedAt: Date.now(),
            writes: Promise.resolve(),
            pendingWrites: 0,
            stopping: false
          };
          streams.set(streamId, stream);
          scheduleExpiry();
          void (async () => {
            try {
              for await (const event of client.events()) {
                if (event.kind === 'usage') continue;
                if (stream.ended) return;
                if (event.kind === 'error') {
                  await end(stream, '语音识别连接已中断，请重新开始录音。');
                  return;
                }
                if (event.kind === 'ended') {
                  await end(stream);
                  return;
                }
                if (stream.events.length >= 255) {
                  await end(stream, '转写接收不及时，录音已停止，请核对原始录音。');
                  return;
                }
                if (typeof event.text !== 'string') {
                  await end(stream, '语音识别返回了无效结果，请核对原始录音。');
                  return;
                }
                stream.events.push({ type: event.kind, text: event.text });
              }
              await end(stream);
            } catch {
              await end(stream, '语音识别连接已中断，请重新开始录音。');
            }
          })();
          return { streamId };
        }
        const { streamId } = parsed.data as { streamId: string };
        const stream = await owned(streamId);
        if (operation === 'speech.poll') {
          const events = stream.events.splice(0);
          if (
            stream.ended &&
            !events.some((event) => event.type === 'ended' || event.type === 'error')
          )
            events.push({ type: 'ended' });
          return { events };
        }
        if (operation === 'speech.close') {
          await remove(streamId, stream);
          return { closed: true };
        }
        if (stream.ended) throw new AsrError('asr_unavailable', '语音连接已关闭。');
        if (operation === 'speech.send') {
          if (stream.stopping || stream.pendingWrites >= 32)
            throw new AsrError('asr_unavailable', '语音发送不及时，请重新开始录音。');
          const pcm = decodeBase64Text(mobileSpeechPayloads['speech.send'].parse(raw).pcmBase64);
          if (!pcm.length || pcm.length > 65536 || pcm.length % 2)
            throw new AsrError('asr_invalid', '录音帧格式无效。');
          stream.pendingWrites += 1;
          stream.touchedAt = Date.now();
          const write = stream.writes.then(() => stream.client.sendAudio(pcm));
          stream.writes = write
            .catch(() => end(stream, '语音识别连接已中断，请重新开始录音。'))
            .finally(() => {
              stream.pendingWrites -= 1;
            });
          await write;
          return { accepted: true };
        }
        if (operation === 'speech.finish') {
          stream.stopping = true;
          await stream.writes;
          await stream.client.finish();
          return { accepted: true };
        }
        throw new AsrError('asr_invalid', '不支持的语音操作。');
      } catch (error) {
        if (error instanceof AsrError)
          return {
            ok: false,
            status: error.code === 'asr_invalid' ? 400 : 503,
            code: error.code,
            message: error.message
          };
        return {
          ok: false,
          status: 503,
          code: 'asr_unavailable',
          message: '语音服务暂不可用，请稍后重试。'
        };
      }
    };
    if (operation !== 'speech.open') entries.set(operation, handler);
    else
      entries.set(
        operation,
        (raw) =>
          new Promise((resolve) => {
            let abandoned = false;
            let settled = false;
            const cancel = () => {
              if (settled) return;
              abandoned = true;
              settled = true;
              clearTimeout(timer);
              cancelOpenRequests.delete(cancel);
              resolve({
                ok: false,
                status: 503,
                code: 'asr_unavailable',
                message: '语音服务连接超时或已关闭，请重试。'
              });
            };
            // Settle before the renderer bridge deadline. A late provider still belongs
            // to this owner and is closed; it must never become an unreachable stream.
            const timer = setTimeout(cancel, 12_000);
            timer.unref?.();
            cancelOpenRequests.add(cancel);
            void Promise.resolve()
              .then(() => handler(raw))
              .then(async (result) => {
                if (abandoned) {
                  if (
                    result &&
                    typeof result === 'object' &&
                    'streamId' in result &&
                    typeof result.streamId === 'string'
                  ) {
                    const stream = streams.get(result.streamId);
                    if (stream) await remove(result.streamId, stream);
                  }
                  return;
                }
                settled = true;
                clearTimeout(timer);
                cancelOpenRequests.delete(cancel);
                resolve(result);
              })
              .catch(() => cancel());
          })
      );
  }
  // The limits are this device's: one streaming provider over a secure socket.
  const host: NonNullable<AsrPreferenceRouteContext['host']> = {
    availableProviders: ['openai_compatible'],
    availableModes: ['stream'],
    admit(input) {
      if (input.mode !== 'stream') throw new AsrError('asr_invalid', '此设备支持流式语音识别。');
      if (input.provider && input.provider !== 'openai_compatible')
        throw new AsrError(
          'asr_invalid',
          '此设备暂不支持该个人语音服务，请选择已授权的转写模型或 OpenAI 兼容服务。'
        );
      if (!input.providerConfig?.['baseUrl']) return;
      let url: URL;
      try {
        url = new URL(input.providerConfig['baseUrl']);
      } catch {
        throw new AsrError('asr_invalid', '个人语音服务需要安全的 WSS 地址。');
      }
      if (url.protocol !== 'wss:' || url.username || url.password)
        throw new AsrError('asr_invalid', '个人语音服务需要安全的 WSS 地址。');
    }
  };
  for (const route of asrPreferenceRoutes)
    entries.set(
      route.operation,
      trustedRouteEntry<AsrPreferenceRouteContext>(route, {
        payload: {
          safeParse: (raw) => mobileSpeechPayloads[route.operation].safeParse(raw ?? {})
        },
        invalid: refused(new RouteError(400, 'asr_request_invalid', '语音配置格式无效。')),
        failure: (error) => refused(asrRefusal(error)),
        async context() {
          try {
            const { tenantId, userId } = await actor();
            const service = await personalService();
            const current = await actor();
            if (current.tenantId !== tenantId || current.userId !== userId)
              throw new AsrError('asr_unavailable', '语音连接的账号已变化。');
            return { tenantId, userId, service, host };
          } catch (error) {
            throw asrRefusal(error);
          }
        }
      })
    );

  return {
    entries,
    async dispose() {
      disposed = true;
      for (const cancel of cancelOpenRequests) cancel();
      if (expiry !== undefined) clearTimeout(expiry);
      await pending?.catch(() => undefined);
      await Promise.allSettled([...streams.values()].map((stream) => end(stream)));
      streams.clear();
    }
  };
}
