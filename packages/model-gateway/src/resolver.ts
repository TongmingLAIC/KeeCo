import { modelParameterCapabilities } from './catalog/model-parameters.js';
import {
  createProviderModelClient,
  ProviderHttpError,
  countProviderInput,
  supportsProviderInputCount,
  parameterProfileOf,
  lowestEffort,
  resolveModelParameters
} from '@keeco/model-adapters';
import type { ResolvedModelBinding } from '@keeco/model-adapters';
import { utf8ByteLength } from '@keeco/contracts/utf8';
import { connectionModelServiceRoute } from '@keeco/contracts/omniroute/model-service-setup';
import { requireDefaultAgentProtocolDeepEqual } from '@keeco/agent-protocol/platform-facilities';
import {
  validateModelDispatch,
  type ModelClient,
  type ModelGenerateRequest,
  type ModelStreamDelta,
  type ModelResponse
} from '@keeco/agent-protocol';
import type { ModelCatalogStore } from './catalog/port.js';
import type { ProviderRecord } from './catalog/types.js';
import { CatalogError } from './catalog/types.js';
import type { AuthorizedNativeBinding } from './native-binding.js';
import { checkModelContextBudget, type ContextBudgetPolicy } from './context-budget.js';
import type { ProviderCredentialResolver } from './credentials.js';
import {
  checkModelContent,
  readModelContentPolicy,
  type ModelSecurityPolicies
} from './model-content-policy.js';
import { DEFAULT_GATEWAY_MAX_BODY_BYTES } from './security-policy.js';
// The pure resolution core (policies, modelCandidates, resolveAuthorizedModel*)
// lives in resolver-core.ts - same package, Node-free. Re-exported here so
// every existing import path keeps working unchanged. The local imports below
// are NOT redundant with the re-export: `export *` does not bind names into
// this module's scope, and the Node client half uses them directly.
import { createDispatchModelClient } from './dispatch.js';
import { protocolAllowsProvider } from './resolver-core.js';
import type { AuthorizedModelBinding, ModelAccessPolicy, ModelPrincipal } from './resolver-core.js';
export * from './resolver-core.js';

export interface DatabaseModelClientDeps {
  readonly contextBudget?: ContextBudgetPolicy;
  readonly store: ModelCatalogStore;
  readonly policy: ModelAccessPolicy;
  readonly credentials: ProviderCredentialResolver;
  readonly principal: ModelPrincipal;
  readonly identifier: string;
  readonly timeoutMs?: number;
  readonly maxTokens?: number;
}

/** Compatibility facade; database callers enter the same routed gateway as Agents. */
export function createDatabaseModelClient(deps: DatabaseModelClientDeps): ModelClient {
  return createDispatchModelClient({
    store: deps.store,
    policy: deps.policy,
    credentials: deps.credentials,
    fallbackPrincipal: deps.principal,
    resolveDefaultIdentifier: async () => deps.identifier,
    ...(deps.contextBudget ? { contextBudget: deps.contextBudget } : {}),
    ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {})
  });
}

