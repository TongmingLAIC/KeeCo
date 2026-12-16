import { newEntityId } from '@keeco/ids';
import {
  currentModelInvocationOrigin,
  withModelInvocationOrigin,
  type InvocationContext
} from '@keeco/agent-runtime';
import {
  GoalModelBudgetError,
  withGoalModelBudget,
  type GoalModelBudgetResolver
} from './goal-model-budget.js';
import type { ModelClient } from '@keeco/agent-protocol';
import {
  createTracedModelClient,
  createDispatchModelClient,
  createAdHocModelCall,
  NativeRouteScheduler,
  type ModelProviderTransportOptions,
  type TraceSink
} from '@keeco/model-gateway';
import type { QuotaGuard } from '@keeco/quota';
import type { UsageMeter } from '@keeco/usage';
import { createGovernedNativeModelCall } from './model-operation-governance.js';
import { governedModelRequestId } from './model-governance-hooks.js';
export {
  governedModelRequestId,
  enforceTpmGate,
  enforceSpendGate,
  createSpendCappedRecorder,
  createTpmAccountingClient
} from './model-governance-hooks.js';

type Governance = Pick<ModelProviderTransportOptions, 'fetchForProvider'> & {
  goalBudget?: GoalModelBudgetResolver;
  quotaGuard: QuotaGuard;
  usageMeter: UsageMeter | null;
  traceSink: TraceSink | null;
  onError?: (message: string) => void;
};

/** Pre-send failures (including context capacity) still need an audit record.
 * Actual inference attempts are traced exclusively by native governance. */
function refusalTrace(
  options: Governance
): NonNullable<Parameters<typeof createDispatchModelClient>[0]['onRefused']> {
  return async (binding, principal, request, error) => {
    if (!options.traceSink) return;
    const refused: ModelClient = {
      id: 'gateway-admission-refusal',
      generate: async () => {
        throw error;
      }
    };
    const tracer = createTracedModelClient(
      refused,
      {
        requestId: newEntityId(),
        tenantId: principal.tenantId,
        userId: principal.userId,
        modelCatalogId: binding.model.id,
        modelId: binding.model.modelId,
        providerId: null,
        upstreamModel: null,
        providerName: null,
        protocol: request.invocation?.modelRouting?.protocol ?? binding.route.protocol
      },
      { sink: options.traceSink, ...(options.onError ? { onError: options.onError } : {}) }
    );
    await tracer.generate(request).catch(() => {});
  };
}

/** Agent is a protocol facade over the same routed and governed gateway as native API calls. */
export function createGovernedDispatchModelClient(
  options: Parameters<typeof createDispatchModelClient>[0] & Governance
): ModelClient {
  const scheduler = new NativeRouteScheduler();
  return createDispatchModelClient({
    ...options,
    onRefused: refusalTrace(options),
    nativeCall: (generation, _principal, facade) =>
      createGovernedNativeModelCall({
        ...options,
        scheduler,
        generation,
        ...facade,
        logicalRequestId: governedModelRequestId(generation),
        onError: (message) => options.onError?.(message)
      }),
    wrap: (inner, binding, principal, request) => {
      let client = options.wrap?.(inner, binding, principal, request) ?? inner;
      if (options.goalBudget) {
        if (!options.quotaGuard.reservations)
          throw new GoalModelBudgetError('goal_token_budget_unverifiable');
        client = withGoalModelBudget(client, binding, {
          resolve: options.goalBudget,
          reservations: options.quotaGuard.reservations
        });
      }
      return client;
    }
  });
}

export type GovernedAdHocModelCall = (
  input: Parameters<ReturnType<typeof createAdHocModelCall>>[0] & {
    modelOrigin?: InvocationContext;
  }
) => ReturnType<ReturnType<typeof createAdHocModelCall>>;

/** Ad-hoc calls differ only in trusted identity acquisition; dispatch and accounting are shared. */
export function createGovernedAdHocModelCall(
  options: Parameters<typeof createAdHocModelCall>[0] & Governance
): GovernedAdHocModelCall {
  const scheduler = new NativeRouteScheduler();
  const call = createAdHocModelCall({
    ...options,
    onRefused: refusalTrace(options),
    nativeCall: (generation, _principal, facade) => {
      const origin = currentModelInvocationOrigin();
      return createGovernedNativeModelCall({
        ...options,
        scheduler,
        ...facade,
        generation: origin ? { ...generation, invocation: origin } : generation,
        logicalRequestId: governedModelRequestId(generation)
      });
    },
    wrap: (inner, binding, principal, request) => {
      let client = options.wrap?.(inner, binding, principal, request) ?? inner;
      const origin = currentModelInvocationOrigin();
      if (origin) {
        if (
          origin.principal.tenantId !== principal.tenantId ||
          origin.principal.subjectKind !== 'user' ||
          origin.principal.subjectId !== principal.userId
        )
          throw new GoalModelBudgetError('goal_token_budget_invalid');
        if (!options.goalBudget || !options.quotaGuard.reservations)
          throw new GoalModelBudgetError('goal_token_budget_unverifiable');
        client = withGoalModelBudget(client, binding, {
          origin,
          resolve: options.goalBudget,
          reservations: options.quotaGuard.reservations
        });
      }
      return client;
    }
  });
  return ({ modelOrigin, ...input }) =>
    modelOrigin ? withModelInvocationOrigin(modelOrigin, () => call(input)) : call(input);
}

/** Shared model-client selection for the API and worker. */
export interface ModelClientCascadeInput {
  /** The governed dispatch client when the catalog authority exists; null otherwise. */
  readonly governed: ModelClient | null;
  /** Legacy input accepted for host compatibility; it cannot authorize a provider bypass. */
  readonly configuredProvider: {
    readonly protocol: string;
    readonly baseUrl: string;
    readonly model: string;
    readonly apiKey: string;
    readonly timeoutMs: number;
    readonly maxTokens?: number | undefined;
  } | null;
}

/**
 * B01: the ONE model-client cascade shared by the API and Worker — governed
 * dispatch, without a direct-provider bypass. Missing configuration
 * refuses execution while keeping configuration and recovery routes available.
 */
export function assembleModelClient(
  input: ModelClientCascadeInput,
  _adapters: {
    readonly anthropic: new (options: {
      baseUrl: string;
      model: string;
      apiKey: string;
      timeoutMs: number;
      maxTokens?: number | undefined;
      id: string;
    }) => ModelClient;
    readonly openai: new (options: {
      baseUrl: string;
      model: string;
      apiKey: string;
      timeoutMs: number;
      maxTokens?: number | undefined;
      id: string;
    }) => ModelClient;
  }
): ModelClient {
  if (input.governed) return input.governed;
  return {
    id: 'model-unavailable',
    async generate() {
      throw Object.assign(new Error('尚未连接可用模型，请连接模型后重试。'), {
        code: 'model_not_configured',
        retryable: false
      });
    }
  };
}
