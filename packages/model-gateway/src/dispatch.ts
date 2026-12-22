import { modelParameterCapabilities } from './catalog/model-parameters.js';
import {
  resolveNativeBinding,
  validateNativeBinding,
  type AuthorizedNativeBinding
} from './native-binding.js';
import { requireDefaultAgentProtocolDeepEqual } from '@keeco/agent-protocol/platform-facilities';
import {
  createContextPackManifest,
  validateModelDispatch,
  ModelCallBudgetError,
  modelSemanticDigest,
  modelDispatchDigest,
  type ModelClient,
  type ModelGenerateRequest
} from '@keeco/agent-protocol';
import {
  ProviderHttpError,
  parameterProfileOf,
  parameterProfileDigest,
  resolveModelParameters
} from '@keeco/model-adapters';
import {
  createBoundModelClient,
  validateLogicalModelBinding,
  resolveAuthorizedModelById,
  type ModelAccessPolicy,
  type ModelPrincipal
} from './resolver.js';
import { providerConnectionDigest } from './catalog/types.js';
import type { ModelCatalogStore } from './catalog/port.js';
import type { ProviderCredentialResolver } from './credentials.js';
import type { ContextBudgetPolicy } from './context-budget.js';
import { createNativeModelCall, type NativeModelCallDeps } from './operations.js';
import { NativeRouteScheduler } from './protocol-routing.js';
import type { NativeModelCall } from '@keeco/agent-protocol';

export type ModelMediaReader = (
  principal: ModelPrincipal,
  source: Parameters<NonNullable<ModelGenerateRequest['resolveMedia']>>[0],
  signal?: AbortSignal,
  invocation?: ModelGenerateRequest['invocation']
) => ReturnType<NonNullable<ModelGenerateRequest['resolveMedia']>>;
export type ModelOutputWriter = (
  principal: ModelPrincipal,
  response: import('@keeco/agent-protocol').ModelResponse,
  signal?: AbortSignal
) => Promise<import('@keeco/agent-protocol').ModelResponse>;

/**
 * Structured Agent facade for the shared native gateway. The trusted Run
 * principal and sealed logical model/profile determine authority. Protocol
 * adapters only encode/decode; the gateway selects, revalidates and meters
 * every actual attempt. There is no outer retry or independent provider send.
 */
export interface DispatchModelClientDeps {
  readonly timeoutMs?: number;
  readonly graphs?: NonNullable<NativeModelCallDeps['graphs']>;
  readonly fetchImpl?: typeof fetch;
  /** Host governance wraps the one shared native gateway, never a second provider client. */
  readonly nativeCall?: (
    request: ModelGenerateRequest,
    principal: ModelPrincipal,
    facade: ReturnType<typeof facadeOptions>
  ) => NativeModelCall;
  /** Records an admission refusal only when no inference lifecycle was started. */
  readonly onRefused?: (
    binding: AuthorizedNativeBinding,
    principal: ModelPrincipal,
    request: ModelGenerateRequest,
    error: unknown
  ) => Promise<void>;
  /** Execution targets require sealed invocation; authorized ad-hoc callers use their separate port. */
  readonly requireInvocation?: boolean;
  /** Trusted execution adapter validates original resource inputs, including extracted text, before every dispatch. */
  readonly validateInput?: (
    principal: ModelPrincipal,
    invocation: ModelGenerateRequest['invocation'],
    request: ModelGenerateRequest,
    signal?: AbortSignal
  ) => Promise<void>;
  readonly readMedia?: ModelMediaReader;
  readonly writeOutput?: ModelOutputWriter;
  readonly contextBudget?: ContextBudgetPolicy;
  readonly store: ModelCatalogStore;
  readonly policy: ModelAccessPolicy;
  readonly credentials: ProviderCredentialResolver;
  /** Principal for calls WITHOUT a trusted invocation context (legacy/ad-hoc). */
  readonly fallbackPrincipal: ModelPrincipal;
  /** Default identifier resolution for legacy calls that carry none. */
  readonly resolveDefaultIdentifier: (
    store: ModelCatalogStore,
    principal: ModelPrincipal
  ) => Promise<string>;
  /** Provider quota hook; consumes the SAME single verified resolution. */
  readonly onQuota?: (binding: AuthorizedNativeBinding) => Promise<void>;
  /** Metering/diagnostics wrapper applied to the verified client. */
  readonly wrap?: (
    client: ModelClient,
    binding: AuthorizedNativeBinding,
    principal: ModelPrincipal,
    request: ModelGenerateRequest
  ) => ModelClient;
}