export interface BoundModelClientDeps {
  readonly firstDeltaAt?: import('./operations.js').NativeModelCallDeps['firstDeltaAt'];
  /** Protocol-only facade; all routing, credentials and sends belong to the shared gateway. */
  readonly dispatch?: import('@keeco/model-adapters/providers/types').ProviderProtocolDispatch;
  readonly ingressProtocol?: string;
  readonly securityPolicies?: ModelSecurityPolicies;
  readonly resolveMedia?: ModelGenerateRequest['resolveMedia'];
  /** Trusted resource owner validates all original inputs, including extracted
   * text, at every dispatch. Absent: retain the original attachment reads. */
  readonly validateResourceInputs?: (
    request: ModelGenerateRequest,
    signal?: AbortSignal
  ) => Promise<void>;
  readonly persistOutput?: (
    response: ModelResponse,
    signal?: AbortSignal
  ) => Promise<ModelResponse>;
  readonly contextBudget?: ContextBudgetPolicy;
  /** An already-authorized resolution — typically just revalidated for dispatch. */
  readonly binding: AuthorizedNativeBinding;
  readonly credentials: ProviderCredentialResolver;
  /** Recheck the selected model/route and grant before extra counting and generation transmissions. */
  readonly validateCurrentBinding?: () => Promise<void>;
  /**
   * Reads the CURRENT provider row per call, for the CREDENTIAL only.
   * When configured it is the authority and fails closed: a rotated key keeps
   * working, but a failed lookup, a removed or disabled provider, a missing
   * credential, or a row that drifted from the sealed binding (tenant,
   * baseUrl) refuses the call with ZERO external requests — never a silent
   * fallback to the pinned snapshot key, and never a fresh credential sent to
   * a stale address. Protocol/upstream semantics stay pinned to the verified
   * resolution; drift between them is the dispatch revalidator's job (digest
   * compare, refuse — never reroute). Absent: the pinned record is the
   * authority (trusted-local profile with no live store).
   */
  readonly currentProvider?: (providerId: string) => Promise<ProviderRecord | null>;
  readonly timeoutMs?: number;
  readonly maxTokens?: number;
  readonly requestedOutputTokens?: number;
}

/** Revalidate the exact selected records; never pick a replacement route after preflight. */
export async function validateAuthorizedModelBinding(
  store: ModelCatalogStore,
  policy: ModelAccessPolicy,
  principal: ModelPrincipal,
  binding: AuthorizedModelBinding,
  requiredTags: readonly string[] = []
): Promise<void> {
  const [model, route] = await Promise.all([
    store.getModel(binding.model.tenantId, binding.model.id),
    store.getRoute(binding.model.tenantId, binding.route.id)
  ]);
  if (!model || model.status !== 'enabled' || !(await policy.canUse(principal, model)))
    throw new CatalogError(
      'model_not_authorized',
      403,
      'Selected model authorization is no longer available'
    );
  if (!route || route.status !== 'enabled')
    throw new CatalogError(
      'model_route_unavailable',
      503,
      'Selected model route is no longer available'
    );
  for (const key of [
    'providerId',
    'ownerUserId',
    'contextLength',
    'maxOutputTokens',
    'protocolCapabilities'
  ] as const)
    if (!requireDefaultAgentProtocolDeepEqual().deepStrictEqual(model[key], binding.model[key]))
      throw new CatalogError(
        'model_revision_drift',
        409,
        'Selected model changed during input counting'
      );
  if (requiredTags.some((tag) => !route.complianceTags.includes(tag)))
    throw new CatalogError(
      'model_revision_drift',
      409,
      'Selected route lost a required compliance tag'
    );
  for (const key of [
    'modelCatalogId',
    'providerId',
    'protocol',
    'upstreamModelId',
    'protocolCapabilities'
  ] as const)
    if (!requireDefaultAgentProtocolDeepEqual().deepStrictEqual(route[key], binding.route[key]))
      throw new CatalogError(
        'model_revision_drift',
        409,
        'Selected model route changed during input counting'
      );
}

/** Logical calls pin catalog capabilities while the gateway chooses each physical attempt. */
export async function validateLogicalModelBinding(
  store: ModelCatalogStore,
  policy: ModelAccessPolicy,
  principal: ModelPrincipal,
  binding: AuthorizedNativeBinding
): Promise<void> {
  if (!binding.model.id) return;
  const current = await store.getModel(binding.model.tenantId, binding.model.id);
  if (!current || current.status !== 'enabled' || !(await policy.canUse(principal, current)))
    throw new CatalogError(
      'model_not_authorized',
      403,
      'Model authorization is no longer available'
    );
  for (const key of [
    'ownerUserId',
    'contextLength',
    'maxOutputTokens',
    'protocolCapabilities'
  ] as const)
    if (
      !requireDefaultAgentProtocolDeepEqual().deepStrictEqual(
        current[key],
        binding.model[key as keyof typeof binding.model]
      )
    )
      throw new CatalogError(
        'model_revision_drift',
        409,
        'Model capabilities changed before dispatch'
      );
}

