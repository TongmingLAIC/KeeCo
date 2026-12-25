import { isMetadataDiscovery } from './session-internal-tools.js';
import { shippedSessionToolRole } from './session-tool-roles.js';
import type { ToolExecutionResult } from '@keeco/harness/runtime/tools';
import { requireDefaultAgentProtocolDeepEqual } from '@keeco/agent-protocol/platform-facilities';
import {
  historyContentDigest,
  executionValueDigest,
  legacyToolEvidence,
  nativeToolEvidence,
  type RunToolEvidence
} from '@keeco/agent-runtime';
import {
  catalogDiscoveryTools,
  currentCapabilityId,
  GOAL_COMPLETION_DECISION,
  parseReviewAnswer,
  sessionGoalCompletionReportSchema,
  sessionTaskHandoffSchema,
  type SessionGoalCompletion,
  type SessionGoalAttention,
  type SessionTaskHandoff
} from '@keeco/contracts';
import {
  SessionError,
  effectiveRole,
  privateCalendarOwner,
  roleAllows,
  readingPositionOf,
  goalResultFailed,
  goalAdmissionFence,
  selectedGoalOperation,
  goalRefusalReason,
  isNaturalGoal,
  recordGoalRound,
  settleNaturalGoalAfterTurn,
  type SessionInputRecord,
  type SessionStore,
  type SessionGoalStore,
  type SessionAdmissionStore,
  type SessionDelegationStore
} from '@keeco/session/portable';
import { goalCompletionEvidence } from '@keeco/plugins/composition/libraries/evidence/goal-completion-evidence';
import {
  type NaturalGoalTurnEffect,
  type SessionGoalRecord,
  type SessionGoalRoundOutcome
} from '@keeco/session';
import type { RunFacts } from './session-advance.js';
import { goalCompletionScope } from './goal-completion-preflight.js';

export interface GoalSettleOptions {
  store: SessionStore;
  goals: SessionGoalStore;
  currentCodingSource?: (
    actor: { tenantId: string; userId: string },
    session: string,
    root: string,
    execution: string,
    digest: string
  ) => Promise<boolean>;
  admission: SessionAdmissionStore;
  delegations?: Pick<SessionDelegationStore, 'listDelegations'>;
  scope: { tenantId: string };
  sessionId: string;
  run: RunFacts;
  now: Date;
}

/** `rearmed` asks the caller to start the pump now instead of on its next tick. */
export interface GoalSettleOutcome {
  readonly rearmed: boolean;
}
const SETTLED: GoalSettleOutcome = { rearmed: false };
const REARMED: GoalSettleOutcome = { rearmed: true };

type GoalFence = NonNullable<ReturnType<typeof goalAdmissionFence>>;
type SessionRecord = NonNullable<Awaited<ReturnType<SessionStore['getSession']>>>;
type FinishValue = {
  status?: string;
  summary?: unknown;
  goalCompletion?: {
    report?: unknown;
    evidence?: unknown;
    review?: { decisionId: string; modelCallId: string };
    reviewDigest?: string;
  };
  handoff?: unknown;
};
type FinishCheck = 'completed' | 'deferred' | 'unverified';

/** Ledger facts one run recorded, used for completion evidence and for judging a round. */
export interface RunTools {
  receipts: Map<string, RunToolEvidence | null>;
  aliases: Map<string, RunToolEvidence | null>;
  /** Latest finalization first. */
  finishes: { callId: string; value: unknown; at: string }[];
  tools: {
    tool: string;
    succeeded: boolean;
    value: unknown;
    humanInput?: true;
    unproven?: true;
    observation?: string;
  }[];
}

