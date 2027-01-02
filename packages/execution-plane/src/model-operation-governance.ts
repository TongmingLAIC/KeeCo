import { channel } from 'node:diagnostics_channel';
import { currentModelInvocationOrigin } from '@keeco/agent-runtime';
import {
  GoalModelBudgetError,
  reserveInference,
  requiresTokenBound,
  revalidateInferenceGrant,
  type GoalModelBudgetResolver
} from './goal-model-budget.js';
import { newEntityId } from '@keeco/ids';
import { estimateNativeUnitUsage, lookupProtocol } from '@keeco/model-adapters';
import type { ModelUnitUsage } from '@keeco/contracts/model-usage';
import {
  createNativeModelCall,
  summarizeModelRequest,
  createModelProviderFetch,
  type GatewayTraceRecord,
  type TraceSink
} from '@keeco/model-gateway';
import type { QuotaGuard } from '@keeco/quota';
import { MonthlyBudgetError, type TokenUsage, type UsageMeter } from '@keeco/usage';
import {
  createSpendCappedRecorder,
  enforceSpendGate,
  enforceTpmGate
} from './model-governance-hooks.js';
import type { ModelGenerateRequest } from '@keeco/agent-protocol';
import {
  reserveProviderBudget,
  reserveProviderUnitBudget,
  boundNativeProviderRequest
} from './provider-budget.js';

const attempts = channel('keeco.model.attempt');
const transport = channel('keeco.model.transport');

/** Media and embedding operations share the language gateway's authorization and accounting. */
export type GovernedNativeOptions = Parameters<typeof createNativeModelCall>[0] & {
  generation?: ModelGenerateRequest;
  goalBudget?: GoalModelBudgetResolver;
  quotaGuard: QuotaGuard;
  usageMeter: UsageMeter | null;
  traceSink: TraceSink | null;
  onError?: (message: string) => void;
};
export function createGovernedNativeModelCall(
  options: GovernedNativeOptions
): ReturnType<typeof createNativeModelCall> {
  return createNativeModelCall({
    ...options,
    fetchMedia: options.fetchMedia ?? createModelProviderFetch({ allowPrivate: false }),
    fetchImpl:
      options.fetchImpl ??
      createModelProviderFetch({
        allowPrivate: options.policy.personalModelOrigin === 'local-personal'
      }),
    onStart: createNativeModelLifecycle(options)
  });
}