// Identify only wrappers created here. This records composition, never a prior
// authorization result; the bound client still validates at every send fence.
const inputValidationWrappers = new WeakMap<
  NonNullable<ModelGenerateRequest['beforeDispatch']>,
  {
    validate: NonNullable<DispatchModelClientDeps['validateInput']>;
    invocation: ModelGenerateRequest['invocation'];
    principal: ModelPrincipal;
    previous: ModelGenerateRequest['beforeDispatch'];
  }
>();

/** Compose at the outer trusted client so connected routes and every adapter retry share the send fence. */
export function withModelInputValidation(
  client: ModelClient,
  deps: Pick<DispatchModelClientDeps, 'fallbackPrincipal' | 'requireInvocation' | 'validateInput'>
): ModelClient {
  return {
    id: client.id,
    generate: (request) => {
      const invocation = request.invocation;
      if (deps.requireInvocation && !invocation) throw new Error('model_invocation_required');
      const principal: ModelPrincipal = invocation
        ? {
            tenantId: invocation.principal.tenantId,
            userId: invocation.principal.subjectId,
            ...(invocation.principal.accountAuthentication
              ? { accountAuthentication: invocation.principal.accountAuthentication }
              : {})
          }
        : deps.fallbackPrincipal;
      const validateInput = deps.validateInput;
      if (validateInput) {
        const previous = request;
        request = {
          ...previous,
          beforeDispatch: async (current, signal) => {
            const baseline = { ...current };
            if (previous.beforeDispatch) baseline.beforeDispatch = previous.beforeDispatch;
            else delete baseline.beforeDispatch;
            if (previous.beforeDispatch) await previous.beforeDispatch(baseline, signal);
            else await validateModelDispatch(baseline, signal);
            await validateInput(principal, invocation ?? undefined, baseline, signal);
          }
        };
        inputValidationWrappers.set(request.beforeDispatch!, {
          validate: validateInput,
          invocation,
          principal,
          previous: previous.beforeDispatch
        });
      }
      return client.generate(request);
    }
  };
}

function facadeOptions(
  request: ModelGenerateRequest,
  selected: AuthorizedNativeBinding,
  settlement: ReturnType<typeof structuredSettlement>,
  wire: NonNullable<NativeModelCallDeps['wireOptions']>,
  counting: boolean
): Pick<
  NativeModelCallDeps,
  | 'deferSuccess'
  | 'acceptsRoute'
  | 'wireOptions'
  | 'onAttempt'
  | 'inferenceRetry'
  | 'reuseOutputLimits'
  | 'structuredGeneration'
  | 'defaultOutputTokens'
  | 'firstDeltaAt'
> {
  const scopedMedia = request.transcript.some((entry) =>
    entry.contentParts?.some(
      (part) =>
        part.type === 'native' || ('source' in part && part.source?.kind === 'provider-file')
    )
  );
  // An upstream model's controls cannot be replayed against a different physical route.
  const routeSpecific =
    selected.sessionParameterProfile &&
    (Object.keys(request.invocation?.modelParameters ?? {}).length > 0 ||
      selected.sessionParameterProfile.controls.some((control) => control.default !== undefined));
  const count = request.contextBudget?.count;
  const counted = counting || (count && count.precision !== 'estimate');
  return {
    onAttempt: () => {
      if (!counting) settlement.markAttempt();
    },
    reuseOutputLimits: !counting,
    ...(!counting && request.inferenceRetry ? { inferenceRetry: request.inferenceRetry } : {}),
    ...(!counting ? { firstDeltaAt: settlement.firstDeltaAt } : {}),
    structuredGeneration: !counting,
    ...(!counting && request.contextBudget?.generationOutputTokens
      ? { defaultOutputTokens: request.contextBudget.generationOutputTokens }
      : {}),
    wireOptions: wire,
    deferSuccess: settlement.deferSuccess,
    acceptsRoute: (candidate) =>
      (!scopedMedia || candidate.provider.id === selected.provider.id) &&
      (!routeSpecific ||
        (candidate.provider.id === selected.provider.id &&
          providerConnectionDigest(candidate.provider) ===
            providerConnectionDigest(selected.provider) &&
          candidate.route.protocol === selected.route.protocol &&
          candidate.route.upstreamModelId === selected.route.upstreamModelId)) &&
      (!counted ||
        (candidate.route.id === selected.route.id &&
          candidate.route.protocol === selected.route.protocol))
  };
}

