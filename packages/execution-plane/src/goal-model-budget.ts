import { newEntityId } from '@keeco/ids';
import {
  isProviderHttpError,
  type InvocationContext,
  type ModelClient,
  type ModelGenerateRequest
} from '@keeco/agent-runtime';
import type { BudgetReservationStore } from '@keeco/quota';
import type { TokenUsage } from '@keeco/usage';
import { computeCostPicos, resolvePricingAt } from '@keeco/usage/pricing';
import type { RunBudget } from '@keeco/contracts';
import { inferenceCostBound } from './provider-budget.js';

type RootBudget = Pick<RunBudget, 'maxModelCalls' | 'maxModelTokens' | 'modelSpend'> & {
  runId: string;
  /** The user's latest retry in this task. Calls count from there. */
  callsRunId?: string;
  child?: true;
};

/** Composition resolves this from the accepted goal input and run ancestry;
 * a goal ID in model/user text is never budget authority. */
interface GoalGrant {
  readonly tenantId: string;
  readonly goalId: string;
  readonly maxModelCalls?: number;
  readonly maxTokens?: number;
  readonly modelSpend?: RunBudget['modelSpend'];
  exhausted?(reason: 'tokens' | 'spend' | 'calls'): Promise<void>;
}
export type GoalModelBudgetGrant =
  | (GoalGrant & { root?: RootBudget })
  | {
      tenantId: string;
      root: RootBudget;
      goalId?: never;
      maxModelCalls?: never;
      maxTokens?: never;
      modelSpend?: never;
      exhausted?: never;
    };
export type GoalModelBudgetResolver = (
  invocation: InvocationContext
) => Promise<GoalModelBudgetGrant | null>;

export class GoalModelBudgetError extends Error {
  readonly httpStatus = 409;
  constructor(
    readonly code:
      | 'run_model_calls_exhausted'
      | 'goal_model_calls_exhausted'
      | 'auxiliary_model_calls_exhausted'
      | 'run_token_budget_exhausted'
      | 'run_spend_budget_exhausted'
      | 'run_spend_budget_unverifiable'
      | 'goal_token_budget_exhausted'
      | 'goal_spend_budget_exhausted'
      | 'goal_spend_budget_unverifiable'
      | 'goal_token_budget_unverifiable'
      | 'goal_token_budget_invalid'
      | 'goal_token_budget_usage_invalid'
      | 'goal_token_budget_settlement_unconfirmed'
  ) {
    super(code);
  }
}

export function isInferenceBudgetExhausted(error: unknown): boolean {
  return error instanceof GoalModelBudgetError && error.code.endsWith('_exhausted');
}

/** A recovered authoring job may use only its own host-retained origin. */
export function modelOriginForActor(actor: {
  tenantId: string;
  userId: string;
  sessionId: string;
  modelOrigin?: InvocationContext;
}): InvocationContext | undefined {
  const origin = actor.modelOrigin;
  if (!origin) return undefined;
  if (
    origin.principal.tenantId !== actor.tenantId ||
    origin.principal.subjectKind !== 'user' ||
    origin.principal.subjectId !== actor.userId ||
    origin.sessionId !== actor.sessionId
  )
    throw new GoalModelBudgetError('goal_token_budget_invalid');
  return structuredClone(origin);
}

type Attempt = Parameters<NonNullable<ModelGenerateRequest['beforeInferenceDispatch']>>[2];
type Settlement = (usage: TokenUsage | null, dispatched?: boolean) => Promise<void>;

const valid = (value: number) => Number.isSafeInteger(value) && value > 0;

export function requiresTokenBound(
  grant: GoalModelBudgetGrant,
  origin: InvocationContext
): boolean {
  const root = grant.root;
  if (
    grant.tenantId !== origin.principal.tenantId ||
    (grant.goalId === undefined
      ? !root || grant.modelSpend !== undefined
      : !grant.goalId ||
        (grant.maxModelCalls === undefined && grant.maxTokens === undefined && !grant.modelSpend) ||
        (grant.maxModelCalls !== undefined && !valid(grant.maxModelCalls)) ||
        (grant.maxTokens !== undefined && !valid(grant.maxTokens)) ||
        (grant.modelSpend &&
          (!valid(grant.modelSpend.maxMicros) || !/^[A-Z]{3}$/.test(grant.modelSpend.currency)))) ||
    (root &&
      (!root.runId ||
        (root.maxModelCalls === undefined &&
          root.maxModelTokens === undefined &&
          !root.modelSpend) ||
        (root.maxModelCalls !== undefined && !valid(root.maxModelCalls)) ||
        (root.maxModelTokens !== undefined && !valid(root.maxModelTokens)) ||
        (root.modelSpend &&
          (!valid(root.modelSpend.maxMicros) || !/^[A-Z]{3}$/.test(root.modelSpend.currency)))))
  )
    throw new GoalModelBudgetError('goal_token_budget_invalid');

  return Boolean(grant.maxTokens || grant.modelSpend || root?.maxModelTokens || root?.modelSpend);
}

