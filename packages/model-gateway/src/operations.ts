import type { NativeModelCall, NativeModelRequest, NativeModelResult } from '@keeco/agent-protocol';
import { newEntityId } from '@keeco/ids';
import {
  applyOutputAllowance,
  DEFAULT_TIMEOUT_MS,
  executeNativeModel,
  lookupProtocol,
  validateEmbeddingInput,
  validateEmbeddingResponse,
  resolveEmbeddingMedia,
  ProviderParameterRefusalError,
  ProviderHttpError,
  ProviderOutputLimitError,
  isLanguageProtocol,
  resolveAnthropicRequestLimit,
  retriesParameterRefusal,
  routeWire,
  translateProtocolRequest,
  translateProtocolResult,
  type NativeReceipt
} from '@keeco/model-adapters';
import type { ModelCatalogStore } from './catalog/port.js';
import type { ProviderCredentialResolver } from './credentials.js';
import { currentProviderOrFail, type ModelAccessPolicy, type ModelPrincipal } from './resolver.js';
import {
  resolveNativeBinding,
  validateNativeBinding,
  type AuthorizedNativeBinding
} from './native-binding.js';
import {
  checkModelContent,
  nativeContentChannels,
  nativeContentText,
  opaqueModelMedia,
  readModelContentPolicy,
  readPolicyResponse
} from './model-content-policy.js';
import { CatalogError } from './catalog/types.js';
import {
  NativeRouteScheduler,
  nativeRouteCandidates,
  readProtocolRouteGraph,
  type NativeAttemptContext,
  type ProtocolRouteGraphReader
} from './protocol-routing.js';
import { observedOutputLimit } from './output-limits.js';
import { readProviderMedia } from './media-read.js';

export interface NativeModelCallDeps {
  /** Host-controlled per-attempt transport window. The caller signal can cancel earlier. */
  timeoutMs?: number;
  /** Trusted logical identity from a durable execution attempt, never a provider request field. */
  logicalRequestId?: string;
  scheduler?: NativeRouteScheduler;
  /** Structured generation can reuse a ceiling explicitly reported by this upstream. */
  reuseOutputLimits?: boolean;
  structuredGeneration?: boolean;
  store: ModelCatalogStore;
  policy: ModelAccessPolicy;
  credentials: ProviderCredentialResolver;
  fetchImpl?: typeof fetch;
  /** Public uncredentialed media transport, separate from trusted private provider connections. */
  fetchMedia?: typeof fetch;
  graphs?: ProtocolRouteGraphReader;
  /** A structured facade holds successful receipts until decoding and output storage complete. */
  deferSuccess?: (
    receipt: NativeReceipt,
    commit: (receipt: NativeReceipt) => Promise<void>
  ) => void;
  /** Trusted facade may pin provider-scoped media or a verified token-count proof. */
  acceptsRoute?: (binding: AuthorizedNativeBinding) => boolean;
  /** Compiled by the trusted parameter-profile facade; never populated from native client headers. */
  wireOptions?: { headers: Record<string, string>; query: Record<string, string> };
  /** A lifecycle exists; the structured facade need not emit a separate admission refusal. */
  onAttempt?: () => void;
  onStart?: (
    binding: AuthorizedNativeBinding,
    principal: ModelPrincipal,
    request: NativeModelRequest,
    context: NativeAttemptContext
  ) => Promise<{
    beforeDispatch?(): Promise<void>;
    beforeSend?(): Promise<void>;
    onResponse?(upstreamRequestId: string): Promise<void>;
    settle(receipt: NativeReceipt): Promise<void>;
  }>;
}