/** One collector per generation; never shared between concurrent Agent calls. */
function structuredSettlement() {
  let attemptStarted = false;
  const firstDeltaAt: NonNullable<NativeModelCallDeps['firstDeltaAt']> = {};
  const held: Array<{
    receipt: Parameters<NonNullable<NativeModelCallDeps['deferSuccess']>>[0];
    commit: Parameters<NonNullable<NativeModelCallDeps['deferSuccess']>>[1];
  }> = [];
  const deferSuccess: NonNullable<NativeModelCallDeps['deferSuccess']> = (receipt, commit) => {
    held.push({ receipt, commit });
  };
  return {
    deferSuccess,
    firstDeltaAt,
    markAttempt: () => {
      if (attemptStarted) {
        delete firstDeltaAt.chunk;
        delete firstDeltaAt.text;
        delete firstDeltaAt.reasoning;
        delete firstDeltaAt.tool;
      }
      attemptStarted = true;
    },
    async run<T>(
      generate: () => Promise<T>,
      onRefused?: (error: unknown) => Promise<void>
    ): Promise<T> {
      let result: T;
      try {
        result = await generate();
      } catch (error) {
        if (!attemptStarted) await onRefused?.(error);
        for (const { receipt, commit } of held)
          await commit({
            ...receipt,
            status:
              error instanceof ProviderHttpError &&
              ['provider_cancelled', 'provider_timeout'].includes(error.code)
                ? 'cancelled'
                : error instanceof ProviderHttpError && error.code === 'provider_truncated'
                  ? 'truncated'
                  : 'failed',
            errorCode: error instanceof ProviderHttpError ? error.code : 'model_output_failed'
          });
        throw error;
      }
      for (const { receipt, commit } of held)
        await commit(
          result &&
            typeof result === 'object' &&
            'termination' in result &&
            result.termination === 'max-tokens'
            ? { ...receipt, status: 'truncated', errorCode: 'provider_truncated' }
            : receipt
        );
      return result;
    }
  };
}

