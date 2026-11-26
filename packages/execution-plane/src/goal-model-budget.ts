import { newEntityId } from '@keeco/ids';
import {
  isProviderHttpError,
  type InvocationContext,
  type ModelClient,
  type ModelGenerateRequest
} from '@keeco/agent-runtime';
import type { BudgetReservationStore } from '@keeco/quota';
import type { TokenUsage } from '@keeco/usage';

/** Composition resolves this from the accepted goal input and run ancestry;
 * a goal ID in model/user text is never budget authority. */
export interface GoalModelBudgetGrant {
  readonly tenantId: string;
  readonly goalId: string;
  readonly maxTokens: number;
  exhausted?(): Promise<void>;
}
export type GoalModelBudgetResolver = (
  invocation: InvocationContext
) => Promise<GoalModelBudgetGrant | null>;

export class GoalModelBudgetError extends Error {
  readonly httpStatus = 409;
  constructor(
    readonly code:
      | 'goal_token_budget_exhausted'
      | 'goal_token_budget_unverifiable'
      | 'goal_token_budget_invalid'
      | 'goal_token_budget_usage_invalid'
      | 'goal_token_budget_settlement_unconfirmed'
  ) {
    super(code);
  }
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
  }
): ModelClient {
  return {
    id: `goal-budget:${inner.id}`,
    async generate(request) {
      // An auxiliary call keeps its own model authorization. Its trusted
      // parent origin is used only to resolve the shared goal funding ledger.
      const origin = options.origin ?? request.invocation;
      if (!origin) return inner.generate(request);
      const grant = await options.resolve(origin);
      if (!grant) return inner.generate(request);
      if (
        !Number.isSafeInteger(grant.maxTokens) ||
        grant.maxTokens < 1 ||
        !grant.goalId ||
        grant.tenantId !== origin.principal.tenantId
      )
        throw new GoalModelBudgetError('goal_token_budget_invalid');
      const input = binding.model.contextLength;
      const output = binding.model.maxOutputTokens;
      if (
        !input ||
        !output ||
        ![input, output, input + output].every(Number.isSafeInteger) ||
        input < 1 ||
        output < 1
      )
        throw new GoalModelBudgetError('goal_token_budget_unverifiable');
      const callBudget = request.callBudget ?? {
        maxInputTokens: input,
        maxOutputTokens: output,
        inputAccounting: 'capacity-reservation' as const
      };
      const holds: string[] = [];
      const original = request.beforeInferenceDispatch;
      const guarded: ModelGenerateRequest = {
        ...request,
        callBudget,
        beforeInferenceDispatch: async (current, signal) => {
          await original?.(current, signal);
          signal?.throwIfAborted();
          // Re-read the trusted association at the wire boundary. A retry
          // cannot retain funding after its owner has changed.
          const currentGrant = await options.resolve(origin);
          if (
            !currentGrant ||
            currentGrant.goalId !== grant.goalId ||
            currentGrant.tenantId !== grant.tenantId ||
            currentGrant.maxTokens !== grant.maxTokens
          )
            throw new GoalModelBudgetError('goal_token_budget_invalid');
          const count = current.contextBudget?.count;
          const inputBound = count && count.precision !== 'estimate' ? count.upperBound : input;
          const outputBound =
            current.callBudget?.outputReservationTokens ??
            current.callBudget?.maxOutputTokens ??
            output;
          const amount = inputBound + outputBound;
          if (
            ![inputBound, outputBound, amount].every(Number.isSafeInteger) ||
            inputBound < 0 ||
            outputBound < 1
          )
            throw new GoalModelBudgetError('goal_token_budget_unverifiable');
          const id = newEntityId();
          if (
            !(await options.reservations.reserve({
              id,
              tenantId: grant.tenantId,
              bucket: `goal:${grant.goalId}:tokens`,
              limit: grant.maxTokens,
              amount,
              windowMs: null,
              requestId: `attempt:${origin.attemptId}:inference:${holds.length + 1}`
            }))
          ) {
            await grant.exhausted?.();
            throw new GoalModelBudgetError('goal_token_budget_exhausted');
          }
          holds.push(id);
        }
      };
      const settle = async (usage: TokenUsage | null) => {
        if (
          usage &&
          (![usage.promptTokens, usage.completionTokens, usage.totalTokens].every(
            (value) => Number.isSafeInteger(value) && value >= 0
          ) ||
            usage.totalTokens < usage.promptTokens + usage.completionTokens)
        )
          throw new GoalModelBudgetError('goal_token_budget_usage_invalid');
        try {
          // A response only proves the final HTTP attempt's usage. Earlier
          // retries may have incurred unknown cost and keep their full holds.
          await Promise.all(
            holds.map((id, index) =>
              options.reservations.settle(
                id,
                index === holds.length - 1 && usage ? usage.totalTokens : null
              )
            )
          );
        } catch {
          throw new GoalModelBudgetError('goal_token_budget_settlement_unconfirmed');
        }
      };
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
  admission: Pick<import('@keeco/plugins/sessions').SessionAdmissionStore, 'listInputs'>;
  goals: Pick<import('@keeco/plugins/sessions').SessionGoalStore, 'getGoal' | 'updateGoal'>;
}): GoalModelBudgetResolver {
  return async (invocation) => {
    let runId: string | undefined = invocation.runId;
    const visited = new Set<string>();
    while (runId) {
      if (visited.has(runId) || visited.size >= 64)
        throw new GoalModelBudgetError('goal_token_budget_invalid');
      visited.add(runId);
      const run = await options.runs.getRun(runId);
      if (
        !run ||
        run.tenantId !== invocation.principal.tenantId ||
        run.workspaceId !== invocation.principal.workspaceId ||
        (runId === invocation.runId &&
          invocation.sessionId !== undefined &&
          run.input.sessionContext?.sessionId !== invocation.sessionId) ||
        (runId === invocation.runId &&
          (run.binding?.closureDigest ?? null) !== invocation.bindingDigest)
      )
        throw new GoalModelBudgetError('goal_token_budget_invalid');
      if (
        runId === invocation.runId &&
        run.binding &&
        (run.binding.principal.subject.id !== invocation.principal.subjectId ||
          run.binding.principal.subject.kind !== invocation.principal.subjectKind)
      )
        throw new GoalModelBudgetError('goal_token_budget_invalid');
      const context = run.input.sessionContext;
      if (!context) return null;
      const seq = context.answeringInputSeq;
      if (seq !== undefined) {
        const [input] = await options.admission.listInputs(
          { tenantId: run.tenantId },
          context.sessionId,
          { afterSeq: seq - 1, limit: 1, withAuthorityCeiling: true }
        );
        if (!input || input.inputSeq !== seq)
          throw new GoalModelBudgetError('goal_token_budget_invalid');
        if (input.actorType === 'service' && input.actorId === 'goal-continuation') {
          const fence = (
            input.authorityCeiling as { goalContinuation?: { goalId?: unknown } } | null
          )?.goalContinuation;
          // Pre-fence historical goal inputs have no token quota to enforce.
          // New limited goals always enter through the fenced admission lane.
          if (!fence) return null;
          if (typeof fence.goalId !== 'string')
            throw new GoalModelBudgetError('goal_token_budget_invalid');
          const goal = await options.goals.getGoal(
            { tenantId: run.tenantId },
            context.sessionId,
            fence.goalId
          );
          if (!goal) throw new GoalModelBudgetError('goal_token_budget_invalid');
          const maxTokens = goal.quota?.maxTokens;
          return maxTokens === undefined
            ? null
            : {
                tenantId: run.tenantId,
                goalId: goal.id,
                maxTokens,
                async exhausted() {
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
                            reason: 'quota_model_tokens',
                            sourceInputSeq: goal.authorization?.sourceInputSeq,
                            maxTokens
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
      runId = context.parentRunId ?? context.continuationRunId;
    }
    return null;
  };
}
