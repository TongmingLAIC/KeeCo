import { boundGatewayTtsProtocol } from './gateway-tts.js';
import type { EnterpriseSpeechBinding } from './enterprise-speech-binding.js';
import { SpeechUsage } from './speech-usage.js';
import type { UsageMeter } from '@keeco/usage';
import type { AssetText } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { guardSpeechStream } from '@keeco/asr/portable';
import type { QuotaGuard } from '@keeco/quota';
import type { TraceSink, GatewayTraceRecord } from '@keeco/model-gateway';
import {
  connectionModelServiceRoute,
  modelServiceBinding
} from '@keeco/contracts/omniroute/model-service-setup';
import { dialModelRealtime, openAdapterSpeech } from './model-realtime-socket.js';
import { AsrError, dialAliyunDashScopeAt, type AsrStreamClient } from '@keeco/asr';
import {
  resolveAuthorizedModel,
  readModelContentPolicy,
  type ModelRealtimeDial,
  type ModelCatalogStore,
  type ModelAccessPolicy,
  type ModelPrincipal,
  type ProviderCredentialResolver
} from '@keeco/model-gateway';

export const REALTIME_ASR_PROTOCOL = 'dashscope.asr.realtime';
export interface SpeechModelView {
  modelTypes?: readonly string[];
  modelFeatures?: readonly string[];
  enterpriseBinding?: string;
  modelOrigin?: import('@keeco/contracts').ModelOrigin | undefined;
  i18n?: import('@keeco/contracts').AssetI18n | undefined;
  modelId: string;
  name: AssetText;
  source: AssetText;
  upstreamModelId?: string;
  providerId?: string;
}
export interface SpeechModelResources {
  list(actor: ModelPrincipal): Promise<SpeechModelView[]>;
  open(actor: ModelPrincipal, modelId: string, enterpriseBound?: boolean): Promise<AsrStreamClient>;
}
const unavailable = () =>
  new AsrError('asr_unavailable', '转写模型不可用或授权已失效，请重新选择。');

export { guardSpeechStream } from '@keeco/asr/portable';

/** Authorized TTS routes for the knowledge-subscription voice picker. */
export async function listTtsSpeechModels(
  deps: { store: ModelCatalogStore; policy: ModelAccessPolicy },
  actor: ModelPrincipal
): Promise<Array<{ modelId: string; name: string; source: string; upstreamModelId: string }>> {
  const subjects = (await deps.policy.subjects?.(actor)) ?? [actor];
  const result: Array<{ modelId: string; name: string; source: string; upstreamModelId: string }> =
    [];
  for (const tenantId of new Set(subjects.map((subject) => subject.tenantId))) {
    for (const model of await deps.store.listModels(tenantId, {})) {
      // The protocol is the one the model's route was bound to; it is read, not tried.
      const protocol = await boundGatewayTtsProtocol(deps.store, model);
      if (!protocol) continue;
      try {
        const binding = await resolveAuthorizedModel(
          deps.store,
          deps.policy,
          actor,
          model.id,
          protocol
        );
        result.push({
          modelId: model.id,
          name: model.name ?? model.modelId,
          source: binding.provider.name,
          upstreamModelId: binding.route.upstreamModelId
        });
      } catch {
        /* An unavailable resource cannot remove the person's other choices. */
      }
    }
  }
  return result;
}

