/**
 * US06 goal continuation: a goal produces CONTROLLED follow-on inputs only —
 * never a hidden loop, never a side channel around admission (contract §5.2,
 * R09/G02). Every wake goes through SessionService.submit with a deterministic
 * token (`goal:{goalId}:wake:{n}`), so a crash between submit, event and goal
 * update heals on the next pass: the token dedups the input, the event dedups
 * by id, and the goal row moves under revision CAS. Waits and wakes are
 * durable (session_goals.next_wake); the session's stop epoch gates revival —
 * a goal carved before a stop/continue cycle never silently comes back.
 *
 * A natural goal (no quota, no pacing plan) uses the same admission path for
 * every round. It ends when the assistant reports the objective complete, and
 * pauses for a person's stop, a blocking question, a blocked report, two
 * rounds without work or three failed rounds.
 */

import { requireDefaultSessionsHash } from './platform-hash.js';
import { resolveGoalAcceptance } from './goal-acceptance.js';
export { resolveGoalAcceptance } from './goal-acceptance.js';
import { isEntityId, newEntityId } from '@keeco/ids';
import {
  sessionGoalAcceptanceSchema,
  modelSpendSchema,
  sessionModelBudgetSchema,
  type SessionModelBudget,
  sessionGoalExecutionSchema,
  storedSessionGoalExecutionSchema,
  sessionGoalCalendarWatchSchema,
  sessionGoalCalendarChoiceSchema,
  sameLocalOwnerExecutionAuthority,
  type SessionGoalCalendarChoice,
  type SessionGoalAcceptance,
  type SessionGoalCalendarWatch,
  sessionGoalSourceSchema,
  type SessionGoalExecution,
  type SessionGoalSource,
  type SessionGoalAttention,
  type SessionGoalCompletion,
  type LocalOwnerExecutionProof
} from '@keeco/contracts';
import type {
  AppendEventInput,
  SessionEventRow,
  SessionStore,
  SessionTenantScope
} from './ports.js';
import type { SessionActorRef } from './admission.js';
import { SessionError, stopEpochMatches, effectiveRole, roleAllows } from './domain.js';
import { contentVisible, privateCalendarOwner, readingPositionOf } from './policy.js';
import type { SessionService } from './service.js';

export type SessionGoalStatus = 'active' | 'paused' | 'complete' | 'stopped' | 'budget_exhausted';

export interface SessionGoalQuota {
  maxWakes?: number;
  /** Lifetime native language-model tokens, shared by continuations and children. */
  maxTokens?: number;
  modelSpend?: SessionModelBudget['modelSpend'];
  /** Maximum elapsed time for admitting continuations, including pauses.
   * Does not cancel an already admitted run or imply a model token budget. */
  maxElapsedMs?: number;
}

export interface GoalCalendarSlot {
  eventId: string;
  sourceId: string;
  revisionAt: string;
  startsAt: string;
  endsAt: string;
}
export interface GoalCalendarDecision {
  revision: number;
  /** Earlier admitted decisions retain the authority revisions on their original input. */
  controlRevision?: number;
  policyRevision?: number;
  wake: number;
  phase: 'pending' | 'admitted' | 'applied' | 'unconfirmed';
  runId?: string;
  receiptCallId?: string;
  peer: GoalCalendarSlot;
  arguments: {
    sourceId: string;
    eventId: string;
    expectedRevisionAt: string;
    changes: { time: SessionGoalCalendarChoice['time'] };
  };
}

export interface SessionGoalAuthorization {
  /** Natural goals have no wake quota. Their accepted input may still cap all inference. */
  modelBudget?: SessionModelBudget;
  acceptance?: SessionGoalAcceptance;
  /** Non-secret trusted-host proof retained with the original human delegation. */
  localOwnerAuthentication?: LocalOwnerExecutionProof;
  /** Retained user selections; reauthorized at each wake, never copied as a binding. */
  execution?: SessionGoalExecution;
  executionOptions?: import('@keeco/contracts').SessionExecutionOptions;
  principalId: string;
  historyFromInputSeq: number;
  sourceInputSeq: number;
  policyRevision: number;
  creationDigest?: string;
  calendarWatch?: SessionGoalCalendarWatch;
  /** Digest of the last reported overlap; cleared after the observed overlap ends. */
  calendarConflictDigest?: string;
  calendarDecision?: GoalCalendarDecision;
  /** Last settled round of a natural goal; drives the stall and failure guards. */
  round?: SessionGoalRound;
}

export type SessionGoalRoundOutcome =
  'continued' | 'failed' | 'stalled' | 'interrupted' | 'blocked' | 'asked' | 'completed';

/** A successful tool dispatch can still report a failed operation. */
export function goalResultFailed(value: unknown, tool: string): boolean {
  const shell = tool === 'shell.run' || tool === 'shell.wait';
  const process = tool === 'project.process.run' || shell;
  if (!value || typeof value !== 'object') return process;
  const data = value as Record<string, unknown>;
  if (process) {
    const command =
      data.result === undefined ? data : (data.result as Record<string, unknown> | null);
    if (
      ((shell || data.result !== undefined) && data.status !== 'completed') ||
      command?.exitCode !== 0 ||
      command.timedOut === true ||
      command.canceled === true ||
      command.cancelled === true ||
      command.signal != null ||
      data.sourceCurrent === false ||
      data.sourceCurrent === null
    )
      return true;
  }
  return (
    data.ok === false ||
    data.success === false ||
    data.timedOut === true ||
    data.canceled === true ||
    data.cancelled === true ||
    (data.exitCode !== undefined && data.exitCode !== 0) ||
    (typeof data.status === 'string' &&
      ['failed', 'canceled', 'cancelled', 'error', 'interrupted'].includes(data.status))
  );
}

export interface SessionGoalRound {
  wake: number;
  outcome: SessionGoalRoundOutcome;
  /** Read digests can carry over only between adjacent wakes under the same authority. */
  observations?: {
    inputSeq: number;
    controlRevision: number;
    policyRevision: number;
    digests: string[];
  };
  /** Consecutive rounds with this outcome. */
  streak: number;
  /** Consecutive failed or stalled rounds, in any mix. */
  unproductive?: number;
  /** Consecutive rounds that finished while delegated work was still running. */
  waits?: number;
  at: string;
  runId: string;
}

/** A natural goal carries neither a quota nor a pacing plan. */
export function isNaturalGoal(
  goal: Pick<SessionGoalRecord, 'quota' | 'continuationPolicy'>
): boolean {
  return goal.quota === null && goal.continuationPolicy === null;
}

export const NATURAL_GOAL_FAILURE_LIMIT = 3;
export const NATURAL_GOAL_STALL_LIMIT = 2;
const NATURAL_GOAL_FAILURE_RETRY_MS = [15_000, 60_000] as const;
export function naturalGoalFailureRetryMs(streak: number): number {
  const [first = 15_000, second = first * 4] = NATURAL_GOAL_FAILURE_RETRY_MS;
  return streak <= 1 ? first : second;
}
/** Recovery cadence only: settling a round re-arms the next one at once. */
export const NATURAL_GOAL_FALLBACK_MS = 300_000;
/** Each re-check of running delegated work costs a model round, so the delay doubles. */
export function naturalGoalDelegationWaitMs(waits: number): number {
  return Math.min(15_000 * 2 ** (waits - 1), NATURAL_GOAL_FALLBACK_MS);
}