/**
 * E01 fail-closed credential read of the current provider row. Rotation is
 * absorbed; authority loss and drift refuse. Failure text is generic — no key
 * material, no database detail.
 */
export async function currentProviderOrFail(
  read: (providerId: string) => Promise<ProviderRecord | null>,
  binding: Pick<AuthorizedModelBinding, 'provider'>
): Promise<ProviderRecord> {
  let current: ProviderRecord | null;
  try {
    current = await read(binding.provider.id);
  } catch {
    throw new CatalogError(
      'modelhub_unavailable',
      503,
      'current provider lookup failed; model call refused (fail closed)'
    );
  }
  if (!current) {
    throw new CatalogError(
      'model_route_unavailable',
      503,
      `provider ${binding.provider.id} no longer exists; model call refused (fail closed)`
    );
  }
  if (current.status !== 'active') {
    throw new CatalogError(
      'model_route_unavailable',
      503,
      `provider ${binding.provider.id} is not active; model call refused (fail closed)`
    );
  }
  const drift: string[] = [];
  if (current.id !== binding.provider.id) drift.push('id');
  if (current.tenantId !== binding.provider.tenantId) drift.push('tenantId');
  if (current.baseUrl !== binding.provider.baseUrl) drift.push('baseUrl');
  if (
    current.modelService?.digest !== binding.provider.modelService?.digest ||
    current.modelService?.id !== binding.provider.modelService?.id ||
    current.modelService?.endpoint !== binding.provider.modelService?.endpoint
  )
    drift.push('modelService');
  for (const key of ['ownerUserId', 'rpmLimit', 'tpmLimit', 'spendLimitMicros'] as const)
    if (current[key] !== binding.provider[key]) drift.push(key);
  if (drift.length > 0) {
    throw new CatalogError(
      'model_route_unavailable',
      503,
      `provider ${binding.provider.id} drifted from the authorized binding (${drift.join('/')}); model call refused (fail closed)`
    );
  }
  return current;
}

/**
 * Structured protocol codec with context, attachment and content-policy guards.
 * Agent hosts supply dispatch to reach the shared gateway; direct construction
 * remains a low-level, preauthorized adapter utility, outside Agent assembly.
 */