export async function revalidateInferenceGrant(
  resolve: GoalModelBudgetResolver,
  origin: InvocationContext,
  grant: GoalModelBudgetGrant
) {
  const live = await resolve(origin);
  if (
    !live ||
    live.goalId !== grant.goalId ||
    live.tenantId !== grant.tenantId ||
    live.maxModelCalls !== grant.maxModelCalls ||
    live.maxTokens !== grant.maxTokens ||
    live.modelSpend?.currency !== grant.modelSpend?.currency ||
    live.modelSpend?.maxMicros !== grant.modelSpend?.maxMicros ||
    live.root?.runId !== grant.root?.runId ||
    live.root?.callsRunId !== grant.root?.callsRunId ||
    live.root?.child !== grant.root?.child ||
    live.root?.maxModelCalls !== grant.root?.maxModelCalls ||
    live.root?.maxModelTokens !== grant.root?.maxModelTokens ||
    live.root?.modelSpend?.currency !== grant.root?.modelSpend?.currency ||
    live.root?.modelSpend?.maxMicros !== grant.root?.modelSpend?.maxMicros
  )
    throw new GoalModelBudgetError('goal_token_budget_invalid');
}

export async function reserveInference(
  store: BudgetReservationStore,
  grant: GoalModelBudgetGrant,
  requestId: string,
  tokens: number,
  output: number,
  attempt: Pick<NonNullable<Attempt>, 'protocol' | 'providerKey' | 'pricing'> | undefined,
  auxiliary: boolean
): Promise<Settlement> {
  const holds: { id: string; unit: 'spend' | 'tokens' | 'calls' }[] = [];
  const reserve = async (
    bucket: string,
    limit: number,
    amount: number,
    unit: 'spend' | 'tokens' | 'calls',
    code: Extract<GoalModelBudgetError['code'], `${string}_exhausted`>
  ) => {
    const id = newEntityId();
    if (
      limit <= 0 ||
      !(await store.reserve({
        id,
        tenantId: grant.tenantId,
        bucket,
        limit,
        amount,
        windowMs: null,
        requestId
      }))
    ) {
      if (code === 'goal_model_calls_exhausted' && !auxiliary) await grant.exhausted?.('calls');
      if (code === 'goal_token_budget_exhausted') await grant.exhausted?.('tokens');
      if (code === 'goal_spend_budget_exhausted') await grant.exhausted?.('spend');
      throw new GoalModelBudgetError(code);
    }
    holds.push({ id, unit });
  };
  const reserveCalls = async (
    bucket: string,
    limit: number,
    code: 'run_model_calls_exhausted' | 'goal_model_calls_exhausted'
  ) => {
    // Auxiliary calls share a cumulative allowance across tools, retries and children.
    // The final request remains available to the root to explain partial work.
    if (auxiliary)
      await reserve(
        bucket + ':auxiliary',
        Math.ceil(limit / 4),
        1,
        'calls',
        'auxiliary_model_calls_exhausted'
      );
    const reserved = auxiliary || grant.root?.child;
    await reserve(
      bucket,
      reserved ? limit - 1 : limit,
      1,
      'calls',
      reserved ? 'auxiliary_model_calls_exhausted' : code
    );
  };
  const root = grant.root;
  const spend = root?.modelSpend ?? grant.modelSpend;
  let price: Record<string, unknown> | null = null;
  let cost = 0;
  if (spend) {
    try {
      price = resolvePricingAt(attempt?.pricing ?? null, new Date());
      if (
        !price ||
        price.currency !== spend.currency ||
        (grant.modelSpend && grant.modelSpend.currency !== price.currency) ||
        ['inputCurrency', 'outputCurrency', 'cacheCurrency'].some(
          (key) => price?.[key] && price[key] !== spend.currency
        )
      )
        throw new Error('incompatible_pricing');
      cost = inferenceCostBound(price, tokens, output);
    } catch {
      throw new GoalModelBudgetError(
        root?.modelSpend ? 'run_spend_budget_unverifiable' : 'goal_spend_budget_unverifiable'
      );
    }
  }
  try {
    if (root?.maxModelCalls !== undefined)
      await reserveCalls(
        `run:${root.callsRunId ?? root.runId}:calls`,
        root.maxModelCalls,
        'run_model_calls_exhausted'
      );
    if (grant.goalId && grant.maxModelCalls !== undefined)
      await reserveCalls(
        `goal:${grant.goalId}:calls`,
        grant.maxModelCalls,
        'goal_model_calls_exhausted'
      );
    if (root?.maxModelTokens !== undefined)
      await reserve(
        `run:${root.runId}:tokens`,
        root.maxModelTokens,
        tokens,
        'tokens',
        'run_token_budget_exhausted'
      );
    if (root?.modelSpend && cost > 0)
      await reserve(
        `run:${root.runId}:spend:${root.modelSpend.currency}`,
        root.modelSpend.maxMicros,
        cost,
        'spend',
        'run_spend_budget_exhausted'
      );
    if (grant.goalId && grant.modelSpend && cost > 0)
      await reserve(
        `goal:${grant.goalId}:spend:${grant.modelSpend.currency}`,
        grant.modelSpend.maxMicros,
        cost,
        'spend',
        'goal_spend_budget_exhausted'
      );
    if (grant.goalId && grant.maxTokens !== undefined)
      await reserve(
        `goal:${grant.goalId}:tokens`,
        grant.maxTokens,
        tokens,
        'tokens',
        'goal_token_budget_exhausted'
      );
  } catch (error) {
    // No wire was admitted when one of the applicable ceilings declined.
    await Promise.allSettled(holds.map(({ id }) => store.settle(id, 0)));
    throw error;
  }
  return async (usage, dispatched = true) => {
    if (
      usage &&
      (![usage.promptTokens, usage.completionTokens, usage.totalTokens].every(
        (value) => Number.isSafeInteger(value) && value >= 0
      ) ||
        usage.totalTokens < usage.promptTokens + usage.completionTokens)
    )
      throw new GoalModelBudgetError('goal_token_budget_usage_invalid');
    try {
      const actual = usage && price ? computeCostPicos(price, usage, attempt) : null;
      const micros = actual ? Number((actual.picos + 999_999n) / 1_000_000n) : null;
      await Promise.all(
        holds.map((hold) =>
          store.settle(
            hold.id,
            hold.unit === 'calls'
              ? Number(dispatched)
              : hold.unit === 'spend'
                ? micros
                : (usage?.totalTokens ?? null)
          )
        )
      );
    } catch {
      throw new GoalModelBudgetError('goal_token_budget_settlement_unconfirmed');
    }
  };
}