export interface SessionGoalRecord {
  completion?: SessionGoalCompletion | null;
  attention?: SessionGoalAttention | null;
  id: string;
  sessionId: string;
  tenantId: string;
  /** Optimistic concurrency: updates must present the revision they read. */
  revision: number;
  objective: string;
  status: SessionGoalStatus;
  nextWake: Date | null;
  /** Session stop epoch at creation — the revival gate (start-epoch rule). */
  stopEpoch: number;
  quota: SessionGoalQuota | null;
  continuationPolicy: { intervalMs?: number; maxWakes?: number } | null;
  authorization?: SessionGoalAuthorization | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateGoalInput {
  modelBudget?: SessionModelBudget;
  acceptance?: SessionGoalAcceptance;
  calendarWatch?: SessionGoalCalendarWatch;
  execution?: SessionGoalExecution;
  sourceInput?: SessionGoalSource;
  /** Server-issued one-use credential, consumed with the goal row. */
  creationToken?: string;
  goalId: string;
  objective: string;
  /** Session stop epoch carved at creation — the revival gate. */
  stopEpoch: number;
  /** First wake; absent = the goal waits for an explicit nudge. */
  nextWake?: Date | null;
  quota?: SessionGoalQuota | null;
  continuationPolicy?: { intervalMs?: number; maxWakes?: number } | null;
  authorization?: SessionGoalAuthorization | null;
  now: Date;
}

export interface UpdateGoalPatch {
  authorization?: SessionGoalAuthorization;
  completion?: SessionGoalCompletion | null;
  /** Fence automated completion against new inputs and concurrent session controls. */
  sessionFence?: {
    policyRevision: number;
    controlRevision: number;
    stopEpoch: number;
    nextInputSeq: number;
  };
  attention?: SessionGoalAttention | null;
  /** Persisted atomically with the goal CAS. */
  event?: AppendEventInput;
  events?: readonly AppendEventInput[];
  expectedRevision: number;
  status?: SessionGoalStatus;
  /** Re-carves the revival gate; only an explicit human continue sets it. */
  stopEpoch?: number;
  nextWake?: Date | null;
  now: Date;
}

/**
 * Goal persistence. Implemented by the same SqlSessionStore /
 * InMemorySessionStore that implements the session stores.
 */
export interface SessionGoalStore {
  createGoal(
    scope: SessionTenantScope,
    sessionId: string,
    input: CreateGoalInput
  ): Promise<SessionGoalRecord>;
  /** CAS on revision; a stale revision refuses rather than overwriting. */
  updateGoal(
    scope: SessionTenantScope,
    sessionId: string,
    goalId: string,
    patch: UpdateGoalPatch
  ): Promise<SessionGoalRecord>;
  getGoal(
    scope: SessionTenantScope,
    sessionId: string,
    goalId: string
  ): Promise<SessionGoalRecord | null>;
  listGoals(scope: SessionTenantScope, sessionId: string): Promise<SessionGoalRecord[]>;
  /** Scheduler scan across sessions — the caller receives each goal's scope. */
  listDueGoals(
    now: Date,
    limit: number
  ): Promise<Array<{ tenantId: string; sessionId: string; goal: SessionGoalRecord }>>;
}

export interface GoalWakeOutcome {
  readonly goalId: string;
  readonly outcome:
    | 'observed'
    | 'needs_attention'
    | 'woken'
    | 'skipped_not_due'
    | 'waiting_for_idle'
    | 'skipped_lifecycle'
    | 'skipped_stop_epoch'
    | 'complete'
    | 'budget_exhausted'
    | 'submit_refused'
    /** Another worker won the goal row's revision CAS — it owns this wake. */
    | 'conflict'
    /** Unexpected store failure; the next pass retries the same token. */
    | 'error';
  readonly message?: string;
}

const GOAL_ACTOR: SessionActorRef = { type: 'service', id: 'goal-continuation' };

const wakeToken = (goalId: string, wake: number): string => `goal:${goalId}:wake:${wake}`;

export function selectedGoalOperation(goal: SessionGoalRecord) {
  const choice = goal.authorization?.calendarDecision;
  if (!choice) return;
  return {
    capability: 'agenda.events.update',
    revision: choice.revision,
    arguments: choice.arguments
  };
}

export function goalWakeText(goal: SessionGoalRecord, wake: number): string {
  const operation = selectedGoalOperation(goal);
  if (operation && goal.authorization?.calendarDecision?.wake === wake)
    return `执行用户已确认的一次改期。请调用 ${operation.capability}，各字段逐项使用工具定义中唯一允许的值。依据工具回执报告是否改期。`;
  const acceptance = goal.authorization?.acceptance;
  return (
    `[goal continuation ${wake}] ${goal.objective}` +
    (acceptance
      ? `\n[Goal evidence requirements, separate from objective] ${JSON.stringify(acceptance)}`
      : '')
  );
}

/**
 * Settle one round of a natural goal. The round record, a pause and its event
 * share the goal row's CAS, so a lost CAS only means a human control or
 * another settle already moved the goal. Returns whether the goal stays
 * active and is due now, so the caller can start the next round at once.
 */
export async function recordGoalRound(
  goals: SessionGoalStore,
  scope: SessionTenantScope,
  sessionId: string,
  goal: SessionGoalRecord,
  round: Pick<SessionGoalRound, 'wake' | 'outcome' | 'runId' | 'observations'>,
  now: Date,
  settle?: {
    failureReason?: SessionGoalAttention['reason'];
    delegationPending?: boolean;
  }
): Promise<boolean> {
  const grant = goal.authorization;
  if (!grant) return false;
  const prior = grant.round?.wake === round.wake - 1 ? grant.round : undefined;
  const streak = prior?.outcome === round.outcome ? prior.streak + 1 : 1;
  const idle = (outcome?: SessionGoalRoundOutcome) => outcome === 'failed' || outcome === 'stalled';
  const unproductive = idle(round.outcome)
    ? 1 + (prior?.unproductive ?? (idle(prior?.outcome) ? prior!.streak : 0))
    : 0;
  const waits = settle?.delegationPending ? 1 + (prior?.waits ?? 0) : 0;
  const exhausted = unproductive >= NATURAL_GOAL_FAILURE_LIMIT;
  const attention: SessionGoalAttention | null =
    round.outcome === 'asked'
      ? { kind: 'blocked', reason: 'awaiting_answer', occurredAt: now.toISOString() }
      : round.outcome === 'blocked'
        ? { kind: 'blocked', reason: 'needs_user', occurredAt: now.toISOString() }
        : round.outcome === 'failed' && exhausted
          ? {
              kind: 'execution_failed',
              reason: settle?.failureReason ?? 'execution_unavailable',
              occurredAt: now.toISOString()
            }
          : round.outcome === 'stalled' && (exhausted || streak >= NATURAL_GOAL_STALL_LIMIT)
            ? { kind: 'blocked', reason: 'no_progress', occurredAt: now.toISOString() }
            : null;
  const paused = attention !== null || round.outcome === 'interrupted';
  const nextWake = paused
    ? null
    : round.outcome === 'failed'
      ? new Date(now.getTime() + naturalGoalFailureRetryMs(streak))
      : waits
        ? new Date(now.getTime() + naturalGoalDelegationWaitMs(waits))
        : now;
  const recorded: SessionGoalRound = {
    ...round,
    streak,
    ...(unproductive ? { unproductive } : {}),
    ...(waits ? { waits } : {}),
    at: now.toISOString()
  };
  await goals.updateGoal(scope, sessionId, goal.id, {
    authorization: { ...grant, round: recorded },
    expectedRevision: goal.revision,
    ...(paused ? { status: 'paused' as const, attention } : {}),
    nextWake,
    now,
    ...(paused ? { event: goalStateEvent(sessionId, goal, 'paused', attention, now) } : {})
  });
  return nextWake !== null && nextWake <= now;
}

/** What a person's settled turn means for a natural goal that waited on them. */
export type NaturalGoalTurnEffect = 'rearm' | 'release' | 'hold' | 'hold_plan';

/**
 * Move a natural goal after a person's turn. `rearm` starts a round that was
 * waiting for the session, `release` resumes a goal that waited for this
 * answer, decision or reviewed plan, `hold` pauses it when the turn itself
 * ended with a blocking question and `hold_plan` keeps it from starting a
 * round while an implementation plan awaits the person's review. Status,
 * attention and the `goal.updated` event share the goal row's CAS; a lost CAS
 * only means a human control or a settle already moved the goal. Returns
 * whether the goal is active and due now.
 */
export async function settleNaturalGoalAfterTurn(
  goals: SessionGoalStore,
  scope: SessionTenantScope,
  goal: SessionGoalRecord,
  effect: NaturalGoalTurnEffect,
  now: Date
): Promise<boolean> {
  if (!goal.authorization || !isNaturalGoal(goal)) return false;
  const waiting = goal.attention?.kind === 'blocked' ? goal.attention : null;
  let next: {
    status: 'active' | 'paused';
    attention: SessionGoalAttention | null;
    nextWake: Date | null;
  };
  if (effect === 'hold') {
    if (goal.status !== 'active') return false;
    next = {
      status: 'paused',
      attention: { kind: 'blocked', reason: 'awaiting_answer', occurredAt: now.toISOString() },
      nextWake: null
    };
  } else if (effect === 'release') {
    if (goal.status !== 'paused' || !waiting) return false;
    next = { status: 'active', attention: null, nextWake: now };
  } else if (effect === 'hold_plan') {
    if (goal.status === 'paused' && waiting?.reason === 'plan_review') return false;
    next = {
      status: 'paused',
      attention: { kind: 'blocked', reason: 'plan_review', occurredAt: now.toISOString() },
      nextWake: null
    };
  } else {
    if (goal.status !== 'active') return false;
    if (goal.nextWake !== null && goal.nextWake <= now) return true;
    next = { status: 'active', attention: goal.attention ?? null, nextWake: now };
  }
  try {
    await goals.updateGoal(scope, goal.sessionId, goal.id, {
      expectedRevision: goal.revision,
      status: next.status,
      attention: next.attention,
      nextWake: next.nextWake,
      now,
      ...(next.status === goal.status && next.attention === goal.attention
        ? {}
        : { event: goalStateEvent(goal.sessionId, goal, next.status, next.attention, now) })
    });
  } catch (error) {
    if (error instanceof SessionError && error.code === 'goal_revision_conflict') return false;
    throw error;
  }
  return next.status === 'active';
}

function goalStateEvent(
  sessionId: string,
  goal: SessionGoalRecord,
  status: 'active' | 'paused',
  attention: SessionGoalAttention | null,
  now: Date
): AppendEventInput {
  const eventId = `goal:${goal.id}:updated:${goal.revision + 1}`;
  return {
    eventId,
    type: 'goal.updated',
    source: { kind: 'session', id: sessionId, eventId },
    actor: GOAL_ACTOR,
    itemId: `goal:${goal.id}`,
    payload: {
      goalId: goal.id,
      status,
      attention,
      sourceInputSeq: goal.authorization?.sourceInputSeq
    },
    occurredAt: now
  };
}

/** Only bounded classifications cross into durable product diagnostics. */
export function goalRefusalReason(reason: string): SessionGoalAttention['reason'] {
  if (/^(model_|default_model_|connected_model_)/.test(reason)) return 'model_unavailable';
  if (/^(project_|local_project_)/.test(reason)) return 'project_unavailable';
  if (/^(resource_|attachment_|document_|knowledge_)/.test(reason)) return 'resources_unavailable';
  if (/^(plugin_|skill_|connector_|agent_|installation_|release_)/.test(reason))
    return 'capability_unavailable';
  if (
    /^(account_|credential_|principal_|permission_|goal_execution_)/.test(reason) ||
    /(_not_authorized|_authorization_changed)$/.test(reason)
  )
    return 'authorization_required';
  return 'execution_unavailable';
}

/**
 * The wake engine. One pass wakes every due goal at most once; steady-state
 * callers (the pump's scheduler lane, US11's worker loop) re-invoke on their
 * own cadence — this class owns no timers of its own.
 */
export type GoalCalendarObservation =
  | { kind: 'clear' }
  | { kind: 'unavailable' }
  | { kind: 'conflict'; digest: string; slots: GoalCalendarSlot[] };
export type GoalCalendarObserver = <T>(
  goal: SessionGoalRecord,
  bindings: SessionGoalCalendarWatch,
  record: (observation: GoalCalendarObservation) => Promise<T>
) => Promise<T>;

export class SessionGoalContinuation {
  private readonly observeCalendar: GoalCalendarObserver | undefined;
  private readonly store: SessionStore;
  private readonly goals: SessionGoalStore;
  private readonly sessions: SessionService;
  private readonly now: () => Date;
  private readonly canWake: (goal: SessionGoalRecord) => boolean | Promise<boolean>;

