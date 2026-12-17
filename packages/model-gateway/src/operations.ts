import { sha256Hex } from '@keeco/contracts/sha256';
import type {
  ModelGenerateRequest,
  NativeModelCall,
  NativeModelRequest,
  NativeModelResult
} from '@keeco/agent-protocol';
import {
  connectionModelServiceRoute,
  modelServiceBinding
} from '@keeco/contracts/omniroute/model-service-setup';
import { extensionContract } from '@keeco/model-adapters/providers/adapter-exchange';
import { protocolAllowsProvider } from './resolver-core.js';
import { syncModelServicePolicy } from './model-service-policy.js';
import { newEntityId } from '@keeco/ids';
import {
  applyOutputAllowance,
  DEFAULT_TIMEOUT_MS,
  executeNativeModel,
  fetchAnthropicOutputCapacity,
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
import {
  CatalogError,
  type ModelProviderTransportOptions,
  type ProviderRecord
} from './catalog/types.js';
import {
  NativeRouteScheduler,
  nativeRouteCandidates,
  readProtocolRouteGraph,
  type NativeAttemptContext,
  type ProtocolRouteGraphReader
} from './protocol-routing.js';
import { observedOutputLimit } from './output-limits.js';
import { readProviderMedia } from './media-read.js';
import { providerTransports, scopedProviderFetch } from './provider-scope.js';

export interface NativeModelCallDeps extends ModelProviderTransportOptions {
  /** Host-controlled per-attempt transport window. The caller signal can cancel earlier. */
  timeoutMs?: number;
  /** Trusted logical identity from a durable execution attempt, never a provider request field. */
  logicalRequestId?: string;
  inferenceRetry?: ModelGenerateRequest['inferenceRetry'];
  scheduler?: NativeRouteScheduler;
  /** Structured generation can reuse a ceiling explicitly reported by this upstream. */
  reuseOutputLimits?: boolean;
  /** Host opt-in for metadata on custom transports, independent of learned corrections. */
  reuseProviderMetadata?: boolean;
  structuredGeneration?: boolean;
  defaultOutputTokens?: number;
  firstDeltaAt?: Partial<Record<'chunk' | 'text' | 'reasoning' | 'tool', number>>;
  store: ModelCatalogStore;
  policy: ModelAccessPolicy;
  credentials: ProviderCredentialResolver;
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
    observeTransport?(send: typeof fetch): typeof fetch;
    beforeDispatch?(): Promise<void>;
    beforeSend?(): Promise<void>;
    onResponse?(upstreamRequestId: string): Promise<void>;
    settle(receipt: NativeReceipt): Promise<void>;
  }>;
}

function registeredRoute(provider: ProviderRecord, protocol: string) {
  if (
    modelServiceBinding(provider)?.state === 'unavailable' ||
    !protocolAllowsProvider(protocol, provider)
  )
    throw new CatalogError(
      'model_route_unavailable',
      503,
      'The model service or protocol is no longer available'
    );
  return connectionModelServiceRoute(provider, protocol);
}