/** The same catalog/grant/credential authority as language dispatch, selected by operation. */
export function createNativeModelCall(deps: NativeModelCallDeps): NativeModelCall {
  const scheduler = deps.scheduler ?? new NativeRouteScheduler();
  const graphs =
    deps.graphs ??
    (deps.store.getProtocolRouteGraph
      ? {
          get: (tenantId: string, modelId: string) =>
            deps.store.getProtocolRouteGraph!(tenantId, modelId)
        }
      : undefined);
  return async (input) => {
    const protocol = lookupProtocol(input.request.protocol);
    const embedding = protocol?.role === 'embeddings';
    if (
      !protocol?.operations.some((item) => item.name === (input.request.operation ?? 'inference'))
    )
      throw new ProviderHttpError(
        'provider_unsupported_protocol',
        400,
        'Unsupported model operation'
      );
    if (embedding) {
      if (input.request.body instanceof FormData)
        throw new ProviderHttpError(
          'provider_unsupported_protocol',
          400,
          'Embedding requires JSON input'
        );
      validateEmbeddingInput(input.request.body);
    }
    const principal = {
      tenantId: input.tenantId,
      userId: input.userId,
      ...(input.accountAuthentication ? { accountAuthentication: input.accountAuthentication } : {})
    };
    const selected = await resolveNativeBinding(
      deps.store,
      deps.policy,
      principal,
      input.modelIdentifier,
      protocol.id,
      Boolean(graphs) && isLanguageProtocol(protocol.id)
    );
    if (
      input.request.protocol === 'multimodal.embeddings' &&
      !(input.request.body instanceof FormData)
    ) {
      const policy = await readModelContentPolicy(deps.store, selected.model.tenantId);
      if (policy.dlpEnabled && opaqueModelMedia(input.request.body))
        throw new ProviderHttpError(
          'model_dlp_transport_unsupported',
          403,
          'Text content policy cannot inspect embedding media'
        );
      checkModelContent(policy, input.request.body, 'input');
      const body = await resolveEmbeddingMedia(
        input.request.body,
        deps.fetchMedia
          ? async (url, limit) => {
              await validateNativeBinding(deps.store, deps.policy, principal, selected);
              await input.request.validateInput?.(input.request.signal);
              return readProviderMedia(deps.fetchMedia!, url, limit, input.request.signal);
            }
          : undefined
      );
      input = { ...input, request: { ...input.request, body } };
    }
    const graph = await readProtocolRouteGraph(graphs, selected);
    const graphSnapshot = JSON.stringify(graph);
    const candidates = scheduler.order(
      (await nativeRouteCandidates(deps.store, selected, input.request, graph)).filter(
        (binding) => deps.acceptsRoute?.(binding) ?? true
      ),
      graph
    );
    const logicalRequestId = deps.logicalRequestId ?? newEntityId();
    const limit = Math.min(candidates.length, graph?.routing?.maxAttempts ?? 1);
    let transmission = 0;
    let correctedOutputLimit = false;
    for (let attempt = 0; attempt < limit; attempt++) {
      const binding = candidates[attempt]!;
      input.request.signal?.throwIfAborted();
      const translatedRequest = translateProtocolRequest(
        input.request,
        binding.route.protocol,
        binding.route.upstreamModelId
      );
      const translated = translatedRequest !== input.request;
      let wire = translatedRequest;
      const ceiling = deps.reuseOutputLimits
        ? observedOutputLimit(deps.store, binding, principal)
        : undefined;
      const send = () =>
        execute(binding, wire, translated, {
          logicalRequestId,
          attemptId: newEntityId(),
          attempt: ++transmission,
          ingressProtocol: input.request.protocol,
          routingStrategy: graph?.routing?.strategy ?? 'priority'
        });
      try {
        if (
          isLanguageProtocol(wire.protocol) &&
          (wire.operation === undefined || ['inference', 'stream'].includes(wire.operation)) &&
          !(wire.body instanceof FormData)
        ) {
          let capacity = binding.model.maxOutputTokens;
          if (
            wire.protocol === 'anthropic.messages' &&
            wire.body.max_tokens === undefined &&
            capacity === null
          ) {
            await input.request.validateInput?.(wire.signal);
            const provider = await currentRouteProvider(binding);
            capacity = await resolveAnthropicRequestLimit(
              {
                baseUrl: provider.baseUrl,
                model: binding.route.upstreamModelId,
                apiKey: deps.credentials.resolve(provider),
                timeoutMs: deps.timeoutMs ?? DEFAULT_TIMEOUT_MS
              },
              wire.signal,
              deps.fetchImpl
            );
          }
          wire = {
            ...wire,
            body: applyOutputAllowance(wire.protocol, wire.body, {
              capacity,
              outputTokens: routeWire(binding.provider, wire.protocol)?.outputTokens
            })
          };
        }
        wire = ceiling?.apply(wire) ?? wire;
        try {
          return await send();
        } catch (error) {
          // This endpoint intermittently refuses an identical valid Messages request
          // before streaming. Give that refusal one new authorized, metered attempt.
          if (
            error instanceof ProviderParameterRefusalError &&
            deps.structuredGeneration &&
            retriesParameterRefusal(
              routeWire(binding.provider, wire.protocol),
              binding.route.upstreamModelId
            ) &&
            transmission < 8
          )
            return await send();
          // Only a pre-inference field rejection is safe to replay on this same route.
          const body = wire.body;
          if (
            correctedOutputLimit ||
            transmission >= 8 ||
            !(error instanceof ProviderOutputLimitError) ||
            !['openai.chat', 'ark.chat', 'anthropic.messages'].includes(wire.protocol) ||
            body instanceof FormData ||
            typeof body.max_tokens !== 'number' ||
            error.maximum >= body.max_tokens
          )
            throw error;
          correctedOutputLimit = true;
          wire = { ...wire, body: { ...body, max_tokens: error.maximum } };
          const result = await send();
          ceiling?.remember(error.maximum);
          return result;
        }
      } catch (error) {
        if (
          !(error instanceof ProviderHttpError) ||
          error.code !== 'provider_http_error' ||
          !(graph?.routing?.retryStatuses ?? []).includes(error.status as 429 | 503)
        )
          throw error;
        scheduler.reject(binding, graph?.routing?.cooldownMs ?? 30_000);
        if (attempt + 1 >= limit || transmission >= 8) throw error;
      }
    }
    throw new CatalogError('model_route_unavailable', 503, 'No route is available');

    async function currentRouteProvider(binding: AuthorizedNativeBinding) {
      await validateNativeBinding(
        deps.store,
        deps.policy,
        principal,
        binding,
        graph?.routing?.requiredTags
      );
      if (JSON.stringify(await readProtocolRouteGraph(graphs, binding)) !== graphSnapshot)
        throw new CatalogError(
          'model_revision_drift',
          409,
          'Model routing policy changed before dispatch'
        );
      return currentProviderOrFail(
        (id) => deps.store.getProvider(binding.provider.tenantId, id),
        binding
      );
    }

    async function execute(
      binding: AuthorizedNativeBinding,
      wireRequest: NativeModelRequest,
      translated: boolean,
      context: NativeAttemptContext
    ): Promise<NativeModelResult> {
      let contentPolicy = await readModelContentPolicy(deps.store, binding.model.tenantId);
      const inspectInput = async () => {
        contentPolicy = await readModelContentPolicy(deps.store, binding.model.tenantId);
        if (!contentPolicy.dlpEnabled) return;
        if (
          input.request.body instanceof FormData ||
          opaqueModelMedia(input.request.body) ||
          (!embedding &&
            !isLanguageProtocol(input.request.protocol) &&
            lookupProtocol(input.request.protocol)?.role !== 'rerank')
        )
          throw new ProviderHttpError(
            'model_dlp_transport_unsupported',
            403,
            'Model content policy requires inspectable text input and output'
          );
        checkModelContent(contentPolicy, input.request.body, 'input');
      };
      const provider = await currentProviderOrFail(
        (id) => deps.store.getProvider(binding.provider.tenantId, id),
        binding
      );
      const apiKey = deps.credentials.resolve(provider);
      const started = await deps.onStart?.(binding, principal, wireRequest, context);
      const lifecycle = started
        ? {
            ...started,
            settle: async (receipt: NativeReceipt) => {
              if (
                ['succeeded', 'truncated'].includes(receipt.status) &&
                deps.deferSuccess &&
                wireRequest.operation !== 'count_tokens'
              )
                deps.deferSuccess(receipt, (final) => started.settle(final));
              else await started.settle(receipt);
            }
          }
        : undefined;
      deps.onAttempt?.();
      const validate = async () => {
        const current = await currentRouteProvider(binding);
        if (current.credentialRef !== provider.credentialRef)
          throw new Error('provider_credential_changed');
      };
      let receipt: NativeReceipt | undefined;
      let result = await executeNativeModel({
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        ...(deps.wireOptions ? { wireOptions: deps.wireOptions } : {}),
        binding: {
          protocol: binding.route.protocol,
          model: binding.route.upstreamModelId,
          baseUrl: provider.baseUrl,
          tenantId: provider.tenantId,
          ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
          apiKey
        },
        request: wireRequest,
        beforeDispatch: async () => {
          await validate();
          await input.request.validateInput?.(input.request.signal);
          await lifecycle?.beforeDispatch?.();
          // Scheduling can wait: recheck revocation, ownership, limits and credentials after admission.
          await input.request.validateInput?.(input.request.signal);
          await validate();
          await inspectInput();
        },
        onSettled: (settled) => {
          if (
            (embedding || contentPolicy.dlpEnabled || translated) &&
            ['succeeded', 'truncated'].includes(settled.status)
          ) {
            receipt = settled;
            return Promise.resolve();
          }
          return lifecycle?.settle(settled) ?? Promise.resolve();
        },
        beforeSend: async () => {
          await lifecycle?.beforeSend?.();
          await input.request.validateInput?.(input.request.signal);
          await inspectInput();
          await validate();
        },
        onResponse: async (upstreamRequestId) => {
          await lifecycle?.onResponse?.(upstreamRequestId);
        }
      });
      if (translated) {
        try {
          result = await translateProtocolResult(
            result,
            binding.route.protocol,
            input.request,
            input.modelIdentifier
          );
        } catch (error) {
          if (receipt)
            await lifecycle?.settle({
              ...receipt,
              status: 'failed',
              errorCode:
                error instanceof ProviderHttpError ? error.code : 'provider_invalid_response'
            });
          throw error;
        }
        // Defer the held raw receipt until conversion ends. Usage always comes from upstream bytes.
        if (!embedding && !contentPolicy.dlpEnabled) {
          const reader = result.body.getReader();
          let settled = false;
          const finish = async (status?: NativeReceipt['status'], errorCode?: string) => {
            if (settled) return;
            settled = true;
            if (receipt)
              await lifecycle?.settle({
                ...receipt,
                ...(status ? { status } : {}),
                ...(errorCode ? { errorCode } : {})
              });
          };
          return {
            ...result,
            body: new ReadableStream<Uint8Array>({
              async pull(controller) {
                try {
                  const next = await reader.read();
                  if (next.done) {
                    await finish();
                    reader.releaseLock();
                    controller.close();
                  } else controller.enqueue(next.value);
                } catch (error) {
                  await reader.cancel().catch(() => {});
                  await finish(
                    'failed',
                    error instanceof ProviderHttpError ? error.code : 'provider_invalid_response'
                  );
                  controller.error(error);
                }
              },
              async cancel() {
                try {
                  await reader.cancel();
                } finally {
                  // The structured facade decides whether parser completion or cancellation
                  // caused this close; keep upstream usage until that decision.
                  if (deps.deferSuccess && receipt) await finish();
                  else await finish('cancelled', 'provider_cancelled');
                  reader.releaseLock();
                }
              }
            })
          };
        }
      }
      if (!embedding && !contentPolicy.dlpEnabled) {
        // Translated item-stop events are synthesized during final assembly.
        // Only the original Messages/Responses stream can attest a live item.
        if (
          !translated &&
          ['anthropic.messages', 'openai.responses'].includes(binding.route.protocol)
        )
          return { ...result, liveToolDeclarations: true };
        return result;
      }
      try {
        const bytes = await readPolicyResponse(result.body, input.request.signal);
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        const outputPolicy = await readModelContentPolicy(deps.store, binding.model.tenantId);
        checkModelContent(outputPolicy, text, 'output');
        // SSE fragments may divide a forbidden phrase across separate JSON chunks.
        // Decode and join text fields before releasing any native response bytes.
        if (
          outputPolicy.dlpEnabled &&
          result.headers['content-type']?.includes('text/event-stream')
        ) {
          const fragments: string[] = [];
          const channels = new Map<string, string>();
          for (const line of text.split(/\r?\n/)) {
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (data && data !== '[DONE]') {
              const decoded: unknown = JSON.parse(data);
              if (opaqueModelMedia(decoded))
                throw new ProviderHttpError(
                  'model_dlp_transport_unsupported',
                  403,
                  'Model content policy requires inspectable text input and output'
                );
              checkModelContent(outputPolicy, decoded, 'output');
              fragments.push(nativeContentText(decoded));
              for (const [channel, fragment] of nativeContentChannels(decoded))
                channels.set(channel, (channels.get(channel) ?? '') + fragment);
            }
          }
          checkModelContent(outputPolicy, fragments.join(''), 'output');
          for (const text of channels.values()) checkModelContent(outputPolicy, text, 'output');
        } else if (outputPolicy.dlpEnabled) {
          const decoded: unknown = JSON.parse(text);
          if (opaqueModelMedia(decoded))
            throw new ProviderHttpError(
              'model_dlp_transport_unsupported',
              403,
              'Model content policy requires inspectable text input and output'
            );
          checkModelContent(outputPolicy, decoded, 'output');
          checkModelContent(outputPolicy, nativeContentText(decoded), 'output');
        }
        if (embedding)
          validateEmbeddingResponse(
            JSON.parse(text),
            input.request.body as Record<string, unknown>
          );
        if (receipt) await lifecycle?.settle(receipt);
        return { ...result, body: new Response(bytes).body! };
      } catch (error) {
        if (receipt)
          await lifecycle?.settle({
            ...receipt,
            status: 'failed',
            errorCode: error instanceof ProviderHttpError ? error.code : 'provider_invalid_response'
          });
        // The native gateway has consumed the final upstream receipt even when
        // DLP or response validation refuses to release its bytes to the facade.
        // Preserve that usage for goal budgets and structured callers too.
        if (error instanceof ProviderHttpError)
          throw new ProviderHttpError(
            error.code,
            error.status,
            error.message,
            error.usage ?? receipt?.usage
          );
        throw new ProviderHttpError(
          'provider_invalid_response',
          502,
          'Invalid model response',
          receipt?.usage
        );
      }
    }
  };
}