  constructor(deps: {
    store: SessionStore;
    goals: SessionGoalStore;
    sessions: SessionService;
    now?: () => Date;
    observeCalendar?: GoalCalendarObserver;
    /** Composition-owned residency selection; never supplied by a goal request. */
    canWake?: (goal: SessionGoalRecord) => boolean | Promise<boolean>;
  }) {
    this.observeCalendar = deps.observeCalendar;
    this.store = deps.store;
    this.goals = deps.goals;
    this.sessions = deps.sessions;
    this.now = deps.now ?? (() => new Date());
    this.canWake = deps.canWake ?? (() => true);
    deps.sessions.attachGoals(this);
  }

  /** A creation credential reserves its backend-issued identity. Old records
   * retain their original identity; never rewrite their history references. */
  async creationId(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string,
    token: string
  ) {
    if (actor.type !== 'human')
      throw new SessionError('goal_authorization_required', '目标需要用户授权。');
    const legacy = await this.goals.getGoal(scope, sessionId, `goal:${token}`);
    if (legacy?.authorization?.principalId === actor.id) return legacy.id;
    const id = await this.store.getDraftId(scope, actor.id, token);
    if (!id || !isEntityId(id)) throw new SessionError('draft_expired', '目标创建凭据已失效。');
    return id;
  }