/** The same catalog/grant/credential authority as language dispatch, selected by operation. */
export function createNativeModelCall(deps: NativeModelCallDeps): NativeModelCall {
  const reuseMetadata =
    deps.reuseProviderMetadata ?? (deps.fetchImpl && providerTransports.has(deps.fetchImpl));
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
      ...(input.serviceAccountId ? { serviceAccountId: input.serviceAccountId } : {}),
      ...(input.accountAuthentication ? { accountAuthentication: input.accountAuthentication } : {})
    };
    const providerFetch = (provider: ProviderRecord, current: () => Promise<ProviderRecord>) =>
      scopedProviderFetch(
        deps.fetchForProvider?.(provider) ?? deps.fetchImpl,
        deps.store,
        principal,
        provider,
        current
      );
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
    await syncModelServicePolicy(deps.store, selected.provider.tenantId);
    const graph = await readProtocolRouteGraph(graphs, selected);
    const graphSnapshot = JSON.stringify(graph);
    const routes = scheduler.order(
      (await nativeRouteCandidates(deps.store, selected, input.request, graph)).filter(
        (binding) =>
          (!input.request.expectedModel ||
            (binding.model.id === input.request.expectedModel.catalogId &&
              binding.route.upstreamModelId === input.request.expectedModel.upstreamModelId)) &&
          (protocol.id !== 'model.extension' ||
            (binding.provider.id === selected.provider.id &&
              binding.route.id === selected.route.id)) &&
          (deps.acceptsRoute?.(binding) ?? true)
      ),
      graph,
      { includeCooling: !!deps.inferenceRetry }
    );
    // A provider's Retry-After applies to this generation, including alternative routes to it.
    const providerReadyAt = deps.inferenceRetry?.providerReadyAt ?? new Map<string, number>();
    const readyAt = (binding: AuthorizedNativeBinding) =>
      Math.max(scheduler.readyAt(binding), providerReadyAt.get(binding.provider.id) ?? 0);
    const untilNextRoute = () =>
      Math.max(
        0,
        routes.reduce((earliest, binding) => Math.min(earliest, readyAt(binding)), Infinity) -
          Date.now()
      );
    let candidates = routes.filter((binding) => readyAt(binding) <= Date.now());
    if (!candidates.length)
      throw new ProviderHttpError(
        'provider_http_error',
        503,
        'Model routes are cooling down',
        undefined,
        undefined,
        untilNextRoute()
      );
    if (protocol.id === 'model.extension') {
      const body = input.request.body;
      if (body instanceof FormData)
        throw new ProviderHttpError(
          'provider_unsupported_protocol',
          400,
          'Model operations require JSON'
        );
      const binding = candidates[0];
      if (!binding)
        throw new CatalogError('model_route_unavailable', 503, 'No authorized model operation');
      await input.request.validateInput?.(input.request.signal);
      const provider = await currentRouteProvider(binding);
      await syncModelServicePolicy(deps.store, provider.tenantId, true);
      const route = registeredRoute(provider, protocol.id);
      if (!route?.adapter)
        throw new CatalogError('model_route_unavailable', 503, 'Missing model operation adapter');
      const expected = input.request.expectedModel;
      if (
        expected &&
        (route.modelService.id !== expected.serviceId ||
          route.modelService.endpoint !== expected.endpoint)
      )
        throw new CatalogError('model_route_unavailable', 503, 'Model service binding changed');
      if (
        body.describe === true &&
        Object.keys(body).every((k) => k === 'model' || k === 'describe')
      ) {
        const response = Response.json({
          serviceId: route.modelService.id,
          endpoint: route.modelService.endpoint,
          protocol: route.protocol,
          operations: route.operations,
          operationSchemas: route.operationSchemas
        });
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: response.body!
        };
      }
      extensionContract(route, body);
    }
    const logicalRequestId = deps.logicalRequestId ?? newEntityId();
    const limit = graph?.routing?.maxAttempts ?? 1;
    let transmission = 0;
    const claimRetry = () => {
      input.request.signal?.throwIfAborted();
      return transmission < 8 && (deps.inferenceRetry?.claim() ?? true);
    };
    let correctedOutputLimit = false;
    for (let attempt = 0; attempt < limit && attempt < candidates.length; attempt++) {
      const binding = candidates[attempt]!;
      input.request.signal?.throwIfAborted();
      const translatedRequest = translateProtocolRequest(
        input.request,
        binding.route.protocol,
        binding.route.upstreamModelId
      );
      const translated = translatedRequest !== input.request;
      let wire = translatedRequest;
      let ceiling: ReturnType<typeof observedOutputLimit> | undefined;
      let capacityProvider: ProviderRecord | undefined;
      const send = () =>
        execute(binding, wire, translated, capacityProvider, {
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
            !registeredRoute(binding.provider, wire.protocol)?.adapter &&
            wire.body.max_tokens === undefined &&
            capacity === null
          ) {
            await input.request.validateInput?.(wire.signal);
            const provider = await currentRouteProvider(binding);
            const lookup = (read: typeof fetchAnthropicOutputCapacity) =>
              read(
                {
                  baseUrl: provider.baseUrl,
                  model: binding.route.upstreamModelId,
                  apiKey: deps.credentials.resolve(provider),
                  timeoutMs: deps.timeoutMs ?? DEFAULT_TIMEOUT_MS
                },
                wire.signal,
                providerFetch(provider, () => currentRouteProvider(binding))
              );
            if (reuseMetadata) {
              capacityProvider = provider;
              ceiling = observedOutputLimit(deps.store, { ...binding, provider }, principal);
              capacity = await ceiling.defaultCapacity(() => lookup(fetchAnthropicOutputCapacity));
            } else capacity = await lookup(resolveAnthropicRequestLimit);
          }
          wire = {
            ...wire,
            body: applyOutputAllowance(wire.protocol, wire.body, {
              capacity,
              defaultOutputTokens: deps.defaultOutputTokens,
              outputTokens: routeWire(binding.provider, wire.protocol)?.outputTokens
            })
          };
        }
        if (deps.reuseOutputLimits && !ceiling) {
          ceiling = observedOutputLimit(deps.store, binding, principal);
          const limited = ceiling.apply(wire);
          if (limited !== wire) capacityProvider = binding.provider;
          wire = limited;
        }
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
            claimRetry()
          )
            return await send();
          // Only a pre-inference field rejection is safe to replay on this same route.
          const body = wire.body;
          if (
            !(error instanceof ProviderOutputLimitError) ||
            !['openai.chat', 'ark.chat', 'anthropic.messages'].includes(wire.protocol) ||
            body instanceof FormData ||
            typeof body.max_tokens !== 'number' ||
            error.maximum >= body.max_tokens
          )
            throw error;
          if (reuseMetadata && wire.protocol === 'anthropic.messages')
            ceiling ??= observedOutputLimit(deps.store, binding, principal);
          ceiling?.reject(error.maximum);
          if (correctedOutputLimit || !claimRetry()) throw error;
          correctedOutputLimit = true;
          capacityProvider ??= binding.provider;
          wire = { ...wire, body: { ...body, max_tokens: error.maximum } };
          const result = await send();
          ceiling?.remember(error.maximum);
          return result;
        }
      } catch (error) {
        if (
          !(error instanceof ProviderHttpError) ||
          error.code !== 'provider_http_error' ||
          error.usage !== undefined ||
          error.retryable === false ||
          !(graph?.routing?.retryStatuses ?? []).includes(error.status as 429 | 503)
        )
          throw error;
        scheduler.reject(binding, graph?.routing?.cooldownMs ?? 30_000);
        if (error.retryAfterMs) {
          providerReadyAt.set(binding.provider.id, Date.now() + error.retryAfterMs);
          candidates = candidates.filter(
            (route, i) => i <= attempt || route.provider.id !== binding.provider.id
          );
        }
        if (attempt + 1 >= limit || attempt + 1 >= candidates.length) {
          const delay = untilNextRoute();
          if (deps.inferenceRetry && delay !== (error.retryAfterMs ?? 0))
            throw new ProviderHttpError(
              error.code,
              error.status,
              error.message,
              undefined,
              undefined,
              delay
            );
          throw error;
        }
        if (!claimRetry()) throw error;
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
      capacityProvider: ProviderRecord | undefined,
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
      if (
        capacityProvider &&
        (provider.updatedAt.getTime() !== capacityProvider.updatedAt.getTime() ||
          provider.credentialRef !== capacityProvider.credentialRef)
      )
        throw new CatalogError(
          'model_revision_drift',
          409,
          'Provider changed during capacity lookup'
        );
      const registered = registeredRoute(provider, binding.route.protocol);
      const adapterRoute = registered?.adapter ? registered : undefined;
      const apiKey = deps.credentials.resolve(provider);
      wireRequest.signal?.throwIfAborted();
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
        if (adapterRoute) await syncModelServicePolicy(deps.store, provider.tenantId, true);
        const live = registeredRoute(current, binding.route.protocol);
        if (
          live?.adapter?.digest !== adapterRoute?.adapter?.digest ||
          (adapterRoute &&
            (current.modelService?.digest !== provider.modelService?.digest ||
              live?.modelService.id !== adapterRoute.modelService.id ||
              live.modelService.endpoint !== adapterRoute.modelService.endpoint))
        )
          throw new CatalogError(
            'model_revision_drift',
            409,
            'Model adapter changed before dispatch'
          );
        if (current.credentialRef !== provider.credentialRef)
          throw new Error('provider_credential_changed');
        return current;
      };
      const validateSend = async () => {
        await input.request.validateInput?.(input.request.signal);
        await inspectInput();
        return validate();
      };
      let receipt: NativeReceipt | undefined;
      const send = providerFetch(provider, validateSend);
      const fetchImpl =
        send && lifecycle?.observeTransport ? lifecycle.observeTransport(send) : send;
      let result = await executeNativeModel({
        ...(adapterRoute && {
          adapterRoute,
          ...(adapterRoute.adapter?.clientId && {
            clientId: sha256Hex(
              JSON.stringify([provider.id, principal.accountAuthentication?.accountId])
            ).slice(0, 32)
          }),
          beforePoll: async () => {
            await validateSend();
          }
        }),
        ...(fetchImpl ? { fetchImpl } : {}),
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
          await validateSend();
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
            input.responseModelId ?? input.modelIdentifier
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
