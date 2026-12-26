/**
 * T1 admission transaction and T2 input evidence (contract §4.1/§4.2).
 * One token-locked, session-locked transaction creates the Session (when
 * first), the Input and the run intent decision; every later fact (queue
 * claim, runtime hand-off, adoption, processing) updates the input row as
 * separate evidence. Duplicate tokens replay the exact receipt; divergent
 * payloads conflict. Nothing here executes models — execution stays in the
 * run ledger via the injected port.
 */

import type { SessionSenderDevice } from '@keeco/contracts';
import type { PrincipalType, SessionInputKind, SessionInputStatus } from './domain.js';

export type SessionSenderDeviceLookup = (
  actor: { tenantId: string; userId: string },
  authorityCeiling: unknown
) => Promise<SessionSenderDevice | undefined>;

export interface SessionActorRef {
  senderDevice?: SessionSenderDevice;
  /** Resolved from the authenticated directory user by the host. */
  displayName?: string;
  type: PrincipalType;
  id: string;
  /** Permission snapshot bound to this input; queued inputs never merge. */
  authorityCeiling?: unknown;
}

/** Service quotas follow the represented person, or the tenant for system work. */
export function inputQuotaOwner(actor: SessionActorRef, tenantId: string): string {
  const userId = (actor.authorityCeiling as { onBehalfOf?: { userId?: unknown } } | null)
    ?.onBehalfOf?.userId;
  return actor.type === 'service'
    ? typeof userId === 'string' && userId
      ? userId
      : tenantId
    : actor.id;
}

/** Durable retry evidence survives queue claims and process restarts. */
export function deliveryFailureEvidence(previous: string | null, reason: string) {
  const attempts = Number(/^delivery_attempt_(\d+):/.exec(previous ?? '')?.[1] ?? 0) + 1;
  return {
    status:
      attempts >= 5 && reason !== 'delivery_unavailable'
        ? ('rejected' as const)
        : ('queued' as const),
    blockedReason: `delivery_attempt_${attempts}:${reason}`
  };
}

/** Unknown delivery failures are not refusals. Back off the original durable input;
 * a restart cannot reset the delay or turn transport uncertainty into rejection. */
export function deliveryRetryReady(
  blockedReason: string | null,
  updatedAt: Date,
  now: Date
): boolean {
  const retry = /^delivery_attempt_(\d+):delivery_unavailable$/.exec(blockedReason ?? '');
  if (!retry) return true;
  const delay = Math.min(60_000, 1_000 * 2 ** Math.min(6, Number(retry[1]) - 1));
  return now.getTime() >= updatedAt.getTime() + delay;
}

/** Internal continuation lane: automatic wakes wait for idle admission;
 * human messages retain their normal queue semantics. */
export const isGoalContinuationActor = (actor: SessionActorRef): boolean =>
  actor.type === 'service' && actor.id === 'goal-continuation';

/** Internal answer lane only; HTTP callers cannot choose this actor. */
export function answerContinuationOf(
  actor: SessionActorRef,
  content: unknown
): { questionId: string; runId: string; responseMode: 'continue' | 'respond' } | null {
  if (actor.type !== 'service' || actor.id !== 'delegation') return null;
  const ceiling = actor.authorityCeiling as {
    continuationRunId?: unknown;
    questionResponseMode?: unknown;
  } | null;
  const body = content as { questionId?: unknown } | null;
  return typeof ceiling?.continuationRunId === 'string' && typeof body?.questionId === 'string'
    ? {
        questionId: body.questionId,
        runId: ceiling.continuationRunId,
        responseMode: ceiling.questionResponseMode === 'respond' ? 'respond' : 'continue'
      }
    : null;
}