export function collectRunTools(run: RunFacts): RunTools {
  const receipts = new Map<string, RunToolEvidence | null>();
  const aliases = new Map<string, RunToolEvidence | null>();
  const finishes: RunTools['finishes'] = [];
  const tools: RunTools['tools'] = [];
  const humanInputTools = new Set(
    run.tools?.filter((tool) => tool.sessionRole === 'humanInput').map((tool) => tool.capability)
  );
  const asksHuman = (tool: string) =>
    humanInputTools.has(tool) || shippedSessionToolRole(tool) === 'humanInput';
  for (const call of run.calls ?? []) {
    if ((run.executionKind != null && run.executionKind !== 'legacy') || call.runId !== run.runId)
      continue;
    // Unsuccessful and non-tool identities stay reserved so aliases cannot bypass the ledger.
    receipts.set(call.id, null);
    if (call.kind !== 'tool') continue;
    tools.push({
      tool: call.capabilityId,
      ...(asksHuman(call.capabilityId) ? { humanInput: true as const } : {}),
      succeeded: call.status === 'succeeded',
      value: call.result
    });
    if (call.status !== 'succeeded') continue;
    const evidence = legacyToolEvidence(call);
    receipts.set(call.id, evidence);
    const alias = call.input['toolCallId'];
    if (typeof alias === 'string') aliases.set(alias, aliases.has(alias) ? null : evidence);
    if (call.capabilityId === 'agent.finish')
      finishes.push({ callId: call.id, value: call.result, at: call.updatedAt.toISOString() });
  }
  for (const call of run.nativeCalls ?? []) {
    if (run.executionKind !== 'harness' || call.runId !== run.runId) continue;
    receipts.set(call.callId, null);
    if (call.kind !== 'tool') continue;
    const succeeded = call.dispatchState === 'completed' && call.receipt?.outcome === 'succeeded';
    const result = call.receipt?.result as ToolExecutionResult | undefined;
    const value = result?.value;
    tools.push({
      tool: call.providerOrTool,
      ...(asksHuman(call.intent?.executionPin?.capability ?? call.providerOrTool)
        ? { humanInput: true as const }
        : {}),
      ...(result?.isError || (result?.verification && result.verification.outcome !== 'verified')
        ? { unproven: true as const }
        : {}),
      ...(result?.observation ? { observation: result.observation } : {}),
      succeeded,
      value
    });
    if (!succeeded) continue;
    const evidence = nativeToolEvidence({
      callId: call.callId,
      tool: call.providerOrTool,
      value,
      verification: result?.verification
    });
    receipts.set(call.callId, evidence);
    if (call.providerOrTool === 'agent.finish' && call.receiptRecordedAt)
      finishes.push({ callId: call.callId, value, at: call.receiptRecordedAt });
  }
  // The last finalization is authoritative, whatever earlier finishes claimed.
  finishes.sort((a, b) => b.at.localeCompare(a.at));
  return { receipts, aliases, finishes, tools };
}

/** The mode change the assistant proposed when it last finalized this run. */
export function taskHandoffOfRun(tools: RunTools): SessionTaskHandoff | null {
  const parsed = sessionTaskHandoffSchema.safeParse(
    (tools.finishes[0]?.value as FinishValue | undefined)?.handoff
  );
  return parsed.success ? parsed.data : null;
}

// Calls that only frame a round: a round made of nothing else has not moved the goal.
const FRAMING_TOOLS = new Set([
  'agent.plan',
  'agent.finish',
  'agent.result',
  'tools.load',
  ...catalogDiscoveryTools,
  'catalog.result',
  'session.evidence.read',
  'session.title'
]);
const RECENT_OBSERVATIONS = 128;