/** Each inference HTTP attempt reserves separately. Unknown usage keeps its
 * full hold forever; only a verified receipt can reduce the committed amount. */
export function withGoalModelBudget(
  inner: ModelClient,
  binding: {
    readonly model: {
      readonly contextLength: number | null;
      readonly maxOutputTokens: number | null;
    };
  },
  options: {
    resolve: GoalModelBudgetResolver;
    reservations: BudgetReservationStore;
    origin?: InvocationContext;
    singleInferencePeer?: boolean;
  }
): ModelClient {
  return {
    id: `goal-budget:${inner.id}`,
    async generate(request) {
      const origin = options.origin ?? request.invocation;
      if (!origin) return inner.generate(request);
      const grant = await options.resolve(origin);
      if (!grant) return inner.generate(request);
      const bounded = requiresTokenBound(grant, origin) || options.singleInferencePeer;
      const input = bounded ? binding.model.contextLength : 0;
      const output = bounded ? binding.model.maxOutputTokens : 0;
      if (
        input === null ||
        output === null ||
        (bounded && ![input, output, input + output].every(valid))
      )
        throw new GoalModelBudgetError('goal_token_budget_unverifiable');
      const callBudget =
        request.callBudget ??
        (bounded
          ? {
              maxInputTokens: input,
              maxOutputTokens: output,
              inputAccounting: 'capacity-reservation' as const
            }
          : undefined);
      const fallback: Settlement[] = [];
      const original = request.beforeInferenceDispatch;
      const guarded: ModelGenerateRequest = {
        ...request,
        ...(callBudget ? { callBudget } : {}),
        beforeInferenceDispatch: async (current, signal, attempt) => {
          await original?.(current, signal, attempt);
          signal?.throwIfAborted();
          // A retry must not retain funding after its owner or limits change.
          await revalidateInferenceGrant(options.resolve, origin, grant);
          const count = current.contextBudget?.count;
          const inputBound = !bounded
            ? 0
            : count && count.precision !== 'estimate'
              ? count.upperBound
              : attempt
                ? attempt.contextLength
                : input;
          const outputBound =
            current.callBudget?.outputReservationTokens ??
            current.callBudget?.maxOutputTokens ??
            output;
          if (
            inputBound == null ||
            !Number.isSafeInteger(inputBound) ||
            inputBound < 0 ||
            (bounded && (!valid(outputBound) || !valid(inputBound + outputBound)))
          )
            throw new GoalModelBudgetError('goal_token_budget_unverifiable');
          const settle = await reserveInference(
            options.reservations,
            grant,
            attempt?.requestId ?? `attempt:${origin.attemptId}:inference:${fallback.length + 1}`,
            inputBound + outputBound,
            outputBound,
            attempt,
            options.origin !== undefined || origin.tool != null
          );
          if (attempt) attempt.onSettlement(settle);
          else fallback.push(settle);
        }
      };
      // A peer without per-wire receipts can prove only its final attempt.
      const settle = async (usage: TokenUsage | null) =>
        Promise.all(fallback.map((finish, i) => finish(i === fallback.length - 1 ? usage : null)));
      let response;
      try {
        response = await inner.generate(guarded);
      } catch (error) {
        await settle(isProviderHttpError(error) ? (error.usage ?? null) : null);
        throw error;
      }
      await settle(response.usage ?? null);
      return response;
    }
  };
}