/** Durable callers persist these IDs before admission; replay reuses the same ledger holds. */
export function createNativeModelLifecycle(
  options: GovernedNativeOptions & {
    durable?: {
      eventId: string;
      reservationId: string;
      startedAt: string;
      resuming: boolean;
      settling?: boolean;
    };
  }
): NonNullable<Parameters<typeof createNativeModelCall>[0]['onStart']> {
  const report = (message: string) => {
    options.onError?.(message);
    if (options.durable) throw new Error('video_accounting_retry_required');
  };
  return async (binding, principal, request, context) => {
    // Raw plugin requests enter below the generation wrapper. Capture the current
    // trusted dispatch here, not when the shared client is constructed.
    const origin =
      !options.generation && !options.durable ? currentModelInvocationOrigin() : undefined;
    const invocation = options.generation?.invocation ?? origin;
    let estimatedMeasurements = estimateNativeUnitUsage(request);
    const role = lookupProtocol(request.protocol)?.role;
    const configured = (
      binding.model.pricing?.inferencePricing as
        Record<string, { unit?: string; reserveQuantity?: string | number }> | undefined
    )?.[request.protocol];
    if (role && role !== 'language' && role !== 'embeddings') {
      if (configured?.unit === 'token') estimatedMeasurements = undefined;
      else if (configured?.unit === 'request')
        estimatedMeasurements = [{ unit: 'request', quantity: '1' }];
      else if (
        !estimatedMeasurements &&
        configured?.reserveQuantity &&
        ['audio_second', 'search_unit'].includes(configured.unit ?? '')
      ) {
        const unit: ModelUnitUsage['unit'] =
          configured.unit === 'audio_second' ? 'audio-second' : 'search-unit';
        estimatedMeasurements = [{ unit, quantity: String(configured.reserveQuantity) }];
      }
    }
    const infer =
      origin &&
      request.operation !== 'count_tokens' &&
      (role === 'language' || role === 'embeddings');
    if (
      infer &&
      (!options.goalBudget ||
        !options.quotaGuard.reservations ||
        origin.principal.tenantId !== principal.tenantId ||
        origin.principal.subjectKind !== 'user' ||
        origin.principal.subjectId !== principal.userId)
    )
      throw new GoalModelBudgetError('goal_token_budget_invalid');
    const grant = infer ? await options.goalBudget!(origin) : null;
    const bounded = grant && origin ? requiresTokenBound(grant, origin) : false;
    const bounds =
      estimatedMeasurements && !bounded
        ? undefined
        : boundNativeProviderRequest(binding, request, bounded);
    if (
      !options.durable?.resuming &&
      binding.provider.rpmLimit !== null &&
      binding.provider.rpmLimit >= 1
    )
      await options.quotaGuard.enforceRequest({
        tenantId: binding.model.tenantId,
        subject: `provider:${binding.provider.id}:rpm`,
        limit: binding.provider.rpmLimit,
        windowMs: 60_000
      });
    if (!options.durable?.resuming)
      await enforceTpmGate(options.quotaGuard, binding, options.onError);
    if (!options.durable?.resuming)
      await enforceSpendGate(options.quotaGuard, binding, options.onError);
    const requestId = context.attemptId;
    if (attempts.hasSubscribers && !options.durable?.settling)
      attempts.publish({
        attemptId: requestId,
        logicalRequestId: context.logicalRequestId,
        routeId: binding.route.id,
        runId: invocation?.runId,
        sessionId: invocation?.sessionId ?? options.generation?.diagnosticSessionId,
        purpose: options.generation?.diagnosticPurpose,
        ...(invocation && !options.generation?.diagnosticPurpose
          ? { parentCallId: invocation.callId, callId: context.logicalRequestId }
          : { callId: invocation?.callId ?? options.generation?.auditRequestId })
      });
    const event = {
      id: options.durable?.eventId ?? newEntityId(),
      tenantId: binding.model.tenantId,
      subjectUserId: binding.resourcePrincipal?.userId ?? principal.userId,
      requestId,
      logicalRequestId: context.logicalRequestId,
      attemptIndex: context.attempt,
      modelCatalogId: binding.model.id,
      modelId: binding.model.modelId,
      routeId: binding.route.id,
      providerId: binding.provider.id,
      protocol: binding.route.protocol
    };
    const startedAt = new Date(options.durable?.startedAt ?? Date.now());
    const base: GatewayTraceRecord = {
      requestId,
      traceId: invocation?.runId ?? context.logicalRequestId,
      tenantId: principal.tenantId,
      userId: principal.userId,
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
      protocol: binding.route.protocol,
      streaming:
        request.operation === 'stream' ||
        (!(request.body instanceof FormData) && request.body['stream'] === true),
      callerType: invocation ? 'platform' : 'gateway',
      agentId: invocation?.agentId ?? null,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      latencyMs: 0,
      firstChunkLatencyMs: 0,
      requestSummary: {
        ...(invocation
          ? {
              invocation: {
                runId: invocation.runId,
                callId: invocation.callId,
                attemptId: invocation.attemptId,
                bindingDigest: invocation.bindingDigest,
                agentReleaseId: invocation.agentReleaseId
              }
            }
          : {}),
        ...(options.generation ? summarizeModelRequest(options.generation) : {}),
        logicalRequestId: context.logicalRequestId,
        attempt: context.attempt,
        ingressProtocol: context.ingressProtocol,
        routingStrategy: context.routingStrategy,
        protocol: binding.route.protocol,
        ...(request.protocol === 'model.extension' && !(request.body instanceof FormData)
          ? { operation: request.body['operation'], operationVersion: request.body['version'] }
          : { operation: request.operation ?? 'inference' }),
        encoding: request.body instanceof FormData ? 'multipart' : 'json'
      },
      responseSummary: {},
      stageEvents: [],
      spans: [],
      startedAt,
      completedAt: null
    };
    const trace = async (record: GatewayTraceRecord) => {
      try {
        await options.traceSink?.write(record);
      } catch {
        report('原生模型追踪写入失败');
      }
    };
    if (!options.durable?.resuming) await trace(base);
    let settlement: Awaited<ReturnType<typeof reserveProviderBudget>> | undefined;
    const inferenceSettlements: ((
      usage: TokenUsage | null,
      dispatched?: boolean
    ) => Promise<void>)[] = [];
    let unitSettlement: Awaited<ReturnType<typeof reserveProviderUnitBudget>> | undefined;
    let reserved = false;
    return {
      ...(transport.hasSubscribers
        ? {
            observeTransport:
              (send: typeof fetch): typeof fetch =>
              (url, init) =>
                transport.runStores({ attemptId: requestId }, () => send(url, init))
          }
        : {}),
      beforeDispatch: async () => {
        if (grant && origin) {
          request.signal?.throwIfAborted();
          await revalidateInferenceGrant(options.goalBudget!, origin, grant);
          inferenceSettlements.push(
            await reserveInference(
              options.quotaGuard.reservations!,
              grant,
              requestId,
              (bounds?.input ?? 0) + (bounds?.output ?? 0),
              bounds?.output ?? 0,
              {
                protocol: binding.route.protocol,
                providerKey: binding.provider.providerKey,
                pricing: binding.model.pricing
              },
              true
            )
          );
        }
        if (options.generation && request.operation !== 'count_tokens') {
          const current = { ...options.generation };
          // Provider counts cannot fund another route's token reservation.
          if (current.contextBudget?.capacity.routeId !== binding.route.id)
            delete current.contextBudget;
          await current.beforeInferenceDispatch?.(current, request.signal, {
            requestId,
            protocol: binding.route.protocol,
            providerKey: binding.provider.providerKey,
            pricing: binding.model.pricing,
            contextLength: binding.model.contextLength,
            onSettlement: (settle) => inferenceSettlements.push(settle)
          });
        }
        if (request.operation !== 'count_tokens') {
          if (estimatedMeasurements)
            unitSettlement ??= await reserveProviderUnitBudget(
              options.quotaGuard,
              binding,
              estimatedMeasurements,
              requestId,
              options.durable?.reservationId,
              options.durable?.settling
            );
          else
            settlement ??= await reserveProviderBudget(
              options.quotaGuard,
              binding,
              undefined,
              bounds,
              requestId
            );
        }
        if (options.durable?.settling) {
          reserved = Boolean(options.usageMeter?.reconciliation);
          return;
        }
        if (
          !options.usageMeter ||
          request.operation === 'count_tokens' ||
          binding.provider.ownerUserId != null
        )
          return;
        // Multipart/media estimates require their own unit pricing. Do not
        // silently treat media bytes as language tokens.
        reserved = await options.usageMeter
          .reserve({
            ...(options.usageMeter.reconciliation
              ? {
                  reconciliation: {
                    event,
                    providerTenantId: binding.provider.tenantId,
                    upstreamModel: binding.route.upstreamModelId
                  }
                }
              : {}),
            tenantId: binding.model.tenantId,
            subjectUserId: binding.resourcePrincipal?.userId ?? principal.userId,
            requestId,
            modelCatalogId: binding.model.id,
            pricing: binding.model.pricing
              ? { ...binding.model.pricing, providerKey: binding.provider.providerKey }
              : null,
            ...(estimatedMeasurements ? { estimatedMeasurements } : {}),
            protocol: request.protocol,
            estimatedTokens:
              role === 'embeddings' && request.protocol !== 'openai.embeddings'
                ? binding.model.contextLength && !(request.body instanceof FormData)
                  ? binding.model.contextLength *
                    (Array.isArray(request.body['requests'] ?? request.body['input'])
                      ? ((request.body['requests'] ?? request.body['input']) as unknown[]).length
                      : 1)
                  : null
                : configured?.unit === 'token' && role !== 'language' && role !== 'embeddings'
                  ? Number.isSafeInteger(Number(configured.reserveQuantity)) &&
                    Number(configured.reserveQuantity) > 0
                    ? Number(configured.reserveQuantity)
                    : null
                  : request.body instanceof FormData ||
                      ![
                        'openai.chat',
                        'openai.responses',
                        'anthropic.messages',
                        'gemini.generate_content',
                        'ark.chat',
                        'openai.embeddings'
                      ].includes(request.protocol)
                    ? null
                    : Math.max(
                        1,
                        Math.ceil(Buffer.byteLength(JSON.stringify(request.body), 'utf8') / 4)
                      )
          })
          .catch((error) => {
            if (error instanceof MonthlyBudgetError) error.publicDetails = { requestId };
            throw error;
          });
      },
      beforeSend: async () => {
        if (reserved)
          await options.usageMeter?.reconciliation?.markDispatched(event.tenantId, requestId);
      },
      onResponse: async (upstreamRequestId) => {
        if (reserved)
          await options.usageMeter?.reconciliation
            ?.observeResponse(event.tenantId, requestId, upstreamRequestId)
            .catch(() =>
              report(
                `native_response_identity_write_failed requestId=${requestId}（原生响应身份写入失败）`
              )
            );
      },
      settle: async (receipt) => {
        await unitSettlement?.(
          receipt.dispatched === false
            ? (estimatedMeasurements?.map((value) => ({ ...value, quantity: '0' })) ?? null)
            : (receipt.measurements ?? null)
        ).catch(() => report('原生单元预算结算未确认'));
        if (reserved && receipt.upstreamRequestId)
          await options.usageMeter?.reconciliation
            ?.observeResponse(event.tenantId, requestId, receipt.upstreamRequestId)
            .catch(() =>
              report(
                `native_response_identity_write_failed requestId=${requestId}（原生响应身份写入失败）`
              )
            );
        const billableUsage =
          receipt.dispatched === false
            ? { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
            : (receipt.usage ?? null);
        for (const finish of inferenceSettlements) {
          await finish(billableUsage, receipt.dispatched !== false).catch((error) =>
            report(`推理预算结算未确认：${String(error)}`)
          );
        }
        await settlement?.(billableUsage).catch((error) =>
          report(`提供方预算结算未确认：${String(error)}`)
        );
        const usage = receipt.usage ?? { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
        const reported =
          configured?.unit === 'token'
            ? Boolean(receipt.usage)
            : estimatedMeasurements
              ? estimatedMeasurements.every((expected) =>
                  receipt.measurements?.some((actual) => actual.unit === expected.unit)
                )
              : Boolean(receipt.usage || receipt.measurements?.length);
        const errorCode =
          receipt.errorCode ??
          (reported || request.operation === 'count_tokens' ? null : 'usage_unavailable');
        if (options.usageMeter && request.operation !== 'count_tokens') {
          const recoveryReceipt = {
            ...event,
            status: receipt.status,
            errorCode:
              receipt.dispatched === false
                ? 'admission_refused'
                : reported
                  ? errorCode
                  : 'usage_unavailable',
            usage,
            ...(receipt.measurements ? { measurements: receipt.measurements } : {})
          };
          if (reserved)
            await options.usageMeter
              .saveRecoveryReceipt(recoveryReceipt)
              .catch(() =>
                report(
                  `native_recovery_receipt_write_failed requestId=${requestId}（原生恢复回执写入失败）`
                )
              );
          try {
            await createSpendCappedRecorder(
              options.usageMeter,
              options.quotaGuard,
              binding,
              options.onError,
              options.durable ? { pricing: binding.model.pricing } : undefined
            ).record(recoveryReceipt);
          } catch {
            report('原生模型用量写入失败');
          }
        }
        if (
          request.operation !== 'count_tokens' &&
          receipt.usage &&
          binding.provider.tpmLimit &&
          usage.totalTokens > 0
        ) {
          try {
            await options.quotaGuard.checkRequest({
              tenantId: binding.model.tenantId,
              subject: `provider:${binding.provider.id}:tpm`,
              limit: binding.provider.tpmLimit,
              windowMs: 60_000,
              amount: usage.totalTokens
            });
          } catch {
            report('原生模型 token 记账失败');
          }
        }
        const first = options.firstDeltaAt;
        const latency = (at?: number) =>
          at === undefined ? null : Math.max(0, at - startedAt.getTime());
        await trace({
          ...base,
          ...usage,
          firstChunkLatencyMs: latency(first?.chunk) ?? 0,
          status: receipt.status,
          statusCode: receipt.statusCode,
          errorReason: errorCode,
          completedAt: new Date(),
          latencyMs: Date.now() - startedAt.getTime(),
          responseSummary: {
            ...(first?.chunk !== undefined
              ? {
                  timing: {
                    firstChunkLatencyMs: latency(first.chunk),
                    firstReasoningLatencyMs: latency(first.reasoning),
                    firstTextLatencyMs: latency(first.text),
                    firstToolCallLatencyMs: latency(first.tool)
                  }
                }
              : {}),
            usageReported: reported,
            measurements: receipt.measurements ?? null,
            receivedBytes: receipt.receivedBytes,
            dispatched: receipt.dispatched !== false,
            upstreamRequestId: receipt.upstreamRequestId ?? null
          }
        });
      }
    };
  };
}