  /** Create a goal and record the durable `goal.created` fact. */
  async createGoal(
    scope: SessionTenantScope,
    sessionId: string,
    input: CreateGoalInput & {
      actor: SessionActorRef;
    }
  ): Promise<SessionGoalRecord> {
    const session = await this.store.getSession(scope, sessionId);
    if (!session) throw new Error('goal creation requires a live session');
    const memberships = await this.store.listMemberships(scope, sessionId);
    const role = effectiveRole(memberships, input.actor.type, input.actor.id);
    const position = readingPositionOf(session, memberships, input.actor.type, input.actor.id);
    if (input.actor.type !== 'human' || !role || !roleAllows(role, 'input.submit') || !position)
      throw new SessionError('goal_authorization_required', '目标需要当前成员的明确授权。');
    if (session.lifecycle !== 'open' || session.dispatchPaused)
      throw new SessionError('session_not_writable', '会话当前不能开启目标续行。');
    if (
      input.creationToken &&
      input.goalId !== (await this.creationId(scope, input.actor, sessionId, input.creationToken))
    )
      throw new SessionError('goal_revision_conflict', '目标身份与服务器创建凭据不一致。');
    // A pacing plan has nothing to pace against without a quota.
    const natural = input.quota == null && input.continuationPolicy == null;
    const modelBudget = sessionModelBudgetSchema.optional().safeParse(input.modelBudget);
    const spend = modelSpendSchema.optional().safeParse(input.quota?.modelSpend);
    if (!modelBudget.success || !spend.success || (!natural && modelBudget.data))
      throw new SessionError('goal_authorization_required', '目标模型预算不合法。');
    if (!natural && input.quota == null)
      throw new SessionError('goal_authorization_required', '续行计划需要明确的续行配额。');
    const maxWakes = input.quota?.maxWakes ?? 1;
    const parsedExecution = sessionGoalExecutionSchema.optional().safeParse(input.execution);
    const parsedSource = sessionGoalSourceSchema.optional().safeParse(input.sourceInput);
    if (!parsedExecution.success || !parsedSource.success)
      throw new SessionError('goal_authorization_required', '目标执行选项不合法。');
    const execution = parsedExecution.data;
    const selected = execution?.attachmentVersionIds ?? [];
    const parsedAcceptance = sessionGoalAcceptanceSchema.optional().safeParse(input.acceptance);
    if (!parsedAcceptance.success)
      throw new SessionError('goal_authorization_required', '目标验收范围不合法。');
    const acceptance = resolveGoalAcceptance(input.objective, selected, parsedAcceptance.data);
    if (
      acceptance?.attachments &&
      (acceptance.attachments.some((item) => !selected.includes(item.attachmentId)) ||
        new Set(acceptance.attachments.map((item) => item.attachmentId)).size !==
          acceptance.attachments.length)
    )
      throw new SessionError(
        'goal_authorization_required',
        '目标验收范围只能包含已选择的附件，每份附件指定一次。'
      );
    const sourceInput = parsedSource.data;
    if (sourceInput) {
      if (!contentVisible(position, 'members', sourceInput.inputSeq))
        throw new SessionError('goal_authorization_required', '目标来源已不可读取。');
      await this.sessions.requireGoalSource(scope, input.actor, sessionId, sourceInput);
    }
    const maxElapsedMs = input.quota?.maxElapsedMs;
    const maxTokens = input.quota?.maxTokens;
    const plannedWakes = input.continuationPolicy?.maxWakes;
    const interval = input.continuationPolicy?.intervalMs;
    if (
      !natural &&
      (!Number.isSafeInteger(maxWakes) ||
        maxWakes < 1 ||
        maxWakes > 1000 ||
        (maxTokens !== undefined &&
          (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > 1_000_000_000)) ||
        (maxElapsedMs !== undefined &&
          (!Number.isSafeInteger(maxElapsedMs) ||
            maxElapsedMs < 60_000 ||
            maxElapsedMs > 2_592_000_000)) ||
        (plannedWakes !== undefined &&
          (!Number.isSafeInteger(plannedWakes) || plannedWakes < 1 || plannedWakes > maxWakes)) ||
        (interval !== undefined &&
          (!Number.isSafeInteger(interval) || interval < 1000 || interval > 86_400_000)))
    )
      throw new SessionError(
        'goal_authorization_required',
        '目标必须有明确且有限的续行配额和间隔。'
      );
    const localOwnerAuthentication = (
      input.actor.authorityCeiling as {
        localOwnerAuthentication?: LocalOwnerExecutionProof;
      } | null
    )?.localOwnerAuthentication;
    const watch = input.calendarWatch;
    if (
      watch &&
      (!sessionGoalCalendarWatchSchema.safeParse(watch).success ||
        !this.observeCalendar ||
        !privateCalendarOwner(session, memberships, input.actor.id) ||
        !input.nextWake ||
        !interval ||
        !maxElapsedMs ||
        !localOwnerAuthentication)
    ) {
      throw new SessionError(
        'goal_authorization_required',
        '持续观察需要本机所有者、两项明确关联、观察间隔和截止时间。'
      );
    }
    const quota = natural
      ? null
      : {
          maxWakes,
          ...(spend.data ? { modelSpend: spend.data } : {}),
          ...(maxElapsedMs === undefined ? {} : { maxElapsedMs }),
          ...(maxTokens === undefined ? {} : { maxTokens })
        };
    const creationDigest = requireDefaultSessionsHash().sha256Hex(
      JSON.stringify({
        objective: input.objective,
        ...(modelBudget.data ? { modelBudget: modelBudget.data } : {}),
        ...(parsedAcceptance.data ? { acceptance: parsedAcceptance.data } : {}),
        ...(watch ? { calendarWatch: watch } : {}),
        // A natural goal starts as soon as possible; a retry must not hash a new clock reading.
        nextWake: natural ? null : (input.nextWake?.toISOString() ?? null),
        quota,
        continuationPolicy: input.continuationPolicy ?? null,
        ...(execution === undefined ? {} : { execution }),
        ...(sourceInput === undefined ? {} : { sourceInput })
      })
    );
    const existing = await this.goals.getGoal(scope, sessionId, input.goalId);
    if (existing) {
      if (
        existing.authorization?.principalId !== input.actor.id ||
        existing.authorization.creationDigest !== creationDigest
      )
        throw new SessionError('goal_revision_conflict', '同一创建凭据不能创建不同目标。');
    }
    const recorded =
      execution !== undefined
        ? execution.executionOptions
        : natural
          ? await this.sessions.recordedExecutionOptions(scope, sessionId, input.actor.id)
          : await this.sessions.recordedExecutionOptions(scope, sessionId);
    // A natural goal's rounds do work, so they always run in execute mode.
    const executionOptions = existing
      ? undefined
      : natural
        ? { ...recorded, taskMode: 'execute' as const }
        : recorded;
    if (!existing && natural)
      await this.replaceNaturalGoals(scope, sessionId, input.actor.id, input.now);
    const goal =
      existing ??
      (await this.goals.createGoal(scope, sessionId, {
        ...input,
        quota,
        authorization: {
          ...(localOwnerAuthentication
            ? { localOwnerAuthentication: structuredClone(localOwnerAuthentication) }
            : {}),
          principalId: input.actor.id,
          ...(modelBudget.data ? { modelBudget: modelBudget.data } : {}),
          ...(acceptance ? { acceptance } : {}),
          historyFromInputSeq: position.historyFromInputSeq,
          sourceInputSeq: sourceInput?.inputSeq ?? Math.max(1, position.historyFromInputSeq),
          policyRevision: session.policyRevision,
          creationDigest,
          ...(watch ? { calendarWatch: structuredClone(watch) } : {}),
          ...(execution === undefined
            ? {}
            : natural
              ? { execution: { ...structuredClone(execution), executionOptions } }
              : { execution: structuredClone(execution) }),
          ...(executionOptions !== undefined ? { executionOptions } : {})
        },
        // Carve the CURRENT stop epoch: a later stop/continue must gate this
        // goal out instead of letting a pre-stop objective revive.
        stopEpoch: session.stopEpoch,
        nextWake:
          input.nextWake && maxElapsedMs !== undefined
            ? new Date(Math.min(input.nextWake.getTime(), input.now.getTime() + maxElapsedMs))
            : (input.nextWake ?? null),
        now: input.now
      }));
    if (
      goal.authorization?.principalId !== input.actor.id ||
      goal.authorization.creationDigest !== creationDigest
    )
      throw new SessionError('goal_revision_conflict', '同一创建凭据不能创建不同目标。');
    await this.store.appendEvents(scope, sessionId, [
      {
        eventId: `goal:${goal.id}:created:0`,
        type: 'goal.created',
        ...(watch ? { audience: 'owner' as const } : {}),
        source: {
          kind: 'session',
          id: sessionId,
          eventId: `goal:${goal.id}:created:0`
        },
        actor: { type: input.actor.type, id: input.actor.id },
        itemId: `goal:${goal.id}`,
        payload: {
          goalId: goal.id,
          objective: goal.objective,
          status: goal.status,
          sourceInputSeq: goal.authorization?.sourceInputSeq,
          stopEpoch: session.stopEpoch
        },
        occurredAt: goal.createdAt
      }
    ]);
    return goal;
  }