export interface AcceptSubmissionInput {
  /** Trusted execution policy; never read from the request body. */
  debugRunLimit?: number;
  /** Trusted review fence; compared inside the same transaction as input acceptance. */
  reviewedPlan?: import('@keeco/contracts').SessionPlanReference;
  tenantId: string;
  workspaceId: string;
  actor: SessionActorRef;
  submissionToken: string;
  /** sha256 of the canonical request body (service computes it). */
  payloadDigest: string;
  /** Accepted receipt digests from prior canonicalizations; never written to new receipts. */
  legacyAcceptedDigests?: readonly string[];
  /** Target session; absent = create on first accept. */
  sessionId?: string;
  projectId?: string;
  kind: SessionInputKind;
  /** steer: the exact run being steered + control revision it observed. */
  targetRunId?: string;
  expectedControlRevision?: number;
  discussionPolicyRevision?: number;
  discussionReference?: import('@keeco/contracts').SessionDiscussionReference;
  content: unknown;
  attachmentVersionIds?: readonly string[];
  /** Trusted provenance for an input the host itself moved between sessions
   *  (KeeBot handoff); never read from the request body. The input.accepted
   *  event carries it so both timelines show where the message came from. */
  handoffOrigin?: { sourceSessionId: string };
  now: Date;
}

export type SubmissionDisposition = 'scheduled' | 'queued' | 'steer_pending' | 'attached';

/**
 * US10: bounded display excerpt of an input's content for the input.accepted
 * event payload, so the item projection (and any tail consumer) can render
 * the human's own words. session_inputs.content stays the authority; this is
 * display-only and never feeds execution. Strings cap at 2000 chars.
 */
export function inputExcerptOf(content: unknown): {
  excerpt?: string;
  scheduledTask?: Record<string, unknown>;
} {
  const text =
    typeof content === 'string'
      ? content
      : content &&
          typeof content === 'object' &&
          typeof (content as { text?: unknown }).text === 'string'
        ? (content as { text: string }).text
        : null;
  if (text === null) return {};
  const scheduledTask = (content as { scheduledTask?: unknown }).scheduledTask;
  return {
    excerpt: text,
    ...(scheduledTask && typeof scheduledTask === 'object'
      ? { scheduledTask: scheduledTask as Record<string, unknown> }
      : {})
  };
}

export interface DiscussionOrigin {
  rootInputId: string;
  sourceInputSeq: number;
}
export function discussionAuthorOf(input: AcceptSubmissionInput, origin?: DiscussionOrigin) {
  if (input.discussionPolicyRevision === undefined || input.actor.type !== 'human') return {};
  return {
    ...(origin && input.discussionReference
      ? {
          discussionRelation: { ...input.discussionReference, rootInputId: origin.rootInputId },
          sourceInputSeq: origin.sourceInputSeq
        }
      : {}),
    discussionAuthor: {
      id: input.actor.id,
      ...(input.actor.displayName ? { name: input.actor.displayName } : {})
    }
  };
}

export type AcceptSubmissionResult =
  | {
      outcome: 'accepted';
      sessionId: string;
      inputId: string;
      /** 1-based position in the session's input sequence. */
      inputSeq: number;
      disposition: SubmissionDisposition;
      /** Event seq of input.accepted (cursor base for the client). */
      eventSeq: number;
      controlRevision: number;
      createdAt: Date;
    }
  | { outcome: 'replay'; sessionId: string; inputId: string; receipt: SubmissionReceipt }
  | { outcome: 'plan_review_stale' }
  | { outcome: 'submission_conflict' }
  | { outcome: 'draft_invalid' }
  | { outcome: 'debug_quota_exceeded' }
  | { outcome: 'queue_capacity_exceeded' }
  | { outcome: 'session_busy' }
  | { outcome: 'goal_state_changed' }
  | { outcome: 'session_not_found' }
  | { outcome: 'session_not_writable' }
  | { outcome: 'execution_service_conflict' }
  | { outcome: 'permission_denied' }
  | { outcome: 'target_settled' }
  | { outcome: 'discussion_audience_changed' }
  | { outcome: 'discussion_reference_changed' }
  | { outcome: 'control_revision_conflict' };

export interface SubmissionReceipt {
  sessionId: string;
  inputId: string;
  inputSeq: number;
  disposition: SubmissionDisposition;
  eventSeq: number;
  controlRevision: number;
}