function trackProgress(tools: RunTools['tools'], seen: Set<string>): boolean {
  let advanced = false;
  for (const call of tools) {
    if (
      !call.succeeded ||
      call.unproven ||
      call.humanInput ||
      FRAMING_TOOLS.has(call.tool) ||
      isMetadataDiscovery(call.tool)
    )
      continue;
    const tool = currentCapabilityId(call.tool);
    if (goalResultFailed(call.value, tool)) continue;
    let digest = call.observation;
    // A read plan allocates fresh delegation and child run IDs even for identical results.
    if (tool === 'agent.executePlan') {
      const plan = call.value as { status?: string; resultDigest?: string } | null;
      if (plan?.status !== 'succeeded' || typeof plan.resultDigest !== 'string') continue;
      digest = plan.resultDigest.replace(/^sha256:/, '');
    }
    if (digest === undefined) {
      // Writes and historical successes without an observation retain their original semantics.
      advanced = true;
    } else if (/^[a-f0-9]{64}$/.test(digest)) {
      if (!seen.delete(digest)) advanced = true;
      seen.add(digest);
    }
  }
  return advanced;
}

export const askedBlockingQuestion = (tools: RunTools['tools']): boolean =>
  tools.some(
    (call) =>
      call.humanInput === true &&
      call.succeeded &&
      (call.value as { awaitingHuman?: unknown } | null)?.awaitingHuman === true
  );

/** The round this run answered, when the goal engine submitted it. */
function goalRoundOf(input: SessionInputRecord, run: Pick<RunFacts, 'runId'>): GoalFence | null {
  if (
    input.kind !== 'advance' ||
    input.actorType !== 'service' ||
    input.actorId !== 'goal-continuation'
  )
    return null;
  if ((input.claim as { claimedByRun?: unknown } | undefined)?.claimedByRun !== run.runId)
    return null;
  return goalAdmissionFence({
    type: input.actorType,
    id: input.actorId,
    authorityCeiling: input.authorityCeiling
  });
}

async function wakeRecorded(
  store: SessionStore,
  scope: { tenantId: string },
  sessionId: string,
  goalId: string,
  inputId: string,
  wake: number
): Promise<boolean> {
  let afterSeq = -1;
  for (;;) {
    const batch = await store.listEvents(scope, sessionId, { afterSeq, limit: 200 });
    const woke = batch.events.some((event) => {
      const payload = event.payload as { goalId?: string; inputId?: string; wake?: number } | null;
      return (
        event.type === 'goal.woken' &&
        payload?.goalId === goalId &&
        payload.inputId === inputId &&
        payload.wake === wake
      );
    });
    if (woke || batch.events.length < 200) return woke;
    afterSeq = batch.lastSeq;
  }
}

/** The run that set the goal and every round since: work any of them delegated belongs to it. */
async function goalRuns(
  options: GoalSettleOptions,
  goal: SessionGoalRecord,
  sourceInputSeq: number
): Promise<Set<string>> {
  const runs = new Set([options.run.runId]);
  let afterSeq = sourceInputSeq - 1;
  for (;;) {
    const inputs = await options.admission.listInputs(options.scope, options.sessionId, {
      afterSeq,
      limit: 1000
    });
    for (const input of inputs) {
      const runId = (input.claim as { claimedByRun?: unknown } | null)?.claimedByRun;
      if (typeof runId !== 'string') continue;
      if (input.inputSeq === sourceInputSeq || goalRoundOf(input, { runId })?.goalId === goal.id)
        runs.add(runId);
    }
    if (inputs.length < 1000) return runs;
    afterSeq = inputs.at(-1)!.inputSeq;
  }
}