  /** Start a natural goal from an objective the person just sent as context; a retried launch finds the same goal. */
  async launchGoal(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string,
    accepted: SessionGoalSource,
    objective: string,
    execution?: SessionGoalExecution,
    modelBudget?: SessionModelBudget
  ): Promise<SessionGoalRecord> {
    const existing = (await this.goals.listGoals(scope, sessionId)).find(
      (goal) =>
        isNaturalGoal(goal) &&
        goal.authorization?.principalId === actor.id &&
        goal.authorization.sourceInputSeq === accepted.inputSeq
    );
    if (existing) return existing;
    const now = this.now();
    return this.createGoal(scope, sessionId, {
      actor,
      goalId: newEntityId(),
      objective,
      stopEpoch: 0,
      nextWake: now,
      quota: null,
      continuationPolicy: null,
      sourceInput: accepted,
      ...(modelBudget ? { modelBudget } : {}),
      ...(execution ? { execution } : {}),
      now
    });
  }

  /** Stopping a session pauses its natural goals; only an explicit continue restarts them. */
  async pauseForStop(scope: SessionTenantScope, sessionId: string): Promise<void> {
    const now = this.now();
    for (const goal of await this.goals.listGoals(scope, sessionId)) {
      if (!isNaturalGoal(goal) || goal.status !== 'active') continue;
      try {
        await this.pauseGoal(scope, sessionId, goal, now);
      } catch (error) {
        // Another settle or a human control already moved this goal.
        if (!(error instanceof SessionError) || error.code !== 'goal_revision_conflict')
          throw error;
      }
    }
  }

  /** A session holds one natural goal per person: a new one ends the unfinished one. */
  private async replaceNaturalGoals(
    scope: SessionTenantScope,
    sessionId: string,
    principalId: string,
    now: Date
  ): Promise<void> {
    for (const prior of await this.goals.listGoals(scope, sessionId)) {
      if (
        !isNaturalGoal(prior) ||
        !['active', 'paused'].includes(prior.status) ||
        prior.authorization?.principalId !== principalId
      )
        continue;
      try {
        await this.stopGoal(scope, sessionId, prior, 'stopped', 'replaced', now);
      } catch (error) {
        if (!(error instanceof SessionError) || error.code !== 'goal_revision_conflict')
          throw error;
      }
    }
  }

  async canObserveCalendar(scope: SessionTenantScope, actor: SessionActorRef, sessionId: string) {
    if (!this.observeCalendar || actor.type !== 'human') return false;
    const session = await this.store.getSession(scope, sessionId);
    return (
      !!session &&
      session.lifecycle === 'open' &&
      privateCalendarOwner(session, await this.store.listMemberships(scope, sessionId), actor.id)
    );
  }

  async listForActor(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string
  ): Promise<SessionGoalRecord[] | null> {
    const session = await this.store.getSession(scope, sessionId);
    if (!session) return null;
    const position = readingPositionOf(
      session,
      await this.store.listMemberships(scope, sessionId),
      actor.type,
      actor.id
    );
    if (!position) return null;
    return (await this.goals.listGoals(scope, sessionId)).filter(
      (goal) =>
        (!goal.authorization?.calendarWatch ||
          (actor.type === 'human' && actor.id === goal.authorization.principalId)) &&
        contentVisible(position, 'members', goal.authorization?.sourceInputSeq ?? null)
    );
  }

  async chooseCalendarTime(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string,
    goalId: string,
    choice: SessionGoalCalendarChoice
  ) {
    const session = await this.store.getSession(scope, sessionId);
    const goal = (await this.listForActor(scope, actor, sessionId))?.find(
      (value) => value.id === goalId
    );
    const grant = goal?.authorization;
    const proof = (
      actor.authorityCeiling as { localOwnerAuthentication?: LocalOwnerExecutionProof } | undefined
    )?.localOwnerAuthentication;
    if (
      !goal ||
      !session ||
      !grant?.calendarWatch ||
      !this.observeCalendar ||
      actor.type !== 'human' ||
      actor.id !== session.ownerId ||
      session.ownerType !== 'human' ||
      grant.principalId !== actor.id ||
      !sameLocalOwnerExecutionAuthority(grant.localOwnerAuthentication, proof)
    )
      throw new SessionError('goal_authorization_required', '只有原目标的本机所有者可确认改期。');
    if (
      !privateCalendarOwner(session, await this.store.listMemberships(scope, sessionId), actor.id)
    )
      throw new SessionError('goal_authorization_required', '请在个人会话中确认改期。');
    if (!sessionGoalCalendarChoiceSchema.safeParse(choice).success)
      throw new SessionError('goal_revision_conflict', '请选择有效的日程和时段。');
    const prior = grant.calendarDecision;
    if (
      prior &&
      goal.status === 'active' &&
      session.lifecycle === 'open' &&
      !session.dispatchPaused &&
      goal.stopEpoch === session.stopEpoch &&
      !this.expired(goal, this.now()) &&
      prior.controlRevision === session.controlRevision &&
      prior.policyRevision === session.policyRevision &&
      prior.revision === choice.expectedRevision + 1 &&
      prior.arguments.eventId === choice.eventId &&
      JSON.stringify(prior.arguments.changes.time) === JSON.stringify(choice.time)
    )
      return goal;
    const now = this.now();
    if (
      goal.revision !== choice.expectedRevision ||
      goal.status !== 'paused' ||
      goal.attention?.reason !== 'calendar_conflict' ||
      session.lifecycle !== 'open' ||
      session.dispatchPaused ||
      goal.stopEpoch !== session.stopEpoch ||
      this.expired(goal, now)
    )
      throw new SessionError('goal_revision_conflict', '目标或冲突已变化，请刷新后重新选择。');
    const wake = 1 + (await this.countWakes(scope, sessionId, goalId));
    if (wake > Math.min(goal.quota?.maxWakes ?? 1, goal.continuationPolicy?.maxWakes ?? Infinity))
      throw new SessionError('goal_revision_conflict', '本目标的执行次数已用完。');
    return this.observeCalendar(goal, grant.calendarWatch, async (observation) => {
      if (observation.kind !== 'conflict' || observation.digest !== grant.calendarConflictDigest)
        throw new SessionError('goal_revision_conflict', '关联日程已变化，请重新核对。');
      const selected = observation.slots.find((row) => row.eventId === choice.eventId);
      const peer = observation.slots.find((row) => row.eventId !== choice.eventId);
      if (
        !selected ||
        !peer ||
        (Date.parse(choice.time.startsAt) < Date.parse(peer.endsAt) &&
          Date.parse(peer.startsAt) < Date.parse(choice.time.endsAt))
      )
        throw new SessionError('goal_revision_conflict', '请选择关联日程和不再重叠的时段。');
      const revision = goal.revision + 1;
      const decision: GoalCalendarDecision = {
        revision,
        controlRevision: session.controlRevision,
        policyRevision: session.policyRevision,
        wake,
        phase: 'pending',
        peer,
        arguments: {
          eventId: selected.eventId,
          sourceId: selected.sourceId,
          expectedRevisionAt: selected.revisionAt,
          changes: { time: choice.time }
        }
      };
      const eventId = `goal:${goal.id}:updated:${revision}`;
      return this.goals.updateGoal(scope, sessionId, goal.id, {
        expectedRevision: goal.revision,
        sessionFence: {
          policyRevision: session.policyRevision,
          controlRevision: session.controlRevision,
          stopEpoch: session.stopEpoch,
          nextInputSeq: session.nextInputSeq
        },
        authorization: {
          ...grant,
          execution: {
            plugins: [],
            connectors: [],
            attachmentVersionIds: [],
            ...(grant.execution?.modelId ? { modelId: grant.execution.modelId } : {}),
            executionOptions: { approvalMode: 'always_ask', taskMode: 'execute' }
          },
          executionOptions: { approvalMode: 'always_ask', taskMode: 'execute' },
          calendarDecision: decision
        },
        status: 'active',
        attention: null,
        nextWake: now,
        now,
        event: {
          eventId,
          type: 'goal.updated',
          source: { kind: 'session', id: sessionId, eventId },
          actor: { type: actor.type, id: actor.id },
          audience: 'owner',
          itemId: `goal:${goal.id}`,
          payload: {
            goalId: goal.id,
            status: 'active',
            attention: null,
            calendarDecisionRevision: revision,
            sourceInputSeq: grant.sourceInputSeq
          },
          occurredAt: now
        }
      });
    });
  }