export function createDispatchModelClient(deps: DispatchModelClientDeps): ModelClient {
  const scheduler = new NativeRouteScheduler();
  const attempt = async (request: ModelGenerateRequest) => {
    const invocation = request.invocation ?? null;
    if (deps.requireInvocation && !invocation) throw new Error('model_invocation_required');
    const principal: ModelPrincipal = invocation
      ? {
          tenantId: invocation.principal.tenantId,
          userId: invocation.principal.subjectId,
          ...(invocation.principal.accountAuthentication
            ? { accountAuthentication: invocation.principal.accountAuthentication }
            : {})
        }
      : deps.fallbackPrincipal;
    if (
      invocation &&
      (!invocation.modelIdentifier ||
        !invocation.modelSemanticDigest ||
        (!invocation.modelCatalogId && !invocation.modelIdentifier.includes('/')))
    ) {
      throw new Error(
        'model_route_drift: dispatched invocation requires sealed model identity and digest; call refused'
      );
    }
    const identifier =
      invocation?.modelIdentifier ?? (await deps.resolveDefaultIdentifier(deps.store, principal));
    const binding = invocation?.modelCatalogId
      ? await resolveAuthorizedModelById(
          deps.store,
          deps.policy,
          principal,
          invocation.modelCatalogId!,
          invocation.modelRouting?.protocol,
          true
        )
      : await resolveNativeBinding(deps.store, deps.policy, principal, identifier);
    const ingressProtocol = invocation?.modelRouting?.protocol ?? binding.route.protocol;
    const profile = parameterProfileOf(
      ingressProtocol,
      modelParameterCapabilities(
        binding,
        ingressProtocol,
        !!invocation?.modelParameterProfileDigest
      )
    );
    if (invocation) {
      if (parameterProfileDigest(profile) !== invocation.modelParameterProfileDigest)
        throw new Error(
          'model_parameter_profile_drift: catalog profile differs from the sealed binding'
        );
      const fresh = modelSemanticDigest({
        ...(invocation.modelRouting ? { routing: invocation.modelRouting } : {}),
        identifier,
        modelCatalogId: binding.model.id,
        routeId: binding.route.id,
        providerId: binding.provider.id,
        routeProtocol: binding.route.protocol,
        upstreamModelId: binding.route.upstreamModelId,
        providerBaseUrl: binding.provider.baseUrl
      });
      if (fresh !== invocation.modelSemanticDigest)
        throw new Error(
          `model_route_drift: model ${identifier} resolved to different route/provider semantics than the sealed binding; call refused with zero requests`
        );
    }
    resolveModelParameters(profile, invocation?.modelParameters);
    const inner: ModelClient = {
      id: `bound:${binding.model.modelId}`,
      generate: async (request) => {
        const outer = request.beforeDispatch
          ? inputValidationWrappers.get(request.beforeDispatch)
          : undefined;
        if (
          outer &&
          outer.validate === deps.validateInput &&
          outer.invocation === request.invocation &&
          (request.invocation ?? null) === invocation &&
          (invocation !== null || outer.principal === principal) &&
          outer.principal.tenantId === principal.tenantId &&
          outer.principal.userId === principal.userId &&
          outer.principal.accountAuthentication === principal.accountAuthentication
        ) {
          // Only the actual bound consumer can replace the identical outer fence.
          // Wrappers selecting another transport retain the original validator.
          request = { ...request };
          if (outer.previous) request.beforeDispatch = outer.previous;
          else delete request.beforeDispatch;
        }
        const settlement = structuredSettlement();
        const bound = createBoundModelClient({
          firstDeltaAt: settlement.firstDeltaAt,
          ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
          ingressProtocol,
          dispatch: async (native, current, wire) => {
            const call =
              deps.nativeCall?.(
                current,
                principal,
                facadeOptions(
                  current,
                  binding,
                  settlement,
                  wire,
                  native.operation === 'count_tokens'
                )
              ) ??
              createNativeModelCall({
                store: deps.store,
                credentials: deps.credentials,
                policy: deps.policy,
                scheduler,
                ...facadeOptions(
                  current,
                  binding,
                  settlement,
                  wire,
                  native.operation === 'count_tokens'
                ),
                ...(deps.graphs ? { graphs: deps.graphs } : {}),
                ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
                onStart: async (actual) => ({
                  beforeDispatch: async () => {
                    await deps.onQuota?.(actual);
                    if (native.operation !== 'count_tokens')
                      await current.beforeInferenceDispatch?.(current, native.signal);
                  },
                  settle: async () => {}
                })
              });
            return call({
              tenantId: principal.tenantId,
              userId: principal.userId,
              ...(principal.accountAuthentication
                ? { accountAuthentication: principal.accountAuthentication }
                : {}),
              modelIdentifier: binding.model.id ?? identifier,
              request: {
                ...native,
                validateInput: (signal) => validateModelDispatch(current, signal)
              }
            });
          },
          securityPolicies: deps.store,
          ...(deps.validateInput
            ? {
                validateResourceInputs: (current: ModelGenerateRequest, signal?: AbortSignal) => {
                  const baseline = { ...current };
                  if (request.beforeDispatch) baseline.beforeDispatch = request.beforeDispatch;
                  else delete baseline.beforeDispatch;
                  return deps.validateInput!(principal, invocation ?? undefined, baseline, signal);
                }
              }
            : {}),
          ...(deps.writeOutput
            ? {
                persistOutput: (response, signal) => deps.writeOutput!(principal, response, signal)
              }
            : {}),
          ...(deps.readMedia
            ? {
                resolveMedia: (source, signal) =>
                  deps.readMedia!(principal, source, signal, invocation ?? undefined)
              }
            : {}),
          ...(deps.contextBudget ? { contextBudget: deps.contextBudget } : {}),
          binding,
          credentials: deps.credentials,
          validateCurrentBinding: () =>
            binding.model.id
              ? validateLogicalModelBinding(deps.store, deps.policy, principal, binding)
              : validateNativeBinding(deps.store, deps.policy, principal, binding),
          // Fail-closed credential authority: rotation absorbed;
          // lookup failure, deletion, disablement, cleared credential or
          // tenant/baseUrl drift refuses with zero requests.
          currentProvider: (providerId: string) =>
            deps.store.getProvider(binding.provider.tenantId, providerId)
        });
        return settlement.run(
          () => bound.generate(request),
          (error) => deps.onRefused?.(binding, principal, request, error) ?? Promise.resolve()
        );
      }
    };
    const client = deps.wrap ? deps.wrap(inner, binding, principal, request) : inner;
    return client.generate(request);
  };
  return {
    id: 'db:catalog-dispatch',
    generate: attempt
  };
}