/** Apply the run's last finalization: `deferred` keeps the goal as is, `unverified` is a claim the ledger contradicts. */
async function completeFromFinish(
  options: GoalSettleOptions,
  settled: {
    session: SessionRecord;
    input: SessionInputRecord;
    goal: SessionGoalRecord;
    sourceInputSeq: number;
    owner: string;
    tools: RunTools;
  }
): Promise<FinishCheck> {
  const { goals, scope, sessionId, run, now } = options;
  const { session, input, goal, sourceInputSeq, owner, tools } = settled;
  const finish = tools.finishes[0];
  const value = finish?.value as FinishValue | null | undefined;
  if (value?.status === 'blocked') return 'deferred';
  if (!finish || value?.status !== 'completed') return 'deferred';
  const parsed = sessionGoalCompletionReportSchema.safeParse(value.goalCompletion?.report);
  if (!parsed.success || parsed.data.objective !== goal.objective) return 'unverified';
  let evidence;
  try {
    evidence = await goalCompletionEvidence(
      parsed.data,
      async (id) => {
        if (tools.receipts.has(id)) return tools.receipts.get(id) ?? null;
        return run.executionKind === 'harness'
          ? (tools.receipts.get(`tool:${id}`) ?? null)
          : (tools.aliases.get(id) ?? null);
      },
      options.currentCodingSource
        ? (root, id, digest) =>
            options.currentCodingSource!(
              { tenantId: scope.tenantId, userId: owner },
              sessionId,
              root,
              id,
              digest
            )
        : undefined,
      (id) => run.tools?.find((tool) => tool.capability === id)?.sessionRole,
      goalCompletionScope(goal, parsed.data, run.goalAttachmentVersions)
    );
  } catch {
    return 'unverified';
  }
  // JSON stores may reorder object keys; identity, value and array order stay authoritative.
  if (
    !requireDefaultAgentProtocolDeepEqual().deepStrictEqual(
      evidence,
      value.goalCompletion?.evidence
    )
  )
    return 'unverified';
  let reviewDecisionId: string | undefined;
  if (goal.authorization?.acceptance?.semanticReview) {
    const review = value.goalCompletion?.review;
    if (
      run.executionKind !== 'harness' ||
      typeof review?.decisionId !== 'string' ||
      !review.decisionId ||
      typeof review.modelCallId !== 'string' ||
      typeof value.summary !== 'string' ||
      value.goalCompletion?.reviewDigest !==
        executionValueDigest({
          ...review,
          runId: run.runId,
          callId: finish.callId,
          summary: value.summary,
          report: parsed.data,
          evidence
        })
    )
      return 'unverified';
    const judgment = run.nativeCalls?.find(
      (call) =>
        call.runId === run.runId &&
        call.kind === 'model' &&
        call.callId === review.modelCallId &&
        (call.requestPurpose ?? call.modelInput?.request.purpose) === 'tool-review'
    );
    if (judgment?.dispatchState !== 'completed' || judgment.receipt?.outcome !== 'succeeded')
      return 'unverified';
    const response = judgment.receipt.result as
      { text?: unknown; finish?: { kind?: unknown }; toolCalls?: unknown } | undefined;
    if (
      response?.finish?.kind !== 'stop' ||
      !Array.isArray(response.toolCalls) ||
      response.toolCalls.length ||
      parseReviewAnswer(GOAL_COMPLETION_DECISION, response.text)?.choice !== 'accept'
    )
      return 'unverified';
    reviewDecisionId = review.decisionId;
  }
  // A root's finish does not settle work delegated to children or descendants.
  const delegated = (await options.delegations?.listDelegations(scope, sessionId)) ?? [];
  const settledStates = ['settled', 'failed', 'canceled'];
  const descendants = delegated.every((task) => settledStates.includes(task.state))
    ? new Set<string>()
    : await goalRuns(options, goal, sourceInputSeq);
  for (let changed = true; changed;) {
    changed = false;
    for (const task of delegated) {
      if (!descendants.has(task.parentRunId)) continue;
      if (!settledStates.includes(task.state)) return 'deferred';
      if (task.childRunId && !descendants.has(task.childRunId)) {
        descendants.add(task.childRunId);
        changed = true;
      }
    }
  }
  const completion: SessionGoalCompletion = {
    kind: 'agent_reported',
    runId: run.runId,
    inputId: input.id,
    finishCallId: finish.callId,
    reportedAt: finish.at,
    objectiveDigest: historyContentDigest(goal.objective),
    report: parsed.data,
    ...(typeof reviewDecisionId === 'string' ? { reviewDecisionId } : {}),
    evidence
  };
  const eventId = `goal:${goal.id}:completed:${run.runId}:${finish.callId}`;
  await goals.updateGoal(scope, sessionId, goal.id, {
    expectedRevision: goal.revision,
    status: 'complete',
    nextWake: null,
    attention: null,
    completion,
    now,
    sessionFence: {
      controlRevision: session.controlRevision,
      policyRevision: session.policyRevision,
      stopEpoch: session.stopEpoch,
      nextInputSeq: session.nextInputSeq
    },
    event: {
      eventId,
      type: 'goal.updated',
      source: { kind: 'run', id: run.runId, eventId },
      actor: { type: 'service', id: 'goal-continuation' },
      itemId: `goal:${goal.id}`,
      payload: {
        goalId: goal.id,
        status: 'complete',
        completion,
        attention: null,
        sourceInputSeq
      },
      occurredAt: now
    }
  });
  return 'completed';
}