  async controlGoal(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string,
    goalId: string,
    input: { expectedRevision: number; status: 'active' | 'paused' | 'complete' | 'stopped' }
  ): Promise<SessionGoalRecord> {
    const session = await this.store.getSession(scope, sessionId);
    const members = session ? await this.store.listMemberships(scope, sessionId) : [];
    const role = effectiveRole(members, actor.type, actor.id);
    const visible = await this.listForActor(scope, actor, sessionId);
    const goal = visible?.find((candidate) => candidate.id === goalId);
    if (!session || !goal) throw new SessionError('goal_not_found', '目标不存在。');
    if (actor.type !== 'human' || !role || !roleAllows(role, 'input.submit'))
      throw new SessionError('goal_authorization_required', '无权控制目标。');
    if (
      goal.authorization?.calendarWatch &&
      input.status === 'active' &&
      !privateCalendarOwner(session, members, actor.id)
    )
      throw new SessionError('goal_authorization_required', '请在个人会话中继续日程观察。');
    const permitted =
      goal.status === input.status ||
      (goal.status === 'active' && ['paused', 'complete', 'stopped'].includes(input.status)) ||
      (goal.status === 'paused' && ['active', 'complete', 'stopped'].includes(input.status)) ||
      // The last admitted run may finish after continuation has exhausted its
      // budget. Only this explicit human control can then attest completion.
      (goal.status === 'budget_exhausted' && input.status === 'complete');
    if (!permitted)
      throw new SessionError(
        'goal_revision_conflict',
        '已结束的目标不能重新开启，请创建新的目标。'
      );
    const natural = isNaturalGoal(goal);
    if (input.status === 'active') {
      if (session.dispatchPaused)
        throw new SessionError(
          'goal_authorization_required',
          natural ? '会话已暂停，请先继续会话。' : '目标需要重新授权，请创建新的目标。'
        );
      if (
        session.lifecycle !== 'open' ||
        !goal.authorization ||
        goal.authorization.principalId !== actor.id ||
        // A natural goal survives stop/continue; the explicit control below
        // re-carves its revival gate.
        (!natural && goal.stopEpoch !== session.stopEpoch)
      )
        throw new SessionError('goal_authorization_required', '目标需要重新授权，请创建新的目标。');
    }
    if (input.expectedRevision !== goal.revision)
      throw new SessionError('goal_revision_conflict', '目标已更新，请刷新后重试。');
    if (input.status === 'active' && this.expired(goal, this.now())) {
      await this.stopGoal(
        scope,
        sessionId,
        goal,
        'budget_exhausted',
        'quota_elapsed_time',
        this.now()
      );
      return (await this.goals.getGoal(scope, sessionId, goalId))!;
    }
    const now = this.now();
    const completion: SessionGoalCompletion | null =
      input.status === 'complete'
        ? { kind: 'user_confirmed', confirmedBy: actor.id, reportedAt: now.toISOString() }
        : null;
    const revokedDecision =
      goal.authorization?.calendarDecision &&
      ['pending', 'admitted'].includes(goal.authorization.calendarDecision.phase) &&
      (input.status !== 'active' || goal.status === 'paused')
        ? { ...goal.authorization }
        : null;
    if (revokedDecision) delete revokedDecision.calendarDecision;
    let authorization = revokedDecision;
    // An explicit continue starts the stall and failure guards afresh.
    if (natural && goal.authorization) {
      authorization = { ...(authorization ?? goal.authorization) };
      delete authorization.round;
    }
    const updated = await this.goals.updateGoal(scope, sessionId, goalId, {
      ...(authorization ? { authorization } : {}),
      ...(natural && input.status === 'active' ? { stopEpoch: session.stopEpoch } : {}),
      completion,
      expectedRevision: input.expectedRevision,
      status: input.status,
      attention: null,
      nextWake: input.status === 'active' ? now : null,
      now,
      event: {
        eventId: `goal:${goalId}:updated:${goal.revision + 1}`,
        type: 'goal.updated',
        ...(goal.authorization?.calendarWatch ? { audience: 'owner' as const } : {}),
        source: {
          kind: 'session',
          id: sessionId,
          eventId: `goal:${goalId}:updated:${goal.revision + 1}`
        },
        actor: { type: actor.type, id: actor.id },
        itemId: `goal:${goalId}`,
        payload: {
          goalId,
          status: input.status,
          attention: null,
          completion,
          sourceInputSeq: goal.authorization?.sourceInputSeq
        },
        occurredAt: now
      }
    });
    return updated;
  }

  /** Wake every due goal (bounded). Returns per-goal outcomes in scan order. */
  async wakeDue(limit = 50): Promise<GoalWakeOutcome[]> {
    const now = this.now();
    const due = await this.goals.listDueGoals(now, limit);
    const outcomes: GoalWakeOutcome[] = [];
    for (const entry of due) {
      if (!(await this.canWake(entry.goal))) continue;
      const scope: SessionTenantScope = { tenantId: entry.tenantId };
      try {
        const result = await this.wakeOne(scope, entry.sessionId, entry.goal, now);
        outcomes.push(result);
      } catch (error) {
        // A revision CAS loss means another worker owns this wake; anything
        // else is reported, never swallowed — the next pass retries the same
        // deterministic token, so nothing multiplies.
        if (error instanceof SessionError && error.code === 'goal_revision_conflict') {
          outcomes.push({ goalId: entry.goal.id, outcome: 'conflict' });
          continue;
        }
        outcomes.push({
          goalId: entry.goal.id,
          outcome: 'error',
          message: error instanceof Error ? error.message : String(error)
        });
      }
    }
    return outcomes;
  }