/** Catalog and enterprise policy own selection; only this trusted boundary sees credentials. */
export class CatalogSpeechModels implements SpeechModelResources {
  constructor(
    private readonly deps: {
      enterpriseBinding?: Pick<EnterpriseSpeechBinding, 'current'>;
      store: ModelCatalogStore;
      policy: ModelAccessPolicy;
      credentials: ProviderCredentialResolver;
      dial?: typeof dialAliyunDashScopeAt;
      realtimeDial?: ModelRealtimeDial;
      quotaGuard?: Pick<QuotaGuard, 'enforceRequest'>;
      traceSink?: TraceSink;
      usageMeter?: UsageMeter | null;
    }
  ) {}
  async list(actor: ModelPrincipal): Promise<SpeechModelView[]> {
    const subjects = (await this.deps.policy.subjects?.(actor)) ?? [actor];
    const result: SpeechModelView[] = [];
    for (const tenantId of new Set(subjects.map((subject) => subject.tenantId))) {
      const configured = await this.deps.enterpriseBinding?.current(tenantId);
      for (const model of await this.deps.store.listModels(tenantId, {})) {
        try {
          const binding = await resolveAuthorizedModel(
            this.deps.store,
            this.deps.policy,
            actor,
            model.id,
            REALTIME_ASR_PROTOCOL
          );
          if (/8k/i.test(binding.route.upstreamModelId)) continue;
          const enterpriseProvided =
            (await this.deps.policy.isEnterpriseResource?.(model)) === true;
          result.push({
            ...(enterpriseProvided &&
            binding.provider.ownerUserId === null &&
            configured?.model_catalog_id === model.id
              ? { enterpriseBinding: configured.name }
              : {}),
            modelOrigin: enterpriseProvided
              ? 'cloud-enterprise'
              : this.deps.policy.personalModelOrigin,
            modelTypes: [...new Set([...model.modelTypes, 'audio'])],
            modelFeatures: [...new Set([...model.modelFeatures, 'realtime-transcription'])],
            modelId: model.id,
            name: model.name ?? model.modelId,
            i18n: model.i18n,
            source: enterpriseProvided
              ? { zh: '企业授权', en: 'Enterprise access' }
              : binding.provider.name
          });
        } catch {
          /* An unavailable resource cannot remove the person's other choices. */
        }
      }
    }
    return result;
  }
  async open(
    actor: ModelPrincipal,
    modelId: string,
    enterpriseBound?: boolean
  ): Promise<AsrStreamClient> {
    const { store, policy, credentials } = this.deps;
    const binding = await resolveAuthorizedModel(
      store,
      policy,
      actor,
      modelId,
      REALTIME_ASR_PROTOCOL
    );
    const checkBinding = async () => {
      if (!enterpriseBound) return;
      if (
        binding.model.id !== modelId ||
        binding.model.ownerUserId !== null ||
        binding.provider.ownerUserId !== null ||
        (await this.deps.enterpriseBinding?.current(binding.model.tenantId))?.model_catalog_id !==
          modelId
      )
        throw unavailable();
    };
    await checkBinding();
    // Audio time is not token usage. Refuse incompatible capped routes rather than bypassing their bounds.
    const enforceBounds = (provider: typeof binding.provider) => {
      if (provider.tpmLimit || provider.spendLimitMicros)
        throw new AsrError(
          'asr_invalid',
          '此供应商配置了 Token 或金额硬限额，实时语音尚不支持该计费限制，请使用独立语音资源。'
        );
    };
    enforceBounds(binding.provider);
    if (binding.provider.rpmLimit) {
      if (!this.deps.quotaGuard) throw unavailable();
      await this.deps.quotaGuard.enforceRequest({
        tenantId: binding.provider.tenantId,
        subject: `provider:${binding.provider.id}:rpm`,
        limit: binding.provider.rpmLimit,
        windowMs: 60000
      });
    }
    const registered = connectionModelServiceRoute(binding.provider, REALTIME_ASR_PROTOCOL);
    const endpoint = new URL(binding.provider.baseUrl);
    if (endpoint.protocol !== 'https:' && endpoint.protocol !== 'wss:') throw unavailable();
    if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
      throw unavailable();
    endpoint.protocol = 'wss:';
    endpoint.pathname = '/api-ws/v1/inference';
    // The capture contract is 16 kHz; an 8 kHz-only model must not be advertised as compatible.
    if (/8k/i.test(binding.route.upstreamModelId))
      throw new AsrError('asr_invalid', '当前转写输入为 16kHz，请选择兼容的实时模型。');
    const checkPolicy = async (frameBytes = 0) => {
      await checkBinding();
      const rules = await readModelContentPolicy(store, binding.model.tenantId);
      if (rules.dlpEnabled || (registered?.adapter && rules.wafEnabled))
        throw new AsrError(
          'asr_invalid',
          '此转写资源启用了内容检查，实时音频暂不支持该检查，已停止向模型发送。'
        );
      if (rules.maxBodyBytes && frameBytes > rules.maxBodyBytes) throw unavailable();
    };
    const validate = async () => {
      await checkPolicy();
      const [model, route, provider] = await Promise.all([
        store.getModel(binding.model.tenantId, binding.model.id),
        store.getRoute(binding.model.tenantId, binding.route.id),
        store.getProvider(binding.provider.tenantId, binding.provider.id)
      ]);
      if (
        !model ||
        model.status !== 'enabled' ||
        !(await policy.canUse(actor, model)) ||
        model.ownerUserId !== binding.model.ownerUserId ||
        !route ||
        route.status !== 'enabled' ||
        route.modelCatalogId !== model.id ||
        route.providerId !== binding.provider.id ||
        route.protocol !== REALTIME_ASR_PROTOCOL ||
        !provider ||
        provider.status !== 'active' ||
        provider.ownerUserId !== binding.provider.ownerUserId ||
        provider.credentialRef !== binding.provider.credentialRef ||
        (provider.modelService && modelServiceBinding(provider)?.state !== 'registered') ||
        provider.modelService?.digest !== binding.provider.modelService?.digest ||
        provider.baseUrl !== binding.provider.baseUrl
      )
        throw unavailable();
      enforceBounds(provider);
      if (provider.rpmLimit !== binding.provider.rpmLimit) throw unavailable();
    };
    const requestId = newEntityId();
    const startedAt = new Date();
    let bytes = 0;
    let attemptedBytes = 0;
    let providerSeconds: number | undefined;
    let complete = false;
    let failed = false;
    let failureCode: string | null = null;
    const providerDirect = binding.provider.ownerUserId !== null;
    const usage = new SpeechUsage({
      meter: this.deps.usageMeter ?? null,
      event: {
        id: newEntityId(),
        requestId,
        tenantId: binding.model.tenantId,
        subjectUserId: binding.resourcePrincipal?.userId ?? actor.userId,
        modelCatalogId: binding.model.id,
        modelId: binding.model.modelId,
        routeId: binding.route.id,
        providerId: binding.provider.id,
        protocol: REALTIME_ASR_PROTOCOL
      },
      pricing: binding.model.pricing ?? null,
      providerTenantId: binding.provider.tenantId,
      upstreamModel: binding.route.upstreamModelId,
      providerDirect
    });
    const trace: GatewayTraceRecord = {
      requestId,
      traceId: requestId,
      tenantId: binding.model.tenantId,
      userId: binding.resourcePrincipal?.userId ?? actor.userId,
      status: 'started',
      stage: 'provider',
      statusCode: 0,
      errorReason: null,
      errorMessage: null,
      modelCatalogId: binding.model.id,
      providerId: binding.provider.id,
      platformModel: binding.model.modelId,
      upstreamModel: binding.route.upstreamModelId,
      providerName: binding.provider.name,
      protocol: REALTIME_ASR_PROTOCOL,
      streaming: true,
      callerType: 'gateway',
      agentId: null,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      latencyMs: 0,
      firstChunkLatencyMs: 0,
      requestSummary: { operation: 'realtime-transcription', sampleRate: 16000, channels: 1 },
      responseSummary: {},
      stageEvents: [],
      spans: [],
      startedAt,
      completedAt: null
    };
    await this.deps.traceSink?.write(trace);
    let settled: Promise<void> | undefined;
    const settle = () =>
      (settled ??= (async () => {
        const receipt = await usage.settle({
          complete,
          failed,
          attemptedBytes,
          ...(providerSeconds !== undefined ? { providerSeconds } : {})
        });
        await this.deps.traceSink?.write({
          ...trace,
          status: failed ? 'failed' : complete ? 'succeeded' : 'cancelled',
          errorReason:
            failureCode ??
            (attemptedBytes > 0 && (!complete || providerSeconds === undefined)
              ? 'usage_unavailable'
              : !providerDirect && receipt?.costMicros == null
                ? 'audio_cost_unavailable'
                : null),
          responseSummary: {
            audioBytes: bytes,
            audioSeconds: bytes / 32000,
            billedAudioSeconds: complete ? (providerSeconds ?? null) : null,
            providerDirect,
            costAvailable: receipt?.costMicros != null,
            costMicros: receipt?.costMicros ?? null,
            currency: receipt?.currency ?? null
          },
          latencyMs: Date.now() - startedAt.getTime(),
          completedAt: new Date()
        });
      })());
    try {
      return await guardSpeechStream(
        async () => {
          await usage.prepare();
          const client = await (
            registered?.adapter
              ? openAdapterSpeech({
                  actor,
                  binding,
                  store,
                  policy,
                  credentials,
                  authorize: checkPolicy,
                  dial: this.deps.realtimeDial ?? dialModelRealtime
                })
              : (this.deps.dial ?? dialAliyunDashScopeAt)(
                  {
                    apiKey: credentials.resolve(binding.provider),
                    model: binding.route.upstreamModelId
                  },
                  endpoint.href
                )
          ).catch(() => {
            throw new AsrError('asr_upstream_unavailable', '语音识别上游连接失败。');
          });
          try {
            await usage.observeResponse(client.upstreamRequestId);
          } catch (cause) {
            await client.close();
            throw cause;
          }
          return {
            async sendAudio(pcm) {
              if (pcm.byteLength % 2 !== 0) throw new AsrError('asr_invalid', '录音数据格式无效。');
              await usage.beforeSend(attemptedBytes + pcm.byteLength);
              attemptedBytes += pcm.byteLength;
              await client.sendAudio(pcm);
              bytes += pcm.byteLength;
            },
            finish: () => client.finish(),
            async *events() {
              for await (const event of client.events()) {
                if (event.kind === 'usage') {
                  if (
                    event.audioSeconds !== undefined &&
                    Number.isSafeInteger(event.audioSeconds) &&
                    event.audioSeconds >= 0 &&
                    event.audioSeconds <= Math.ceil(attemptedBytes / 32000)
                  )
                    providerSeconds = Math.max(providerSeconds ?? 0, event.audioSeconds);
                  continue;
                }
                if (event.kind === 'ended') complete = true;
                if (event.kind === 'error') {
                  failed = true;
                  failureCode =
                    event.cause instanceof AsrError ? event.cause.code : 'asr_upstream_unavailable';
                }
                yield event;
              }
            },
            async close() {
              try {
                await client.close();
              } finally {
                await settle();
              }
            }
          };
        },
        async () => {
          try {
            await validate();
            await usage.validate();
          } catch (error) {
            failed = true;
            failureCode = error instanceof AsrError ? error.code : 'asr_unavailable';
            throw error;
          }
        }
      );
    } catch (error) {
      failed = true;
      failureCode = error instanceof AsrError ? error.code : 'asr_unavailable';
      await settle();
      throw error;
    }
  }
}