export interface SubmissionStatusView {
  status: 'accepted' | 'pending' | 'not_accepted';
  sessionId?: string;
  inputId?: string;
  reason?: string;
}

export interface SessionControlIntent {
  peerAccess?: import('./peer-access.js').SessionPeerBinding;
  controlToken: string;
  sessionId: string;
  tenantId: string;
  actorType: PrincipalType;
  actorId: string;
  action:
    | 'stop'
    | 'continue'
    | 'cancel_queued'
    | 'edit_queued'
    | 'steer_queued'
    | 'send_queued'
    | 'reorder_queued';
  expectedControlRevision: number;
  scope: 'session' | 'run';
  inputId: string | null;
  text?: string | undefined;
  targetRunId?: string;
  /** reorder_queued: the message this one precedes; null is the end of the queue. */
  beforeInputId?: string | null | undefined;
  /** Trusted preflight result; never accepted from a control request. */
  steerAuthorityCeiling?: unknown;
  now: Date;
}
export interface SessionControlReceipt {
  committed?: boolean;
  outcome: string;
  runId: string | null;
  runIds: string[];
  controlRevision: number;
  stopEpoch: number;
  dispatchPaused: boolean;
}
export const sameControlIntent = (a: SessionControlIntent, b: SessionControlIntent): boolean =>
  a.controlToken === b.controlToken &&
  a.tenantId === b.tenantId &&
  a.sessionId === b.sessionId &&
  a.actorType === b.actorType &&
  a.actorId === b.actorId &&
  a.action === b.action &&
  a.scope === b.scope &&
  a.inputId === b.inputId &&
  a.text === b.text &&
  a.targetRunId === b.targetRunId &&
  (a.beforeInputId ?? null) === (b.beforeInputId ?? null) &&
  JSON.stringify(a.peerAccess ?? null) === JSON.stringify(b.peerAccess ?? null);

/**
 * A message the user sent now leads the queue and leaves a held queue on its own.
 * Other positions only order messages that dispatch together.
 */
export const sentNowPosition = (input: { queuePosition: number | null }) =>
  (input.queuePosition ?? 0) < 0;

export const isPromotedInput = (input: Pick<SessionInputRecord, 'status' | 'queuePosition'>) =>
  input.status === 'queued' && sentNowPosition(input);

/** Dispatch order among queued messages: sent-now, assigned positions, then sequence. */
export function compareQueuePosition(
  a: Pick<SessionInputRecord, 'status' | 'queuePosition' | 'inputSeq'>,
  b: Pick<SessionInputRecord, 'status' | 'queuePosition' | 'inputSeq'>
): number {
  const promoted = Number(isPromotedInput(b)) - Number(isPromotedInput(a));
  if (promoted) return promoted;
  if ((a.queuePosition === null) !== (b.queuePosition === null))
    return a.queuePosition === null ? 1 : -1;
  return (a.queuePosition ?? 0) - (b.queuePosition ?? 0) || a.inputSeq - b.inputSeq;
}