async function settleNaturalRound(
  options: GoalSettleOptions,
  input: SessionInputRecord,
  first: SessionGoalRecord,
  fence: GoalFence
): Promise<GoalSettleOutcome> {
  const { store, goals, scope, sessionId, run, now } = options;
  // A concurrent control or settle moves the goal's revision; settle on the fresh row.
  for (let attempt = 0; attempt < 3; attempt++) {
    const goal = attempt === 0 ? first : await goals.getGoal(scope, sessionId, first.id);
    if (!goal?.authorization || !isNaturalGoal(goal) || goal.status !== 'active') return SETTLED;
    // A retried pass must not count the same round twice.
    if (goal.authorization.round?.runId === run.runId) return SETTLED;
    const session = await store.getSession(scope, sessionId);
    if (!session || session.lifecycle !== 'open') return SETTLED;
    const members = await store.listMemberships(scope, sessionId);
    const owner = goal.authorization.principalId;
    const role = effectiveRole(members, 'human', owner);
    const position = readingPositionOf(session, members, 'human', owner);
    if (
      !role ||
      !roleAllows(role, 'input.submit') ||
      !position ||
      position.historyFromInputSeq > goal.authorization.sourceInputSeq
    )
      return SETTLED;
    // Settlement must not overtake the commit of the goal.woken event.
    if (!(await wakeRecorded(store, scope, sessionId, goal.id, input.id, fence.wake)))
      throw new Error('goal_wake_receipt_pending');
    try {
      // A stop ends the round even when its run had already finished.
      const stopped =
        run.status === 'canceled' || session.dispatchPaused || session.stopEpoch !== goal.stopEpoch;
      const prior = goal.authorization.round;
      const recent = prior?.wake === fence.wake - 1 ? prior.observations : undefined;
      const { controlRevision, policyRevision } = fence;
      const current =
        session.controlRevision === controlRevision &&
        session.policyRevision === policyRevision &&
        session.nextInputSeq === input.inputSeq + 1;
      const seen = new Set(
        current &&
          recent?.inputSeq === input.inputSeq - 1 &&
          recent.controlRevision === controlRevision &&
          recent.policyRevision === policyRevision
          ? recent.digests
          : []
      );
      let outcome: SessionGoalRoundOutcome;
      let settle:
        { failureReason?: SessionGoalAttention['reason']; delegationPending?: boolean } | undefined;
      // Retrying an unconfirmed effect in another run could perform it twice. Only an explicit resume may restart the goal.
      if (stopped || (run.status === 'failed' && run.failure?.code === 'unknown_side_effect'))
        outcome = 'interrupted';
      else if (run.status === 'failed') {
        outcome = 'failed';
        settle = { failureReason: goalRefusalReason(run.failure?.code ?? '') };
      } else {
        const tools = collectRunTools(run);
        const advanced = trackProgress(tools.tools, seen);
        const value = tools.finishes[0]?.value as FinishValue | null | undefined;
        const claimsCompletion =
          value?.status === 'completed' &&
          typeof value.goalCompletion === 'object' &&
          value.goalCompletion !== null;
        if (value?.status === 'blocked') outcome = 'blocked';
        else if (askedBlockingQuestion(tools.tools)) outcome = 'asked';
        else if (!claimsCompletion) outcome = advanced ? 'continued' : 'stalled';
        else if (!current) {
          // A newer input may change the objective; the next round judges the claim again.
          outcome = 'continued';
        } else {
          const check = await completeFromFinish(options, {
            session,
            input,
            goal,
            sourceInputSeq: goal.authorization.sourceInputSeq,
            owner,
            tools
          });
          if (check === 'completed') return SETTLED;
          outcome = check === 'deferred' ? 'continued' : 'stalled';
          if (check === 'deferred') settle = { delegationPending: true };
        }
      }
      const due = await recordGoalRound(
        goals,
        scope,
        sessionId,
        goal,
        {
          wake: fence.wake,
          outcome,
          runId: run.runId,
          ...(seen.size
            ? {
                observations: {
                  inputSeq: input.inputSeq,
                  controlRevision,
                  policyRevision,
                  digests: [...seen].slice(-RECENT_OBSERVATIONS)
                }
              }
            : {})
        },
        now,
        settle
      );
      return due ? REARMED : SETTLED;
    } catch (error) {
      if (error instanceof SessionError && error.code === 'goal_revision_conflict') continue;
      throw error;
    }
  }
  return SETTLED;
}