  /**
   * Wake one goal through the full gate chain: lifecycle → stop epoch → quota
   * → admission. Every refusal is durable and terminal-ish for THIS pass; a
   * paused goal stays paused, a stop-epoch mismatch stops the goal (a natural
   * goal pauses instead).
   */
  async wakeOne(
    scope: SessionTenantScope,
    sessionId: string,
    goal: SessionGoalRecord,
    now: Date
  ): Promise<GoalWakeOutcome> {
    if (goal.status !== 'active') {
      return { goalId: goal.id, outcome: 'skipped_lifecycle' };
    }
    if (goal.nextWake === null || goal.nextWake.getTime() > now.getTime()) {
      return { goalId: goal.id, outcome: 'skipped_not_due' };
    }
    const session = await this.store.getSession(scope, sessionId);
    if (!session)
      return { goalId: goal.id, outcome: 'skipped_lifecycle', message: 'session missing' };
    if (this.expired(goal, now)) {
      await this.stopGoal(scope, sessionId, goal, 'budget_exhausted', 'quota_elapsed_time', now);
      return { goalId: goal.id, outcome: 'budget_exhausted' };
    }
    if (session.dispatchPaused) {
      // A paused session is a stopped one for a natural goal: it waits for an
      // explicit continue. Constrained goals keep their durable retry.
      if (isNaturalGoal(goal)) {
        await this.pauseGoal(scope, sessionId, goal, now);
        return { goalId: goal.id, outcome: 'skipped_lifecycle' };
      }
      await this.goals.updateGoal(scope, sessionId, goal.id, {
        expectedRevision: goal.revision,
        nextWake: this.boundedWake(goal, now.getTime() + 30_000),
        now
      });
      return { goalId: goal.id, outcome: 'skipped_lifecycle' };
    }
    if (session.lifecycle !== 'open') {
      await this.stopGoal(scope, sessionId, goal, 'stopped', 'session_not_open', now);
      return { goalId: goal.id, outcome: 'skipped_lifecycle', message: session.lifecycle };
    }
    if (!stopEpochMatches(goal.stopEpoch, session.stopEpoch)) {
      // The session stopped (and possibly continued) after this goal was
      // carved: pre-stop objectives do not ride the new epoch uninvited.
      // A natural goal keeps its objective and waits for an explicit continue.
      if (isNaturalGoal(goal)) await this.pauseGoal(scope, sessionId, goal, now);
      else await this.stopGoal(scope, sessionId, goal, 'stopped', 'stop_epoch_advanced', now);
      return { goalId: goal.id, outcome: 'skipped_stop_epoch' };
    }
    const grant = goal.authorization;
    const memberships = await this.store.listMemberships(scope, sessionId);
    const role = grant ? effectiveRole(memberships, 'human', grant.principalId) : null;
    const position = grant
      ? readingPositionOf(session, memberships, 'human', grant.principalId)
      : null;
    if (
      !grant ||
      (grant.calendarWatch && !privateCalendarOwner(session, memberships, grant.principalId)) ||
      !role ||
      !roleAllows(role, 'input.submit') ||
      !position ||
      position.historyFromInputSeq > grant.sourceInputSeq
    ) {
      await this.stopGoal(scope, sessionId, goal, 'stopped', 'goal_authorization_revoked', now);
      return { goalId: goal.id, outcome: 'submit_refused', message: '目标授权已失效。' };
    }
    // The person has started a newer natural goal: this one steps aside.
    if (
      isNaturalGoal(goal) &&
      (await this.goals.listGoals(scope, sessionId)).some(
        (other) =>
          other.id !== goal.id &&
          isNaturalGoal(other) &&
          ['active', 'paused'].includes(other.status) &&
          other.authorization?.principalId === grant.principalId &&
          other.authorization.sourceInputSeq > grant.sourceInputSeq
      )
    ) {
      await this.stopGoal(scope, sessionId, goal, 'stopped', 'replaced', now);
      return { goalId: goal.id, outcome: 'skipped_lifecycle' };
    }

    const decision = grant.calendarDecision;
    const staleChoice =
      decision?.phase === 'pending' &&
      (decision.controlRevision !== session.controlRevision ||
        decision.policyRevision !== session.policyRevision);
    if (grant.calendarWatch && (decision?.phase !== 'pending' || staleChoice)) {
      const latest = await this.goals.getGoal(scope, sessionId, goal.id);
      if (!latest || latest.revision !== goal.revision || latest.status !== 'active')
        return { goalId: goal.id, outcome: 'conflict' };
      const record = async (observation: GoalCalendarObservation): Promise<GoalWakeOutcome> => {
        const authorization = { ...grant };
        if (staleChoice) delete authorization.calendarDecision;
        if (staleChoice || observation.kind === 'clear')
          delete authorization.calendarConflictDigest;
        const reason = staleChoice
          ? 'calendar_watch_authority_changed'
          : observation.kind === 'unavailable'
            ? 'calendar_watch_unavailable'
            : observation.kind === 'conflict' && observation.digest !== grant.calendarConflictDigest
              ? 'calendar_conflict'
              : null;
        if (observation.kind === 'conflict')
          authorization.calendarConflictDigest = observation.digest;
        const attention: SessionGoalAttention | null = reason
          ? { kind: 'blocked', reason, occurredAt: now.toISOString() }
          : null;
        const eventId = `goal:${goal.id}:updated:${goal.revision + 1}`;
        await this.goals.updateGoal(scope, sessionId, goal.id, {
          expectedRevision: goal.revision,
          sessionFence: {
            policyRevision: session.policyRevision,
            controlRevision: session.controlRevision,
            stopEpoch: session.stopEpoch,
            nextInputSeq: session.nextInputSeq
          },
          authorization,
          now,
          nextWake: attention ? null : this.nextWakeAfter(goal, now),
          ...(attention
            ? {
                status: 'paused',
                attention,
                event: {
                  eventId,
                  type: 'goal.updated',
                  source: { kind: 'session', id: sessionId, eventId },
                  actor: GOAL_ACTOR,
                  audience: 'owner',
                  itemId: `goal:${goal.id}`,
                  occurredAt: now,
                  payload: {
                    goalId: goal.id,
                    status: 'paused',
                    attention,
                    sourceInputSeq: grant.sourceInputSeq
                  }
                }
              }
            : {})
        });
        return { goalId: goal.id, outcome: attention ? 'needs_attention' : 'observed' };
      };
      if (staleChoice) return record({ kind: 'unavailable' });
      return this.observeCalendar &&
        session.ownerId === grant.principalId &&
        session.ownerType === 'human'
        ? this.observeCalendar(goal, grant.calendarWatch, record)
        : record({ kind: 'unavailable' });
    }

    // Idempotent wake number: count durable wake facts, never a counter row.
    const priorWakes = await this.countWakes(scope, sessionId, goal.id);
    // A natural goal has no wake budget: its rounds end on completion or a guard.
    const hardCap = isNaturalGoal(goal) ? undefined : (goal.quota?.maxWakes ?? 1);
    if (hardCap !== undefined && priorWakes >= hardCap) {
      await this.stopGoal(scope, sessionId, goal, 'budget_exhausted', 'quota_max_wakes', now);
      return { goalId: goal.id, outcome: 'budget_exhausted' };
    }
    const plannedCap = isNaturalGoal(goal) ? undefined : goal.continuationPolicy?.maxWakes;
    if (plannedCap !== undefined && priorWakes >= plannedCap) {
      // A continuation count is a budget, not evidence that the objective was met.
      await this.stopGoal(scope, sessionId, goal, 'budget_exhausted', 'policy_max_wakes', now);
      return { goalId: goal.id, outcome: 'budget_exhausted' };
    }

    const wake = priorWakes + 1;
    const text = goalWakeText(goal, wake);
    const retained = storedSessionGoalExecutionSchema.optional().safeParse(grant.execution);
    const submitted = retained.success
      ? await this.sessions.submit(
          { tenantId: scope.tenantId, workspaceId: session.workspaceId },
          {
            ...GOAL_ACTOR,
            authorityCeiling: {
              tenantId: scope.tenantId,
              historyFromInputSeq: grant.historyFromInputSeq,
              onBehalfOf: { userId: grant.principalId, source: 'automation' },
              ...(grant.localOwnerAuthentication
                ? { localOwnerAuthentication: structuredClone(grant.localOwnerAuthentication) }
                : {}),
              goalContinuation: {
                goalId: goal.id,
                revision: goal.revision,
                wake,
                policyRevision: session.policyRevision,
                controlRevision: session.controlRevision
              }
            }
          },
          {
            // Parse the persisted selection contract as well: a wake may not gain
            // submission identity/control fields from a stale or malformed record.
            ...retained.data,
            submissionToken: wakeToken(goal.id, wake),
            sessionId,
            kind: 'advance',
            ...(grant.executionOptions ? { executionOptions: grant.executionOptions } : {}),
            content: { text, goalId: goal.id, wake }
          }
        )
      : {
          ok: false as const,
          code: 'capability_unavailable',
          message: 'plugin_selection_unavailable'
        };
    if (!submitted.ok) {
      if (submitted.code === 'goal_state_changed') return { goalId: goal.id, outcome: 'conflict' };
      if (submitted.code === 'session_busy') {
        // Busy is a durable wait, including for one-shot goals. No input or
        // wake fact was accepted, so the same wake token and quota survive.
        await this.goals.updateGoal(scope, sessionId, goal.id, {
          expectedRevision: goal.revision,
          nextWake: this.boundedWake(goal, now.getTime() + 30_000),
          now
        });
        return { goalId: goal.id, outcome: 'waiting_for_idle' };
      }
      // Explicit admission refusal needs a person's intervention. Keep the
      // SAME unconsumed wake/token and budget, but remove it from scheduling.
      // Never persist raw provider/error text in the user-visible record.
      const attention: SessionGoalAttention = {
        kind: 'admission_refused',
        reason: goalRefusalReason(submitted.message),
        occurredAt: now.toISOString()
      };
      await this.goals.updateGoal(scope, sessionId, goal.id, {
        expectedRevision: goal.revision,
        status: 'paused',
        nextWake: null,
        attention,
        now,
        event: {
          ...(grant.calendarWatch ? { audience: 'owner' as const } : {}),
          eventId: `goal:${goal.id}:updated:${goal.revision + 1}`,
          type: 'goal.updated',
          source: {
            kind: 'session',
            id: sessionId,
            eventId: `goal:${goal.id}:updated:${goal.revision + 1}`
          },
          actor: GOAL_ACTOR,
          itemId: `goal:${goal.id}`,
          payload: {
            goalId: goal.id,
            status: 'paused',
            attention,
            sourceInputSeq: grant.sourceInputSeq
          },
          occurredAt: now
        }
      });
      return { goalId: goal.id, outcome: 'submit_refused', message: submitted.message };
    }
    const nextWakes = priorWakes + 1;
    const event: AppendEventInput = {
      eventId: `goal:${goal.id}:wake:${nextWakes}`,
      type: 'goal.woken',
      source: { kind: 'session', id: sessionId, eventId: `goal:${goal.id}:wake:${nextWakes}` },
      actor: { type: GOAL_ACTOR.type, id: GOAL_ACTOR.id },
      itemId: `goal:${goal.id}`,
      payload: {
        goalId: goal.id,
        sourceInputSeq: grant.sourceInputSeq,
        wake: nextWakes,
        inputId: submitted.inputId,
        disposition: submitted.disposition
      },
      occurredAt: now
    };
    if (grant.calendarWatch && grant.calendarDecision) {
      await this.goals.updateGoal(scope, sessionId, goal.id, {
        expectedRevision: goal.revision,
        authorization: {
          ...grant,
          calendarDecision: { ...grant.calendarDecision, phase: 'admitted' }
        },
        // The admitted Run owns the next result. Its receipt reopens observation;
        // the durable deadline still fences a Run that never settles.
        nextWake: goal.quota?.maxElapsedMs
          ? new Date(goal.createdAt.getTime() + goal.quota.maxElapsedMs)
          : this.nextWakeAfter(goal, now),
        now,
        event: { ...event, audience: 'owner' }
      });
      return { goalId: goal.id, outcome: 'woken' };
    }
    const reachedPlan = plannedCap !== undefined && nextWakes >= plannedCap;
    const reachedQuota = hardCap !== undefined && nextWakes >= hardCap;
    if (reachedQuota) {
      await this.goals.updateGoal(scope, sessionId, goal.id, {
        expectedRevision: goal.revision,
        status: 'budget_exhausted',
        nextWake: null,
        now,
        events: [
          event,
          this.stoppedEvent(sessionId, goal, 'budget_exhausted', 'quota_max_wakes', now)
        ]
      });
      return { goalId: goal.id, outcome: 'woken' };
    }
    if (reachedPlan) {
      // The final wake has only been admitted; its work may not even have started.
      await this.goals.updateGoal(scope, sessionId, goal.id, {
        expectedRevision: goal.revision,
        status: 'budget_exhausted',
        nextWake: null,
        now,
        events: [
          event,
          this.stoppedEvent(sessionId, goal, 'budget_exhausted', 'policy_max_wakes', now)
        ]
      });
      return { goalId: goal.id, outcome: 'woken' };
    }
    await this.goals.updateGoal(scope, sessionId, goal.id, {
      expectedRevision: goal.revision,
      nextWake: this.nextWakeAfter(goal, now),
      event,
      now
    });
    // A repeat submit with the same token replays the original input and
    // returns it — indistinguishable from the first send, which is exactly
    // the crash-recovery behavior the deterministic token buys.
    return { goalId: goal.id, outcome: 'woken' };
  }