export interface SessionInputRecord {
  id: string;
  sessionId: string;
  tenantId: string;
  inputSeq: number;
  actorType: PrincipalType;
  actorId: string;
  authorityCeiling: unknown;
  kind: SessionInputKind;
  targetRunId: string | null;
  expectedControlRevision: number | null;
  content: unknown;
  attachmentVersionIds: string[];
  status: SessionInputStatus;
  /** Dispatch order among queued messages; null follows the input sequence. */
  queuePosition: number | null;
  claim: unknown;
  blockedReason: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ListInputsOptions {
  afterSeq?: number;
  limit?: number;
  pendingOnly?: boolean;
  afterEventSeq?: number;
  historyFromInputSeq?: number;
  /**
   * Defaults to `true`: the full `authorityCeiling` is materialized. Pass
   * `false` only when the caller never reads `authorityCeiling`; the column is
   * then projected away so large ceilings are not hydrated.
   */
  withAuthorityCeiling?: boolean;
  /** Project only `authorityCeiling.continuationRunId` instead of the full ceiling. */
  withContinuationRunId?: boolean;
  /**
   * Project only the ceiling facts detail surfaces read: `executionOptions.taskMode`,
   * `continuationRunId`, `questionResponseMode` and `trigger`. Use for conversation
   * projections and session detail, which never read the rest of the ceiling.
   */
  withDetailCeiling?: boolean;
}

export interface DraftCredential {
  draftId: string;
  submissionToken: string;
  expiresAt: Date;
}

/** T2 evidence transitions the service drives after acceptance. */
export type InputEvidenceStep =
  | 'runtime_received'
  | 'applied'
  | 'processed'
  | 'failed'
  | 'canceled'
  | 'queued'
  | 'rejected'
  | 'blocked';

export interface ClaimQueuedInput {
  input: SessionInputRecord;
  /** Claim evidence stored on the row (claimed_by_run + requestRef). */
  claim: { claimedByRun: string; requestRef: string; claimedAt: string };
}

/**
 * Admission-facing store operations (T1 accept + T2 evidence). Implemented
 * by PgSessionAdmission and InMemorySessionAdmission with identical
 * semantics; the service layer composes this with SessionStore.
 */
export interface SessionAdmissionStore {
  /** Check the signed statement before any model preflight; acceptance repeats this under its own lock. */
  reviewTargetPolicy?(
    tenantId: string,
    sessionId: string,
    actorId: string,
    inputId: string
  ): Promise<number | null>;
  readDiscussionReview?(
    tenantId: string,
    sessionId: string,
    actorId: string,
    requestId: string,
    sourceId: string,
    agentId: string,
    revisionId: string
  ): Promise<{
    text: string;
    authorId: string;
    instruction: string;
    sourceSeq: number;
    requestSeq: number;
    policyRevision: number;
  } | null>;
  recoverConversation(
    command: import('./recovery/model.js').RecoverConversationCommand
  ): Promise<import('./recovery/model.js').RecoveryReceipt>;
  /** Effect and receipt share the same token/session transaction. */
  applyControl(input: SessionControlIntent): Promise<SessionControlReceipt>;
  getControl(
    scope: { tenantId: string },
    sessionId: string,
    controlToken: string
  ): Promise<{
    intent: SessionControlIntent;
    receipt: SessionControlReceipt;
  } | null>;
  /** Durable effects whose cancel/event acknowledgement was interrupted. */
  unsettledControls(
    scope: { tenantId: string },
    sessionId: string
  ): Promise<
    Array<{
      intent: SessionControlIntent;
      receipt: SessionControlReceipt;
    }>
  >;
  createDraft(
    tenantId: string,
    actorId: string,
    ttlMs: number,
    now: Date
  ): Promise<DraftCredential>;

  draftIsLive(tenantId: string, actorId: string, token: string, now: Date): Promise<boolean>;

  getSubmission(
    tenantId: string,
    actorId: string,
    token: string
  ): Promise<SubmissionStatusView | null>;

  accept(input: AcceptSubmissionInput): Promise<AcceptSubmissionResult>;

  /** Shared reads never grant execution to a different logical service. */
  canExecuteSession?(scope: { tenantId: string }, sessionId: string): Promise<boolean>;

  getInput(
    scope: { tenantId: string },
    sessionId: string,
    inputId: string
  ): Promise<SessionInputRecord | null>;

  /** Event identity and route only. Execution must read the original ceiling. */
  getDeliveryInput?(
    scope: { tenantId: string },
    sessionId: string,
    inputId: string
  ): Promise<SessionInputRecord | null>;

  listInputs(
    scope: { tenantId: string },
    sessionId: string,
    options?: ListInputsOptions
  ): Promise<SessionInputRecord[]>;

  withdrawQueuedInput(
    scope: { tenantId: string },
    sessionId: string,
    inputId: string,
    now: Date
  ): Promise<'withdrawn' | 'not_queued' | 'not_found'>;

  /** Let a queued input leave a held queue ahead of everything still waiting,
   * like a message the user sent now. False when it no longer waits. */
  releaseQueuedInput?(
    scope: { tenantId: string },
    sessionId: string,
    inputId: string,
    now: Date
  ): Promise<boolean>;