/** Resolve through persisted Run/Session owners, including child and question
 * continuation ancestry. Ordinary later user turns do not inherit a goal. */
export function createGoalModelBudgetResolver(options: {
  runs: Pick<import('@keeco/agent-runtime').RunStore, 'getRun'>;
  admission: Pick<import('@keeco/session/portable').SessionAdmissionStore, 'listInputs'>;
  goals: Pick<import('@keeco/session').SessionGoalStore, 'getGoal' | 'updateGoal'>;
}): GoalModelBudgetResolver {
  return async (invocation) => {
    let runId: string | undefined = invocation.runId;
    const visited = new Set<string>();
    let sessionId = invocation.sessionId;
    let owner: string | undefined;
    let child = false;
    let retry: { callsRunId: string; maxModelCalls: number } | undefined;
    let goalGrant: GoalGrant | null = null;
    while (runId) {
      if (visited.has(runId) || visited.size >= 64)
        throw new GoalModelBudgetError('goal_token_budget_invalid');
      visited.add(runId);
      const run = await options.runs.getRun(runId);
      if (
        !run ||
        run.id !== runId ||
        run.tenantId !== invocation.principal.tenantId ||
        run.workspaceId !== invocation.principal.workspaceId ||
        (runId === invocation.runId &&
          (run.binding?.closureDigest ?? null) !== invocation.bindingDigest)
      )
        throw new GoalModelBudgetError('goal_token_budget_invalid');
      const context = run.input.sessionContext;
      const principal = run.binding?.principal ?? run.input.principal;
      const account = principal?.accountAuthentication?.accountId;
      const local = principal?.localOwnerAuthentication?.ownerId;
      const seal = JSON.stringify([local, account, run.input.enterpriseMembership]);
      if (
        (sessionId !== undefined && context?.sessionId !== sessionId) ||
        (owner !== undefined && owner !== seal) ||
        account !== invocation.principal.accountAuthentication?.accountId ||
        (principal &&
          (principal.subject.id !== invocation.principal.subjectId ||
            principal.subject.kind !== invocation.principal.subjectKind))
      )
        throw new GoalModelBudgetError('goal_token_budget_invalid');
      owner = seal;
      sessionId = context?.sessionId;
      const seq = context?.answeringInputSeq;
      if (!goalGrant && context && seq !== undefined) {
        const [input] = await options.admission.listInputs(
          { tenantId: run.tenantId },
          context.sessionId,
          { afterSeq: seq - 1, limit: 1, withAuthorityCeiling: true }
        );
        if (!input || input.inputSeq !== seq)
          throw new GoalModelBudgetError('goal_token_budget_invalid');
        // The call limit stops one runaway attempt. Token and spend limits cover the whole task.
        if (
          input.actorType === 'human' &&
          run.budget?.maxModelCalls !== undefined &&
          context.continuationRunId &&
          (input.authorityCeiling as { recoveryRunId?: unknown } | null)?.recoveryRunId ===
            context.continuationRunId
        )
          retry ??= { callsRunId: run.id, maxModelCalls: run.budget.maxModelCalls };
        if (input.actorType === 'service' && input.actorId === 'goal-continuation') {
          const fence = (
            input.authorityCeiling as { goalContinuation?: { goalId?: unknown } } | null
          )?.goalContinuation;
          // Pre-fence historical goal inputs have no token quota to enforce.
          // New limited goals always enter through the fenced admission lane.
          if (fence) {
            if (typeof fence.goalId !== 'string')
              throw new GoalModelBudgetError('goal_token_budget_invalid');
            const goal = await options.goals.getGoal(
              { tenantId: run.tenantId },
              context.sessionId,
              fence.goalId
            );
            if (!goal) throw new GoalModelBudgetError('goal_token_budget_invalid');
            const maxModelCalls = goal.authorization?.modelBudget?.maxModelCalls;
            const maxTokens =
              goal.quota?.maxTokens ?? goal.authorization?.modelBudget?.maxModelTokens;
            const modelSpend =
              goal.quota?.modelSpend ?? goal.authorization?.modelBudget?.modelSpend;
            goalGrant =
              maxModelCalls === undefined && maxTokens === undefined && !modelSpend
                ? null
                : {
                    tenantId: run.tenantId,
                    goalId: goal.id,
                    ...(maxModelCalls !== undefined ? { maxModelCalls } : {}),
                    ...(maxTokens !== undefined ? { maxTokens } : {}),
                    ...(modelSpend ? { modelSpend } : {}),
                    async exhausted(reason) {
                      const scope = { tenantId: goal.tenantId };
                      for (let retry = 0; retry < 3; retry++) {
                        const current = await options.goals.getGoal(scope, goal.sessionId, goal.id);
                        if (!current || current.status !== 'active') return;
                        const now = new Date();
                        const eventId = newEntityId();
                        try {
                          await options.goals.updateGoal(scope, goal.sessionId, goal.id, {
                            expectedRevision: current.revision,
                            status: 'budget_exhausted',
                            nextWake: null,
                            now,
                            event: {
                              eventId,
                              type: 'goal.stopped',
                              itemId: `goal:${goal.id}`,
                              source: { kind: 'session', id: goal.sessionId, eventId },
                              actor: { type: 'service', id: 'goal-continuation' },
                              occurredAt: now,
                              payload: {
                                goalId: goal.id,
                                status: 'budget_exhausted',
                                reason: `quota_model_${reason}`,
                                sourceInputSeq: goal.authorization?.sourceInputSeq,
                                ...(reason === 'calls'
                                  ? { maxModelCalls }
                                  : reason === 'tokens'
                                    ? { maxTokens }
                                    : { modelSpend })
                              }
                            }
                          });
                          return;
                        } catch (error) {
                          if (
                            (error as { code?: string }).code !== 'goal_revision_conflict' ||
                            retry === 2
                          )
                            throw error;
                        }
                      }
                    }
                  };
          }
        }
      }
      child ||= !!context?.parentRunId;
      runId = context?.parentRunId ?? context?.continuationRunId;
      if (!runId) {
        const { maxModelCalls, maxModelTokens, modelSpend } = run.budget ?? {};
        if (maxModelCalls === undefined && maxModelTokens === undefined && modelSpend === undefined)
          return goalGrant;
        return {
          ...(goalGrant ?? { tenantId: run.tenantId }),
          root: {
            runId: run.id,
            ...(child ? { child: true } : {}),
            maxModelCalls,
            ...retry,
            maxModelTokens,
            modelSpend
          }
        };
      }
    }
    return null;
  };
}