  /**
   * Wake number n for a goal = the count of `goal.woken` facts already
   * durable. This is the same evidence the event tail exposes, so an operator
   * auditing wakes and the engine counting them can never disagree.
   */
  private async countWakes(
    scope: SessionTenantScope,
    sessionId: string,
    goalId: string
  ): Promise<number> {
    let afterSeq = -1;
    let wakes = 0;
    for (;;) {
      const batch = await this.store.listEvents(scope, sessionId, { afterSeq, limit: 200 });
      if (batch.events.length === 0) break;
      for (const row of batch.events as SessionEventRow[]) {
        if (row.type !== 'goal.woken') continue;
        const payload = (row.payload ?? {}) as { goalId?: unknown };
        if (payload.goalId === goalId) wakes += 1;
      }
      afterSeq = batch.lastSeq;
      if (batch.events.length < 200) break;
    }
    return wakes;
  }

  private nextWakeAfter(goal: SessionGoalRecord, now: Date): Date | null {
    const interval = goal.continuationPolicy?.intervalMs;
    // One-shot unless a policy paces it. A natural goal is re-armed by the
    // settle of each round; this only recovers a round whose settle was lost.
    if (interval === undefined)
      return isNaturalGoal(goal) ? new Date(now.getTime() + NATURAL_GOAL_FALLBACK_MS) : null;
    return this.boundedWake(goal, now.getTime() + interval);
  }

  private async pauseGoal(
    scope: SessionTenantScope,
    sessionId: string,
    goal: SessionGoalRecord,
    now: Date
  ): Promise<void> {
    await this.goals.updateGoal(scope, sessionId, goal.id, {
      expectedRevision: goal.revision,
      status: 'paused',
      attention: null,
      nextWake: null,
      now,
      event: goalStateEvent(sessionId, goal, 'paused', null, now)
    });
  }

  private expired(goal: SessionGoalRecord, now: Date): boolean {
    const elapsed = goal.quota?.maxElapsedMs;
    return elapsed !== undefined && now.getTime() >= goal.createdAt.getTime() + elapsed;
  }

  private boundedWake(goal: SessionGoalRecord, time: number): Date {
    const elapsed = goal.quota?.maxElapsedMs;
    return new Date(
      elapsed === undefined ? time : Math.min(time, goal.createdAt.getTime() + elapsed)
    );
  }

  private stoppedEvent(
    sessionId: string,
    goal: SessionGoalRecord,
    status: SessionGoalStatus,
    reason: string,
    now: Date
  ): AppendEventInput {
    return {
      eventId: `goal:${goal.id}:stopped:${status}`,
      type: 'goal.stopped',
      ...(goal.authorization?.calendarWatch ? { audience: 'owner' as const } : {}),
      source: { kind: 'session', id: sessionId, eventId: `goal:${goal.id}:stopped:${status}` },
      actor: { type: GOAL_ACTOR.type, id: GOAL_ACTOR.id },
      itemId: `goal:${goal.id}`,
      payload: {
        goalId: goal.id,
        status,
        reason,
        attention: null,
        sourceInputSeq: goal.authorization?.sourceInputSeq
      },
      occurredAt: now
    };
  }

  /** Terminal transition + durable `goal.stopped` fact share the same CAS. */
  private async stopGoal(
    scope: SessionTenantScope,
    sessionId: string,
    goal: SessionGoalRecord,
    status: SessionGoalStatus,
    reason: string,
    now: Date
  ): Promise<void> {
    await this.goals.updateGoal(scope, sessionId, goal.id, {
      expectedRevision: goal.revision,
      status,
      attention: null,
      nextWake: null,
      now,
      event: this.stoppedEvent(sessionId, goal, status, reason, now)
    });
  }
}