/** A person's turn, or a turn carried on their behalf, moves natural goals: release one that waited for an answer, a decision or a reviewed plan; hold one while the turn asked a blocking question or an implementation plan awaits review; pull a waiting round forward. */
async function settleAfterTurn(
  options: GoalSettleOptions,
  input: SessionInputRecord
): Promise<GoalSettleOutcome> {
  const { store, goals, admission, scope, sessionId, run, now } = options;
  if (
    (input.kind !== 'advance' && input.kind !== 'queue') ||
    !['succeeded', 'failed'].includes(run.status)
  )
    return SETTLED;
  const ceiling = input.authorityCeiling as {
    continuationRunId?: unknown;
    onBehalfOf?: { userId?: unknown };
    executionOptions?: { taskMode?: unknown };
  } | null;
  const represented =
    typeof ceiling?.onBehalfOf?.userId === 'string' ? ceiling.onBehalfOf.userId : null;
  const carried =
    represented !== null &&
    ((input.actorType === 'service' &&
      input.actorId === 'delegation' &&
      typeof ceiling?.continuationRunId === 'string') ||
      (input.actorType === 'service' &&
        input.actorId === 'task-handoff' &&
        ceiling?.executionOptions?.taskMode === 'plan'));
  if (input.actorType !== 'human' && !carried) return SETTLED;
  const principalId = input.actorType === 'human' ? input.actorId : represented;
  if (principalId === null) return SETTLED;
  const mine = (await goals.listGoals(scope, sessionId)).filter(
    (goal) =>
      goal.authorization &&
      isNaturalGoal(goal) &&
      ['active', 'paused'].includes(goal.status) &&
      goal.authorization.principalId === principalId
  );
  if (mine.length === 0) return SETTLED;
  const session = await store.getSession(scope, sessionId);
  if (!session || session.lifecycle !== 'open') return SETTLED;
  const tools = collectRunTools(run);
  const asked = run.status === 'succeeded' && askedBlockingQuestion(tools.tools);
  const [pending, later] = await Promise.all([
    asked
      ? []
      : admission.listInputs(scope, sessionId, {
          afterSeq: input.inputSeq,
          pendingOnly: true,
          limit: 20
        }),
    admission.listInputs(scope, sessionId, { afterSeq: input.inputSeq, limit: 20 })
  ]);
  const idle =
    !asked &&
    !(await admission.liveRootRun(scope, sessionId)) &&
    pending.every((entry) => entry.kind === 'context');
  const planTurn = ceiling?.executionOptions?.taskMode === 'plan' || run.taskMode === 'plan';
  const proposal = input.actorType === 'human' ? taskHandoffOfRun(tools) : null;
  const adopted = run.adoptedSteerInputIds ?? [];
  const planAwaitingReview =
    run.status === 'succeeded' &&
    planTurn &&
    typeof run.output === 'string' &&
    !!run.output.trim() &&
    !asked &&
    !later.some((entry) => entry.kind !== 'context' && !adopted.includes(entry.id));
  let due = false;
  for (const goal of mine) {
    const reason = goal.attention?.kind === 'blocked' ? goal.attention.reason : null;
    let effect: NaturalGoalTurnEffect | null = null;
    if (asked) effect = 'hold';
    else if (planAwaitingReview || proposal?.mode === 'plan') {
      if (
        goal.status === 'active' ||
        reason === 'awaiting_answer' ||
        reason === 'needs_user' ||
        reason === 'plan_review'
      )
        effect = 'hold_plan';
    } else if (goal.status === 'paused') {
      if (
        (reason === 'awaiting_answer' || reason === 'needs_user' || reason === 'plan_review') &&
        !planTurn &&
        !session.dispatchPaused &&
        session.stopEpoch === goal.stopEpoch
      )
        effect = 'release';
    } else if (idle && (goal.nextWake === null || goal.nextWake.getTime() > now.getTime()))
      effect = 'rearm';
    if (!effect) continue;
    try {
      due = (await settleNaturalGoalAfterTurn(goals, scope, goal, effect, now)) || due;
    } catch (error) {
      if (!(error instanceof SessionError && error.code === 'goal_revision_conflict')) throw error;
    }
  }
  return due && idle ? REARMED : SETTLED;
}