/**
 * Ad-hoc (non-dispatched) model call for session-user surfaces: the OpenAI-
 * shaped self gateway needs a per-request principal AND identifier, which the
 * ModelClient port deliberately cannot carry — `invocation` is the trusted
 * run context only (absent on ad-hoc calls, and a hand-built one is refused
 * by the sealed-digest guard). This factory exposes resolution + a bound
 * client as a plain function instead: same single verified resolution
 * (authorize → route → provider → credential), no fabricated trust context.
 */
export function createAdHocModelCall(deps: {
  readonly graphs?: NonNullable<NativeModelCallDeps['graphs']>;
  readonly fetchImpl?: typeof fetch;
  readonly nativeCall?: DispatchModelClientDeps['nativeCall'];
  readonly onRefused?: DispatchModelClientDeps['onRefused'];
  readonly readMedia?: ModelMediaReader;
  readonly writeOutput?: ModelOutputWriter;
  readonly contextBudget?: ContextBudgetPolicy;
  readonly store: ModelCatalogStore;
  readonly policy: ModelAccessPolicy;
  readonly credentials: ProviderCredentialResolver;
  readonly onQuota?: (binding: AuthorizedNativeBinding, principal: ModelPrincipal) => Promise<void>;
  readonly wrap?: (
    client: ModelClient,
    binding: AuthorizedNativeBinding,
    principal: ModelPrincipal,
    request: ModelGenerateRequest
  ) => ModelClient;
}): (input: {
  readonly tenantId: string;
  readonly userId: string;
  readonly modelIdentifier: string;
  /** Trusted transport proof and exact catalog target; no client-selected payer. */
  readonly ingressProtocol?: string;
  readonly accountAuthentication?: ModelPrincipal['accountAuthentication'];
  readonly modelCatalogId?: string;
  /** Generation allowance for short host-owned tasks such as a connection check. */
  readonly requestedOutputTokens?: number;
  /** Optional host-sealed route identity for background work. */
  readonly expectedModelFingerprint?: string;
  readonly generate: {
    readonly transcript: unknown[];
    readonly tools: unknown[];
    readonly stream: boolean;
    readonly instructions?: readonly string[];
    readonly signal?: AbortSignal;
    readonly callBudget?: ModelGenerateRequest['callBudget'];
    readonly responseFormat?: ModelGenerateRequest['responseFormat'];
    readonly acceptTruncatedOutput?: ModelGenerateRequest['acceptTruncatedOutput'];
    readonly auditRequestId?: string;
    readonly diagnosticPurpose?: ModelGenerateRequest['diagnosticPurpose'];
    readonly diagnosticSessionId?: string;
    readonly beforeDispatch?: ModelGenerateRequest['beforeDispatch'];
    readonly beforeInferenceDispatch?: ModelGenerateRequest['beforeInferenceDispatch'];
  };
}) => Promise<{
  termination?: 'max-tokens';
  reasoningSummary?: string;
  reasoning?: string;
  toolCalls?: import('@keeco/agent-protocol').ModelToolCall[];
  content?: string | null;
  usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number };
  modelFingerprint: string;
}> {
  const scheduler = new NativeRouteScheduler();
  return async (input) => {
    const request = { ...input.generate } as ModelGenerateRequest;
    const budget = input.generate.callBudget
      ? structuredClone(input.generate.callBudget)
      : undefined;
    if (budget) request.callBudget = Object.freeze(budget);
    const guard = input.generate.beforeDispatch;
    if (budget || guard)
      request.beforeDispatch = async (current, signal) => {
        if (!requireDefaultAgentProtocolDeepEqual().deepStrictEqual(current.callBudget, budget))
          throw new ModelCallBudgetError('model_call_budget_changed');
        await guard?.(current, signal);
        if (!requireDefaultAgentProtocolDeepEqual().deepStrictEqual(current.callBudget, budget))
          throw new ModelCallBudgetError('model_call_budget_changed');
      };
    const principal: ModelPrincipal = {
      tenantId: input.tenantId,
      userId: input.userId,
      ...(input.accountAuthentication ? { accountAuthentication: input.accountAuthentication } : {})
    };
    const binding = input.modelCatalogId
      ? await resolveAuthorizedModelById(
          deps.store,
          deps.policy,
          principal,
          input.modelCatalogId,
          input.ingressProtocol,
          true
        )
      : await resolveNativeBinding(
          deps.store,
          deps.policy,
          principal,
          input.modelIdentifier,
          input.ingressProtocol,
          true
        );
    const modelFingerprint = modelDispatchDigest({
      ...(binding.model.id
        ? {
            routing: {
              version: 1 as const,
              protocol: input.ingressProtocol ?? binding.route.protocol
            }
          }
        : {}),
      identifier: input.modelIdentifier,
      modelCatalogId: binding.model.id,
      routeId: binding.route.id,
      providerId: binding.provider.id,
      routeProtocol: binding.route.protocol,
      upstreamModelId: binding.route.upstreamModelId,
      providerBaseUrl: binding.provider.baseUrl
    });
    if (
      input.expectedModelFingerprint !== undefined &&
      input.expectedModelFingerprint !== modelFingerprint
    )
      throw new Error('model_ad_hoc_binding_changed');
    const settlement = structuredSettlement();
    const client = createBoundModelClient({
      firstDeltaAt: settlement.firstDeltaAt,
      ...(input.requestedOutputTokens === undefined
        ? {}
        : { requestedOutputTokens: input.requestedOutputTokens }),
      ingressProtocol: input.ingressProtocol ?? binding.route.protocol,
      dispatch: async (native, current, wire) => {
        const call =
          deps.nativeCall?.(
            current,
            principal,
            facadeOptions(current, binding, settlement, wire, native.operation === 'count_tokens')
          ) ??
          createNativeModelCall({
            store: deps.store,
            credentials: deps.credentials,
            policy: deps.policy,
            scheduler,
            ...facadeOptions(
              current,
              binding,
              settlement,
              wire,
              native.operation === 'count_tokens'
            ),
            ...(deps.graphs ? { graphs: deps.graphs } : {}),
            ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
            onStart: async (actual) => ({
              beforeDispatch: async () => {
                await deps.onQuota?.(actual, principal);
                if (native.operation !== 'count_tokens')
                  await current.beforeInferenceDispatch?.(current, native.signal);
              },
              settle: async () => {}
            })
          });
        return call({
          tenantId: principal.tenantId,
          userId: principal.userId,
          ...(principal.accountAuthentication
            ? { accountAuthentication: principal.accountAuthentication }
            : {}),
          modelIdentifier: binding.model.id ?? input.modelIdentifier,
          request: { ...native, validateInput: (signal) => validateModelDispatch(current, signal) }
        });
      },
      securityPolicies: deps.store,
      ...(deps.writeOutput
        ? { persistOutput: (response, signal) => deps.writeOutput!(principal, response, signal) }
        : {}),
      ...(deps.readMedia
        ? { resolveMedia: (source, signal) => deps.readMedia!(principal, source, signal) }
        : {}),
      ...(deps.contextBudget ? { contextBudget: deps.contextBudget } : {}),
      binding,
      credentials: deps.credentials,
      validateCurrentBinding: () =>
        binding.model.id
          ? validateLogicalModelBinding(deps.store, deps.policy, principal, binding)
          : validateNativeBinding(deps.store, deps.policy, principal, binding),
      currentProvider: (providerId) => deps.store.getProvider(binding.provider.tenantId, providerId)
    });
    request.contextPack = createContextPackManifest(request, {
      strategyVersion: 'ad-hoc-full-v1'
    });
    const effective = deps.wrap?.(client, binding, principal, request) ?? client;
    const response = await settlement.run(
      () => effective.generate(request),
      (error) => deps.onRefused?.(binding, principal, request, error) ?? Promise.resolve()
    );
    return {
      ...response,
      modelFingerprint
    };
  };
}