  markInputEvidence(
    scope: { tenantId: string },
    sessionId: string,
    inputId: string,
    step: InputEvidenceStep,
    detail: { claim?: unknown; blockedReason?: string },
    now: Date
  ): Promise<boolean>;

  claimNextQueued(
    scope: { tenantId: string },
    sessionId: string,
    claimedByRun: string,
    requestRef: string,
    now: Date
  ): Promise<ClaimQueuedInput | null>;

  /** Current live mainline (root/continuation, non-terminal) run, if any. */
  liveRuns(
    scope: { tenantId: string },
    sessionId: string,
    beforeStopEpoch?: number
  ): Promise<string[]>;

  liveRootRun(
    scope: { tenantId: string },
    sessionId: string
  ): Promise<{ runId: string; status: string } | null>;

  /**
   * Latest mainline (root/continuation) binding regardless of liveness —
   * a stop with nothing live to cancel distinguishes a target that already
   * settled in the ledger (target_settled, §4.3/R04) from a session that
   * never ran ('stopped').
   */
  mainlineRunOf(
    scope: { tenantId: string },
    sessionId: string
  ): Promise<{ runId: string; status: string } | null>;

  /**
   * A scheduled input that lost the live-root race at delivery time goes
   * back to the queue instead of forcing a second root.
   */
  requeueIfUnclaimed(
    scope: { tenantId: string },
    sessionId: string,
    inputId: string,
    now: Date,
    failureReason?: string
  ): Promise<boolean>;

  /**
   * US04 scheduler scan: open sessions with work the steady pump can
   * converge — queued inputs, accepted-but-unclaimed inputs (steer pending or
   * a crashed scheduled delivery), or open evidence (runtime_received /
   * applied) whose mainline may have settled. Bounded per pass; the advance
   * step re-derives all facts, so over-inclusion is only work, never error.
   */
  scanSessionsNeedingAdvance(
    limit: number,
    afterSessionId?: string
  ): Promise<readonly { sessionId: string; tenantId: string }[]>;

  /** T3 idempotency: one controlToken records one durable decision. */
  beginControl(input: {
    controlToken: string;
    sessionId: string;
    tenantId: string;
    actorType: PrincipalType;
    actorId: string;
    action: SessionControlIntent['action'];
    expectedControlRevision: number;
    now: Date;
  }): Promise<
    | { outcome: 'recorded' }
    | { outcome: 'duplicate'; result: { outcome: string; runId: string | null } }
  >;

  settleControl(
    tenantId: string,
    controlToken: string,
    outcome: 'acknowledged' | 'target_settled' | 'control_revision_conflict' | 'rejected',
    result: { outcome: string; runId: string | null },
    now: Date
  ): Promise<void>;
}

/** Derive debug identity only from the server-sealed execution binding. */
export function debugAgentOf(ceiling: unknown): string | null {
  const debug = (ceiling as { executionBinding?: { agentDebug?: { agentId?: unknown } } } | null)
    ?.executionBinding?.agentDebug;
  return typeof debug?.agentId === 'string' ? debug.agentId : null;
}

/** Stored with a planning input, so a later project reassignment cannot retarget its proposal. */
export function planningCeiling(ceiling: unknown, projectId: string | null): unknown {
  const value = ceiling as { executionOptions?: { taskMode?: string } } | null;
  return value?.executionOptions?.taskMode === 'plan'
    ? { ...value, planningProjectId: projectId }
    : (ceiling ?? null);
}
export function planReviewMatches(
  plan: import('@keeco/contracts').SessionPlanReference | undefined,
  current: {
    nextInputSeq: number;
    revision: number;
    controlRevision: number;
    policyRevision: number;
  },
  projectId: string | null,
  disposition: SubmissionDisposition
): boolean {
  return (
    !plan ||
    (disposition === 'scheduled' &&
      plan.nextInputSeq === current.nextInputSeq &&
      plan.controlRevision === current.controlRevision &&
      plan.policyRevision === current.policyRevision &&
      plan.projectId === projectId)
  );
}