/** Converge a committed finish receipt before input settlement removes the recovery work. */
export async function reconcileSessionGoalCompletion(
  options: GoalSettleOptions
): Promise<GoalSettleOutcome> {
  const { store, goals, admission, scope, sessionId, run, now } = options;
  if (
    !['succeeded', 'failed', 'canceled'].includes(run.status) ||
    run.runRole === 'child' ||
    !run.answeringInputSeq
  )
    return SETTLED;
  const [input] = await admission.listInputs(scope, sessionId, {
    afterSeq: run.answeringInputSeq - 1,
    limit: 1,
    withAuthorityCeiling: true
  });
  if (!input || input.inputSeq !== run.answeringInputSeq) return SETTLED;
  const fence = goalRoundOf(input, run);
  if (!fence) return settleAfterTurn(options, input);
  const goal = await goals.getGoal(scope, sessionId, fence.goalId);
  if (!goal?.authorization) return SETTLED;
  if (isNaturalGoal(goal)) return settleNaturalRound(options, input, goal, fence);
  if (!['active', 'budget_exhausted'].includes(goal.status)) return SETTLED;
  if (run.status !== 'succeeded' && !goal.authorization.calendarWatch) return SETTLED;
  const session = await store.getSession(scope, sessionId);
  if (
    !session ||
    session.lifecycle !== 'open' ||
    session.dispatchPaused ||
    session.stopEpoch !== goal.stopEpoch ||
    (!goal.authorization.calendarWatch &&
      (session.controlRevision !== fence.controlRevision ||
        session.policyRevision !== fence.policyRevision ||
        session.nextInputSeq !== input.inputSeq + 1))
  )
    return SETTLED;
  const members = await store.listMemberships(scope, sessionId);
  const owner = goal.authorization.principalId;
  const role = effectiveRole(members, 'human', owner);
  const position = readingPositionOf(session, members, 'human', owner);
  if (
    (goal.authorization.calendarWatch &&
      (session.ownerType !== 'human' || session.ownerId !== owner)) ||
    !role ||
    !roleAllows(role, 'input.submit') ||
    !position ||
    position.historyFromInputSeq > goal.authorization.sourceInputSeq
  )
    return SETTLED;
  if (!(await wakeRecorded(store, scope, sessionId, goal.id, input.id, fence.wake)))
    throw new Error('goal_wake_receipt_pending');
  if (goal.authorization.calendarWatch) {
    const decision = goal.authorization.calendarDecision;
    if (
      !decision ||
      decision.phase !== 'admitted' ||
      decision.wake !== fence.wake ||
      goal.status !== 'active'
    )
      return SETTLED;
    const cmd = decision.arguments;
    const capability = selectedGoalOperation(goal)?.capability;
    const receipt = run.nativeCalls?.find((call) => {
      if (
        run.executionKind !== 'harness' ||
        call.runId !== run.runId ||
        call.kind !== 'tool' ||
        !capability ||
        call.providerOrTool !== capability ||
        call.dispatchState !== 'completed' ||
        call.receipt?.outcome !== 'succeeded' ||
        !call.intent?.arguments ||
        executionValueDigest(call.intent.arguments) !== executionValueDigest(cmd)
      )
        return false;
      const result = call.receipt.result as
        | {
            value?: {
              event?: { id?: string; sourceId?: string; startsAt?: string; endsAt?: string };
            };
            verification?: { outcome?: string };
          }
        | undefined;
      const event = result?.value?.event;
      return (
        result?.verification?.outcome === 'verified' &&
        event?.id === cmd.eventId &&
        event.sourceId === cmd.sourceId &&
        Date.parse(event.startsAt ?? '') === Date.parse(cmd.changes.time.startsAt) &&
        Date.parse(event.endsAt ?? '') === Date.parse(cmd.changes.time.endsAt)
      );
    });
    // Accounting for an already settled write cannot grant another operation.
    // A changed session authority pauses the original goal, even after members return.
    const authorityChanged =
      session.controlRevision !== fence.controlRevision ||
      session.policyRevision !== fence.policyRevision ||
      !privateCalendarOwner(session, members, owner);
    const reason = authorityChanged
      ? 'calendar_watch_authority_changed'
      : receipt
        ? null
        : 'calendar_change_unconfirmed';
    const attention: SessionGoalAttention | null = reason
      ? { kind: 'blocked' as const, reason, occurredAt: now.toISOString() }
      : null;
    const status = attention ? ('paused' as const) : ('active' as const);
    const authorization = {
      ...goal.authorization,
      calendarDecision: {
        ...decision,
        phase: receipt ? ('applied' as const) : ('unconfirmed' as const),
        runId: run.runId,
        ...(receipt ? { receiptCallId: receipt.callId } : {})
      }
    };
    if (attention) delete authorization.calendarConflictDigest;
    const eventId = `goal:${goal.id}:calendar-result:${decision.revision}`;
    await goals.updateGoal(scope, sessionId, goal.id, {
      authorization,
      attention,
      status,
      nextWake: attention ? null : now,
      expectedRevision: goal.revision,
      now,
      sessionFence: {
        controlRevision: session.controlRevision,
        policyRevision: session.policyRevision,
        stopEpoch: session.stopEpoch,
        nextInputSeq: session.nextInputSeq
      },
      event: {
        eventId,
        type: 'goal.updated',
        source: { kind: 'run', id: run.runId, eventId },
        actor: { type: 'service', id: 'goal-continuation' },
        audience: 'owner',
        itemId: `goal:${goal.id}`,
        payload: {
          goalId: goal.id,
          status,
          attention,
          runId: run.runId,
          calendarDecisionRevision: decision.revision,
          ...(receipt ? { receiptCallId: receipt.callId } : {}),
          sourceInputSeq: goal.authorization.sourceInputSeq
        },
        occurredAt: now
      }
    });
    return SETTLED;
  }
  if (run.status !== 'succeeded') return SETTLED;
  await completeFromFinish(options, {
    session,
    input,
    goal,
    sourceInputSeq: goal.authorization.sourceInputSeq,
    owner,
    tools: collectRunTools(run)
  });
  return SETTLED;
}