export function createBoundModelClient(deps: BoundModelClientDeps): ModelClient {
  const { binding } = deps;
  const ingressProtocol = deps.ingressProtocol ?? binding.route.protocol;
  return {
    id: `bound:${binding.model.modelId}`,
    async generate(request: ModelGenerateRequest): Promise<ModelResponse> {
      const readPolicy = () =>
        deps.securityPolicies
          ? readModelContentPolicy(deps.securityPolicies, binding.model.tenantId)
          : Promise.resolve(undefined);
      let contentPolicy = await readPolicy();
      const deltas: ModelStreamDelta[] = [];
      let deltaBytes = 0;
      const profile = parameterProfileOf(
        ingressProtocol,
        modelParameterCapabilities(
          binding,
          ingressProtocol,
          !!request.invocation?.modelParameterProfileDigest
        )
      );
      const sealed = resolveModelParameters(profile, request.invocation?.modelParameters);
      const selections = request.lowestEffort ? lowestEffort(profile, sealed) : sealed;
      if (request.responseFormat && request.invocation)
        throw new Error('model_ad_hoc_format_requires_unclaimed_call');
      const providerOptions = async (): Promise<ResolvedModelBinding> => {
        const output =
          deps.requestedOutputTokens === undefined
            ? {}
            : { requestedOutputTokens: deps.requestedOutputTokens };
        if (deps.dispatch)
          return {
            ...output,
            protocol: ingressProtocol,
            baseUrl: binding.provider.baseUrl,
            model: binding.model.modelId,
            apiKey: '',
            dispatch: deps.dispatch,
            ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
            ...(binding.model.maxOutputTokens
              ? { modelOutputCapacity: binding.model.maxOutputTokens }
              : {}),
            ...(profile ? { parameters: { protocol: ingressProtocol, profile, selections } } : {}),
            ...(request.responseFormat || request.invocation?.modelGenerationParameters
              ? {
                  generationParameters: request.responseFormat
                    ? { responseFormat: request.responseFormat }
                    : request.invocation!.modelGenerationParameters!
                }
              : {})
          };
        const provider = deps.currentProvider
          ? await currentProviderOrFail(deps.currentProvider, binding)
          : binding.provider;
        if (
          !protocolAllowsProvider(binding.route.protocol, provider) ||
          connectionModelServiceRoute(provider, binding.route.protocol)?.adapter
        )
          throw new CatalogError(
            'model_route_unavailable',
            503,
            'Model adapters require gateway dispatch'
          );
        const apiKey = deps.credentials.resolve(provider);
        return {
          ...output,
          ...(request.responseFormat || request.invocation?.modelGenerationParameters
            ? {
                generationParameters: request.responseFormat
                  ? { responseFormat: request.responseFormat }
                  : request.invocation!.modelGenerationParameters!
              }
            : {}),
          ...(profile
            ? { parameters: { protocol: binding.route.protocol, profile, selections } }
            : {}),
          protocol: binding.route.protocol,
          baseUrl: binding.provider.baseUrl,
          model: binding.route.upstreamModelId,
          ...(binding.model.maxOutputTokens
            ? { modelOutputCapacity: binding.model.maxOutputTokens }
            : {}),
          apiKey,
          ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
          ...(deps.maxTokens !== undefined ? { maxTokens: deps.maxTokens } : {}),
          modelId: binding.model.modelId,
          ...(binding.route.id ? { routeId: binding.route.id } : {}),
          tenantId: binding.model.tenantId
        };
      };
      const guarded = (
        current: ModelGenerateRequest,
        assertInput: (request: ModelGenerateRequest) => void
      ): ModelGenerateRequest => {
        const beforeDispatch = current.beforeDispatch;
        return {
          ...current,
          ...(deps.resolveMedia ? { resolveMedia: deps.resolveMedia } : {}),
          mediaProviderId: binding.provider.id,
          beforeDispatch: async (next, signal) => {
            assertInput(next);
            await deps.validateCurrentBinding?.();
            for (const entry of current.transcript)
              for (const part of entry.contentParts ?? [])
                if (
                  'source' in part &&
                  part.source?.kind === 'attachment' &&
                  !(part.type === 'text' && deps.validateResourceInputs)
                ) {
                  if (!deps.resolveMedia) throw new Error('model_attachment_reader_unavailable');
                  await deps.resolveMedia(part.source, signal);
                }
            if (beforeDispatch) await beforeDispatch(next, signal);
            else {
              const withoutValidator = { ...next };
              delete withoutValidator.beforeDispatch;
              await validateModelDispatch(withoutValidator, signal);
            }
            await deps.validateResourceInputs?.(next, signal);
            assertInput(next);
            contentPolicy = await readPolicy();
            if (
              contentPolicy?.dlpEnabled &&
              next.transcript.some((entry) =>
                entry.contentParts?.some((part) => part.type !== 'text')
              )
            )
              throw new ProviderHttpError(
                'model_dlp_transport_unsupported',
                403,
                'Model content policy requires inspectable text input and output'
              );
            if (contentPolicy)
              checkModelContent(
                contentPolicy,
                {
                  transcript: next.transcript,
                  tools: next.tools,
                  instructions: next.instructions
                },
                'input'
              );
          }
        };
      };
      const countingEnabled =
        supportsProviderInputCount(binding.route.protocol) &&
        !connectionModelServiceRoute(binding.provider, binding.route.protocol)?.adapter &&
        (deps.contextBudget?.providerCountingBaseUrls ?? []).some(
          (base) => base.replace(/\/+$/, '') === binding.provider.baseUrl.replace(/\/+$/, '')
        );
      const assertBudgetInput = await checkModelContextBudget(
        request,
        binding,
        deps.contextBudget,
        countingEnabled
          ? async (signal, assertInput) => {
              const options = await providerOptions();
              assertInput(request);
              return countProviderInput(options, guarded({ ...request, signal }, assertInput));
            }
          : undefined,
        deps.requestedOutputTokens
      );
      const adapter = createProviderModelClient(await providerOptions());
      assertBudgetInput(request);
      const response = await adapter.generate(
        guarded(
          {
            ...request,
            onDelta: (delta) => {
              const first = deps.firstDeltaAt;
              if (first && !delta.reset) {
                first.chunk ??= Date.now();
                if (delta.text) first.text ??= Date.now();
                if (delta.reasoning || delta.reasoningSummary) first.reasoning ??= Date.now();
                if (delta.toolCall || delta.toolCallComplete) first.tool ??= Date.now();
              }
              // A policy-buffered declaration cannot authorize an early read,
              // even if the buffered previews are released after inspection.
              if (
                delta.toolCallComplete &&
                (contentPolicy?.dlpEnabled || request.callBudget || request.signal?.aborted)
              )
                return;
              if (!contentPolicy?.dlpEnabled) {
                request.onDelta?.(delta);
                return;
              }
              deltaBytes += utf8ByteLength(JSON.stringify(delta));
              if (deltaBytes > DEFAULT_GATEWAY_MAX_BODY_BYTES)
                throw new ProviderHttpError(
                  'provider_response_too_large',
                  502,
                  'Model response exceeds content policy inspection limit'
                );
              deltas.push(structuredClone(delta));
            }
          },
          assertBudgetInput
        )
      );
      const outputPolicy = deps.securityPolicies
        ? await readModelContentPolicy(
            deps.securityPolicies,
            binding.model.tenantId,
            response.usage
          )
        : undefined;
      if (outputPolicy) {
        if (outputPolicy.dlpEnabled && response.contentParts?.some((part) => part.type !== 'text'))
          throw new ProviderHttpError(
            'model_dlp_transport_unsupported',
            403,
            'Model content policy requires inspectable text input and output',
            response.usage
          );
        checkModelContent(outputPolicy, response, 'output', response.usage);
        for (const text of [
          response.content,
          response.reasoning,
          response.reasoningSummary,
          deltas.map((delta) => delta.reasoningSummary ?? '').join(''),
          deltas.map((delta) => delta.text ?? '').join(''),
          deltas.map((delta) => delta.reasoning ?? '').join(''),
          ...response.toolCalls.map((call) => call.arguments)
        ])
          if (text) checkModelContent(outputPolicy, text, 'output', response.usage);
      }
      if (request.callBudget) {
        const usage = response.usage;
        const outputAllowance =
          request.callBudget.outputReservationTokens ?? request.callBudget.maxOutputTokens;
        const valid =
          usage &&
          [usage.promptTokens, usage.completionTokens, usage.totalTokens].every(
            (value) => Number.isSafeInteger(value) && value >= 0
          ) &&
          usage.promptTokens > 0 &&
          usage.completionTokens > 0 &&
          usage.totalTokens >= usage.promptTokens + usage.completionTokens;
        if (
          !valid ||
          usage.promptTokens > request.callBudget.maxInputTokens ||
          usage.completionTokens > outputAllowance ||
          usage.totalTokens >
            (request.callBudget.outputReservationTokens !== undefined
              ? request.callBudget.maxInputTokens
              : request.callBudget.maxInputTokens + outputAllowance)
        )
          throw new ProviderHttpError(
            'provider_invalid_response',
            502,
            valid
              ? 'Bounded model call exceeded reserved usage'
              : 'Bounded model call has no valid usage receipt',
            valid ? usage : undefined
          );
      }
      let result: ModelResponse;
      try {
        result = deps.persistOutput ? await deps.persistOutput(response, request.signal) : response;
      } catch {
        throw new ProviderHttpError(
          'provider_invalid_response',
          502,
          'Model media output could not be persisted',
          response.usage
        );
      }
      request.signal?.throwIfAborted();
      for (const delta of deltas) request.onDelta?.(delta);
      return { ...result, ...(response.termination ? { termination: response.termination } : {}) };
    }
  };
}
