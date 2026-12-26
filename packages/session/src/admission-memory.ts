import { discussionAuthorOf } from './admission.js';
import type { DiscussionOrigin } from './admission.js';
import type { SessionDiscussionReference } from '@keeco/contracts';
import { deliveryRetryReady } from './admission.js';
import { inputPluginHistory } from './plugin-history.js';
import { goalAdmissionFence, goalAdmissionMatches } from './goal-admission.js';
import { isGoalContinuationActor, planningCeiling, planReviewMatches } from './admission.js';
import { recoverConversationMemory } from './recovery/memory.js';
import { inputInRecovery, type RecoverConversationCommand } from './recovery/model.js';
import { newEntityId } from '@keeco/ids';
import type {
  AcceptSubmissionInput,
  AcceptSubmissionResult,
  ClaimQueuedInput,
  DraftCredential,
  InputEvidenceStep,
  ListInputsOptions,
  SessionAdmissionStore,
  SessionInputRecord,
  SubmissionReceipt,
  SubmissionStatusView,
  SessionControlIntent,
  SessionControlReceipt
} from './admission.js';
import {
  debugAgentOf,
  answerContinuationOf,
  inputQuotaOwner,
  deliveryFailureEvidence,
  inputExcerptOf,
  isPromotedInput,
  compareQueuePosition,
  sameControlIntent,
  sentNowPosition
} from './admission.js';
import type { PrincipalType, SessionInputStatus } from './domain.js';
import { effectiveRole, roleAllows } from './domain.js';
import { DEFAULT_SESSION_TITLE } from './title.js';
import type { MemorySessionCore, MemoryDraftRow as DraftRow } from './memory.js';

/**
 * In-memory SessionAdmissionStore — the exact semantics of PgSessionAdmission
 * for single-node, no-database setups, sharing one MemorySessionCore with
 * InMemorySessionStore (the analogue of both PG stores reading the same
 * tables). Synchronous map access provides the atomicity PG gets from the
 * token-locked transaction; the per-session promise chain mirrors the session
 * row lock.
 */

interface SubmissionRow {
  tenantId: string;
  actorId: string;
  submissionToken: string;
  payloadDigest: string;
  receipt: SubmissionReceipt | null;
}

interface ControlRow {
  intent?: SessionControlIntent;
  receipt?: SessionControlReceipt;
  controlToken: string;
  sessionId: string;
  tenantId: string;
  actorType: PrincipalType;
  actorId: string;
  action: SessionControlIntent['action'];
  expectedControlRevision: number;
  outcome: 'pending' | 'acknowledged' | 'target_settled' | 'control_revision_conflict' | 'rejected';
  result: { outcome: string; runId: string | null } | null;
}

/** Controls that decide about one queued message. */
const QUEUED_INPUT_ACTIONS: readonly SessionControlIntent['action'][] = [
  'cancel_queued',
  'edit_queued',
  'steer_queued',
  'send_queued',
  'reorder_queued'
];

const EVIDENCE_ALLOWED: Record<InputEvidenceStep, readonly SessionInputStatus[]> = {
  runtime_received: ['attached', 'accepted'],
  applied: ['runtime_received'],
  processed: ['applied'],
  failed: ['runtime_received', 'applied'],
  canceled: ['runtime_received', 'applied'],
  queued: ['accepted', 'runtime_received'],
  rejected: ['accepted', 'queued', 'attached', 'runtime_received'],
  blocked: ['attached', 'runtime_received', 'applied']
};

function projectInput(row: SessionInputRecord, options?: ListInputsOptions): SessionInputRecord {
  // Mirror the SQLite/PG projection priority: an explicit opt-out wins, then
  // continuation, then detail, then the default full ceiling. `detail` keeps
  // only the four facts conversation views read, so a session whose ceilings
  // embed a large execution binding stays inside the owner's result budget.
  if (
    options?.withAuthorityCeiling !== false &&
    !options?.withContinuationRunId &&
    !options?.withDetailCeiling
  )
    return { ...row };
  const ceiling = row.authorityCeiling;
  const field = (key: string): string | null =>
    typeof ceiling === 'object' &&
    ceiling !== null &&
    typeof (ceiling as Record<string, unknown>)[key] === 'string'
      ? ((ceiling as Record<string, unknown>)[key] as string)
      : null;
  if (options?.withContinuationRunId) {
    const continuationRunId = field('continuationRunId');
    return { ...row, authorityCeiling: continuationRunId ? { continuationRunId } : null };
  }
  if (options?.withDetailCeiling) {
    const executionOptions =
      typeof ceiling === 'object' && ceiling !== null
        ? (ceiling as { executionOptions?: unknown }).executionOptions
        : undefined;
    const taskMode =
      typeof executionOptions === 'object' &&
      executionOptions !== null &&
      typeof (executionOptions as { taskMode?: unknown }).taskMode === 'string'
        ? (executionOptions as { taskMode: string }).taskMode
        : null;
    const continuationRunId = field('continuationRunId');
    const questionResponseMode = field('questionResponseMode');
    const trigger = field('trigger');
    if (
      taskMode === null &&
      continuationRunId === null &&
      questionResponseMode === null &&
      trigger === null
    )
      return { ...row, authorityCeiling: null };
    return {
      ...row,
      authorityCeiling: {
        ...(taskMode !== null ? { executionOptions: { taskMode } } : {}),
        ...(continuationRunId !== null ? { continuationRunId } : {}),
        ...(questionResponseMode !== null ? { questionResponseMode } : {}),
        ...(trigger !== null ? { trigger } : {})
      }
    };
  }
  return { ...row, authorityCeiling: null };
}

export class InMemorySessionAdmission implements SessionAdmissionStore {
  recoverConversation(command: RecoverConversationCommand) {
    return recoverConversationMemory(this.core, this.inputs, command);
  }
  /** A stop drops answer effects its runs raised that nobody has followed up yet. */
  private dropAnswerEffects(
    input: { sessionId: string; tenantId: string; scope: 'session' | 'run' },
    runIds: readonly string[]
  ): void {
    for (const question of this.core.questions.values()) {
      if (
        question.sessionId === input.sessionId &&
        question.tenantId === input.tenantId &&
        !question.followUpInputId &&
        (input.scope === 'session' || (question.askedByRun && runIds.includes(question.askedByRun)))
      ) {
        question.answerEffectsPending = false;
        question.followUpRequested = false;
        question.answerRecoveryAfter = null;
      }
    }
  }

  /** A stop ends the questions its runs asked: they stay unanswered records but hold nothing. */
  private endStoppedQuestions(
    input: { sessionId: string; tenantId: string; scope: 'session' | 'run' },
    runIds: readonly string[]
  ): void {
    for (const question of this.core.questions.values()) {
      if (
        question.sessionId === input.sessionId &&
        question.tenantId === input.tenantId &&
        question.status === 'asked' &&
        (input.scope === 'session' || (question.askedByRun && runIds.includes(question.askedByRun)))
      )
        question.blocking = 'none';
    }
  }

  async applyControl(input: SessionControlIntent): Promise<SessionControlReceipt> {
    return this.core.lock(input.sessionId, async () => {
      const rejected: SessionControlReceipt = {
        outcome: 'rejected',
        runId: null,
        runIds: [],
        controlRevision: 0,
        stopEpoch: 0,
        dispatchPaused: false
      };
      const prior = this.controls.get(input.controlToken);
      if (prior)
        return prior.intent && sameControlIntent(prior.intent, input) && prior.receipt
          ? structuredClone(prior.receipt)
          : rejected;
      const session = this.core.sessions.get(input.sessionId);
      if (!session || session.tenantId !== input.tenantId) return rejected;
      const role = effectiveRole(
        [...this.core.memberships.values()].filter(
          (member) => member.sessionId === input.sessionId
        ),
        input.actorType,
        input.actorId
      );
      const permission =
        input.action === 'stop'
          ? 'control.stop'
          : input.action === 'continue'
            ? 'control.continue'
            : 'input.withdraw';
      const receipt: SessionControlReceipt = {
        ...rejected,
        committed: true,
        controlRevision: session.controlRevision,
        stopEpoch: session.stopEpoch,
        dispatchPaused: session.dispatchPaused ?? false
      };
      if (session.lifecycle !== 'open' || !role || !roleAllows(role, permission))
        receipt.outcome = 'permission_denied';
      else if (session.controlRevision !== input.expectedControlRevision)
        receipt.outcome = 'control_revision_conflict';
      else if (QUEUED_INPUT_ACTIONS.includes(input.action)) {
        const row = (this.inputs.get(input.sessionId) ?? []).find(
          (candidate) => candidate.id === input.inputId
        );
        const member = [...this.core.memberships.values()].find(
          (candidate) =>
            candidate.sessionId === input.sessionId &&
            candidate.principalType === input.actorType &&
            candidate.principalId === input.actorId &&
            candidate.status === 'active'
        );
        const readable =
          member?.historyGrant ||
          (row && row.inputSeq >= (member?.historyFromInputSeq ?? Number.MAX_SAFE_INTEGER));
        const unclaimed =
          row &&
          input.action === 'cancel_queued' &&
          ['accepted', 'attached'].includes(row.status) &&
          !this.core.runs.hasInputRun(input.sessionId, row.id);
        receipt.outcome =
          !row || !readable
            ? 'not_found'
            : row.status !== 'queued' && !unclaimed
              ? 'not_queued'
              : 'withdrawn';
        if (row && receipt.outcome === 'withdrawn' && input.action === 'edit_queued') {
          if (row.actorType !== input.actorType || row.actorId !== input.actorId)
            receipt.outcome = 'permission_denied';
          else if (!input.text?.trim()) receipt.outcome = 'invalid_request';
          else {
            row.content =
              typeof row.content === 'object' && row.content !== null
                ? { ...row.content, text: input.text }
                : input.text;
            receipt.outcome = 'edited';
          }
        }
        if (row && receipt.outcome === 'withdrawn' && input.action === 'steer_queued') {
          const live = this.core.runs.liveRootOf(input.sessionId);
          if (row.actorType !== input.actorType || row.actorId !== input.actorId)
            receipt.outcome = 'permission_denied';
          else if (row.claim !== null || this.core.runs.hasInputRun(input.sessionId, row.id))
            receipt.outcome = 'not_queued';
          else if (
            session.dispatchPaused ||
            !live ||
            live.runId !== input.targetRunId ||
            !['pending', 'running'].includes(live.status)
          )
            receipt.outcome = 'steer_target_settled';
          else if (input.steerAuthorityCeiling === undefined) receipt.outcome = 'invalid_request';
          else {
            row.kind = 'steer';
            row.status = 'accepted';
            row.targetRunId = input.targetRunId!;
            row.authorityCeiling = input.steerAuthorityCeiling;
            row.blockedReason = null;
            receipt.outcome = 'steered';
            receipt.runId = input.targetRunId!;
          }
        }
        if (row && receipt.outcome === 'withdrawn' && input.action === 'send_queued') {
          const live = this.core.runs.liveRootOf(input.sessionId);
          if (row.actorType !== input.actorType || row.actorId !== input.actorId)
            receipt.outcome = 'permission_denied';
          else if (row.claim !== null || this.core.runs.hasInputRun(input.sessionId, row.id))
            receipt.outcome = 'not_queued';
          // The task the user saw may be yielding already; another one may not be interrupted.
          else if (input.targetRunId !== undefined && live?.runId !== input.targetRunId)
            receipt.outcome = 'send_target_settled';
          else {
            // Ahead of everything queued, including an earlier "sent now".
            const queued = (this.inputs.get(input.sessionId) ?? []).filter(
              (candidate) => candidate.status === 'queued'
            );
            row.queuePosition =
              Math.min(0, ...queued.map((candidate) => candidate.queuePosition ?? 0)) - 1;
            if (live && ['pending', 'running'].includes(live.status)) {
              // The running task yields now; a held queue stays held for the rest.
              receipt.stopEpoch += 1;
              receipt.runIds = this.core.runs.liveRunIds(input.sessionId);
              receipt.runId = live.runId;
              this.dropAnswerEffects(input, receipt.runIds);
            }
            receipt.outcome = 'promoted';
          }
        }
        if (row && receipt.outcome === 'withdrawn' && input.action === 'reorder_queued') {
          if (row.actorType !== input.actorType || row.actorId !== input.actorId)
            receipt.outcome = 'permission_denied';
          else if (
            isPromotedInput(row) ||
            row.claim !== null ||
            this.core.runs.hasInputRun(input.sessionId, row.id)
          )
            receipt.outcome = 'not_queued';
          else {
            const queued = (this.inputs.get(input.sessionId) ?? [])
              .filter((candidate) => candidate.status === 'queued')
              .sort(compareQueuePosition);
            const order = queued
              .filter((candidate) => !isPromotedInput(candidate))
              .map((candidate) => candidate.id)
              .filter((id) => id !== input.inputId);
            const at = input.beforeInputId ? order.indexOf(input.beforeInputId) : -1;
            if (input.beforeInputId && at < 0) receipt.outcome = 'not_queued';
            else {
              order.splice(at < 0 ? order.length : at, 0, input.inputId!);
              // Positions only order the queue; delivery timing keeps its own clock.
              order.forEach((id, index) => {
                const target = queued.find((candidate) => candidate.id === id);
                if (target) target.queuePosition = index + 1;
              });
              receipt.outcome = 'reordered';
            }
          }
        }
        if (row && ['withdrawn', 'edited', 'steered'].includes(receipt.outcome)) {
          if (receipt.outcome === 'withdrawn') row.status = 'withdrawn';
          row.updatedAt = input.now;
        }
      } else {
        if (input.action === 'continue' || input.scope === 'session') {
          receipt.stopEpoch += 1;
          receipt.dispatchPaused = input.action === 'stop';
        }
        if (input.action === 'stop') {
          const root = this.core.runs.liveRootOf(input.sessionId);
          receipt.runIds =
            input.scope === 'session'
              ? this.core.runs.liveRunIds(input.sessionId)
              : root
                ? [root.runId]
                : [];
          receipt.runId = root?.runId ?? null;
          if (input.scope !== 'session' && root) {
            const included = new Set(receipt.runIds);
            for (let changed = true; changed;) {
              changed = false;
              for (const id of this.core.runs.liveRunIds(input.sessionId)) {
                const parent = this.core.runs.bindingOf(id)?.parentRunId;
                if (parent && included.has(parent) && !included.has(id)) {
                  included.add(id);
                  changed = true;
                }
              }
            }
            receipt.runIds = [...included];
          }
          this.dropAnswerEffects(input, receipt.runIds);
          this.endStoppedQuestions(input, receipt.runIds);
          receipt.outcome = receipt.runIds.length
            ? 'stopping'
            : this.core.runs.mainlineOf(input.sessionId)
              ? 'target_settled'
              : 'stopped';
        } else receipt.outcome = 'continued';
      }
      if (
        [
          'withdrawn',
          'edited',
          'steered',
          'promoted',
          'reordered',
          'stopped',
          'stopping',
          'target_settled',
          'continued'
        ].includes(receipt.outcome)
      ) {
        receipt.controlRevision += 1;
        session.controlRevision = receipt.controlRevision;
        session.stopEpoch = receipt.stopEpoch;
        session.dispatchPaused = receipt.dispatchPaused;
        session.updatedAt = input.now;
      }
      this.controls.set(input.controlToken, {
        ...input,
        intent: structuredClone(input),
        receipt: structuredClone(receipt),
        outcome: 'pending',
        result: receipt
      });
      return receipt;
    });
  }
  async getControl(scope: { tenantId: string }, sessionId: string, controlToken: string) {
    const row = this.controls.get(controlToken);
    return row?.tenantId === scope.tenantId &&
      row.sessionId === sessionId &&
      row.intent &&
      row.receipt
      ? { intent: structuredClone(row.intent), receipt: structuredClone(row.receipt) }
      : null;
  }
  async unsettledControls(scope: { tenantId: string }, sessionId: string) {
    return [...this.controls.values()]
      .filter(
        (row) =>
          row.tenantId === scope.tenantId &&
          row.sessionId === sessionId &&
          row.outcome === 'pending' &&
          row.intent &&
          row.receipt
      )
      .map((row) => ({
        intent: structuredClone(row.intent!),
        receipt: structuredClone(row.receipt!)
      }));
  }
  private readonly core: MemorySessionCore;
  private readonly submissions = new Map<string, SubmissionRow>();
  private readonly inputs = new Map<string, SessionInputRecord[]>();
  private readonly controls = new Map<string, ControlRow>();

  constructor(core: MemorySessionCore) {
    this.core = core;
  }

  private draftKey(tenantId: string, actorId: string, token: string): string {
    return `${tenantId}|${actorId}|${token}`;
  }

  /** Twin of session_has_blocking_question: only a current mainline question
   * with a still-authorized source can hold its continuation. */
  private hasBlockingQuestion(sessionId: string): boolean {
    const session = this.core.sessions.get(sessionId);
    if (!session) return false;
    return [...this.core.questions.values()].some((question) => {
      if (
        question.sessionId !== sessionId ||
        question.tenantId !== session.tenantId ||
        question.status !== 'asked' ||
        question.blocking !== 'run' ||
        !question.askedByRun
      )
        return false;
      const binding = this.core.runs.bindingOf(question.askedByRun);
      const status = this.core.runs.statusOf(question.askedByRun);
      if (
        !binding ||
        binding.sessionId !== sessionId ||
        binding.runRole === 'child' ||
        binding.parentRunId ||
        (binding.stopEpoch ?? 0) !== session.stopEpoch ||
        !['pending', 'running', 'succeeded'].includes(status ?? '')
      )
        return false;
      const event = (this.core.events.get(sessionId) ?? []).find(
        (row) =>
          row.type === 'question.asked' &&
          (row.payload as { questionId?: string } | null)?.questionId === question.questionId
      );
      if (!event) return false;
      const member = [...this.core.memberships.values()].find(
        (row) =>
          row.sessionId === sessionId &&
          row.tenantId === session.tenantId &&
          row.principalType === event.actor.type &&
          row.principalId === event.actor.id
      );
      return (
        !!member &&
        member.status === 'active' &&
        ['owner', 'editor'].includes(member.role) &&
        (member.historyGrant ||
          (member.historyFromInputSeq ?? session.nextInputSeq) <= (question.sourceInputSeq ?? -1))
      );
    });
  }

  private answerContinuation(
    sessionId: string,
    actor: import('./admission.js').SessionActorRef,
    content: unknown
  ): boolean {
    const source = answerContinuationOf(actor, content);
    if (!source) return false;
    const question = this.core.questions.get(`${sessionId}|${source.questionId}`);
    return (
      question?.status === 'answered' &&
      question.followUpRequested === true &&
      (question.askedByRun === null || question.askedByRun === source.runId)
    );
  }

  private pendingAnswer(sessionId: string): boolean {
    return [...this.core.questions.values()].some(
      (q) =>
        q.sessionId === sessionId &&
        q.status === 'answered' &&
        q.followUpRequested === true &&
        q.answerEffectsPending === true &&
        q.followUpInputId === null
    );
  }

  async createDraft(
    tenantId: string,
    actorId: string,
    ttlMs: number,
    now: Date
  ): Promise<DraftCredential> {
    const row: DraftRow = {
      draftId: newEntityId(),
      tenantId,
      actorId,
      submissionToken: newEntityId(),
      consumedAt: null,
      expiresAt: new Date(now.getTime() + ttlMs)
    };
    this.core.drafts.set(this.draftKey(tenantId, actorId, row.submissionToken), row);
    return { draftId: row.draftId, submissionToken: row.submissionToken, expiresAt: row.expiresAt };
  }

  async draftIsLive(tenantId: string, actorId: string, token: string, now: Date): Promise<boolean> {
    const row = this.core.drafts.get(this.draftKey(tenantId, actorId, token));
    return !!row && row.consumedAt === null && row.expiresAt > now;
  }

  async getSubmission(
    tenantId: string,
    actorId: string,
    token: string
  ): Promise<SubmissionStatusView | null> {
    const row = this.submissions.get(this.draftKey(tenantId, actorId, token));
    if (!row) return null;
    if (!row.receipt) return { status: 'not_accepted' };
    return {
      status: 'accepted',
      sessionId: row.receipt.sessionId,
      inputId: row.receipt.inputId
    };
  }

  async accept(input: AcceptSubmissionInput): Promise<AcceptSubmissionResult> {
    if (isGoalContinuationActor(input.actor) && !input.sessionId)
      return { outcome: 'goal_state_changed' };
    // This store has no project authority; never accept an unchecked association.
    if (input.projectId) return { outcome: 'permission_denied' };
    return this.core.lock(
      `submission:${this.draftKey(input.tenantId, input.actor.id, input.submissionToken)}`,
      () => this.core.lock('input-admission', () => this.acceptLocked(input))
    );
  }

  private async acceptLocked(input: AcceptSubmissionInput): Promise<AcceptSubmissionResult> {
    // 1. Same-token serialization: digest conflict / receipt replay first.
    const submissionKey = this.draftKey(input.tenantId, input.actor.id, input.submissionToken);
    const raced = this.submissions.get(submissionKey);
    if (raced) {
      if (
        raced.payloadDigest !== input.payloadDigest &&
        !(raced.receipt && input.legacyAcceptedDigests?.includes(raced.payloadDigest))
      ) {
        return { outcome: 'submission_conflict' };
      }
      if (raced.receipt) {
        return {
          outcome: 'replay',
          sessionId: raced.receipt.sessionId,
          inputId: raced.receipt.inputId,
          receipt: raced.receipt
        };
      }
    }

    // Validate presentation before mutating the in-memory transaction. A bad
    // trusted binding must not leave an input without its accepted event.
    const pluginHistory = inputPluginHistory(input.actor.authorityCeiling);
    const pending = [...this.inputs.values()]
      .flat()
      .filter(
        (row) =>
          row.tenantId === input.tenantId &&
          ['queued', 'accepted', 'attached', 'blocked'].includes(row.status)
      );
    const owned = pending.filter(
      (row) =>
        row.actorType === input.actor.type &&
        inputQuotaOwner(
          { type: row.actorType, id: row.actorId, authorityCeiling: row.authorityCeiling },
          row.tenantId
        ) === inputQuotaOwner(input.actor, input.tenantId)
    );
    const bytes = (rows: SessionInputRecord[]) =>
      rows.reduce((sum, row) => sum + Buffer.byteLength(JSON.stringify(row.content)), 0);
    const incoming = Buffer.byteLength(JSON.stringify(input.content));
    if (
      pending.length >= 1000 ||
      owned.length >= 32 ||
      incoming > 1024 * 1024 ||
      bytes(pending) + incoming > 64 * 1024 * 1024 ||
      bytes(owned) + incoming > 4 * 1024 * 1024
    )
      return { outcome: 'queue_capacity_exceeded' };

    if (
      debugAgentOf(input.actor.authorityCeiling) &&
      !input.targetRunId &&
      (input.kind === 'advance' || input.kind === 'queue')
    ) {
      let active = 0;
      for (const [sessionId, rows] of this.inputs) {
        const session = this.core.sessions.get(sessionId);
        if (session?.tenantId !== input.tenantId || session.workspaceId !== input.workspaceId)
          continue;
        for (const row of rows) {
          if (
            row.actorId !== input.actor.id ||
            !debugAgentOf(row.authorityCeiling) ||
            !['advance', 'queue'].includes(row.kind)
          )
            continue;
          if (
            this.core.runs.hasLiveInputRun(sessionId, row.id) ||
            (!this.core.runs.hasInputRun(sessionId, row.id) &&
              ['accepted', 'queued', 'attached', 'runtime_received', 'applied', 'blocked'].includes(
                row.status
              ))
          )
            active++;
        }
      }
      if (active >= (input.debugRunLimit ?? 2)) return { outcome: 'debug_quota_exceeded' };
    }

    // 2. Draft consumption (same atomic step as the PG transaction). Service
    // actors are exempt — deterministic tokens (goal wakes) dedup through the
    // submission row; a draft credential would break their crash recovery.
    const draft = this.core.drafts.get(submissionKey);
    if (input.actor.type !== 'service') {
      if (!draft || draft.consumedAt !== null || draft.expiresAt <= input.now) {
        return { outcome: 'draft_invalid' };
      }
    }

    // 3. Lock-or-create the session (per-session chain = session row lock).
    const sessionId = input.sessionId ?? newEntityId();
    return this.core.lock(sessionId, async () => {
      let session = this.core.sessions.get(sessionId);
      if (input.sessionId) {
        if (!session || session.tenantId !== input.tenantId) {
          return { outcome: 'session_not_found' } as const;
        }
        if (
          debugAgentOf(this.inputs.get(sessionId)?.[0]?.authorityCeiling) !==
          debugAgentOf(input.actor.authorityCeiling)
        )
          return { outcome: 'permission_denied' } as const;
        if (session.lifecycle !== 'open') {
          return { outcome: 'session_not_writable' } as const;
        }
        if (input.actor.type === 'human') {
          const members = [...this.core.memberships.values()].filter(
            (m) => m.sessionId === sessionId
          );
          const role = effectiveRole(members, input.actor.type, input.actor.id);
          if (!role || !roleAllows(role, 'input.submit'))
            return { outcome: 'permission_denied' } as const;
        }
      }
      if (
        input.discussionPolicyRevision !== undefined &&
        session?.policyRevision !== input.discussionPolicyRevision
      )
        return { outcome: 'discussion_audience_changed' } as const;
      let origin: DiscussionOrigin | undefined;
      if (input.discussionReference && session) {
        const recovery = session.conversationRecovery;
        const member = this.core.memberships.get(`${sessionId}|human|${input.actor.id}`);
        const boundary = member?.historyGrant
          ? 0
          : (member?.historyFromInputSeq ?? session.nextInputSeq);
        const events = new Map(
          (this.core.events.get(sessionId) ?? [])
            .filter(
              (event) =>
                event.type === 'input.accepted' && (event.audience ?? 'members') === 'members'
            )
            .map((event) => [
              event.itemId,
              event.payload as {
                sourceInputSeq?: number;
                discussionAuthor?: { id: string };
                discussionRelation?: SessionDiscussionReference & { rootInputId: string };
              }
            ])
        );
        const notes = (this.inputs.get(sessionId) ?? []).filter((row) => {
          const event = events.get('input:' + row.id);
          return (
            row.kind === 'context' &&
            row.status === 'attached' &&
            row.actorType === 'human' &&
            event?.discussionAuthor?.id === row.actorId &&
            (event.sourceInputSeq ?? row.inputSeq) >= boundary &&
            !inputInRecovery(recovery, row.inputSeq)
          );
        });
        const reference = input.discussionReference;
        const target = notes.find((note) => note.id === reference.inputId);
        const rootId =
          events.get('input:' + reference.inputId)?.discussionRelation?.rootInputId ??
          reference.inputId;
        const root = notes.find((note) => note.id === rootId);
        const changed = notes.some((note) => {
          const relation = events.get('input:' + note.id)?.discussionRelation;
          return relation?.kind === 'correction' && relation.inputId === reference.inputId;
        });
        if (
          !target ||
          !root ||
          changed ||
          (reference.kind === 'correction' && target.actorId !== input.actor.id)
        )
          return { outcome: 'discussion_reference_changed' } as const;
        origin = { rootInputId: root.id, sourceInputSeq: root.inputSeq };
      }
      if (!session) {
        session = {
          id: sessionId,
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
          ownerType: input.actor.type,
          ownerId: input.actor.id,
          lifecycle: 'open',
          title: DEFAULT_SESSION_TITLE,
          revision: 0,
          controlRevision: 0,
          policyRevision: 0,
          stopEpoch: 0,
          mainRunId: null,
          nextInputSeq: 1,
          nextEventSeq: 0,
          createdAt: input.now,
          updatedAt: input.now
        };
        this.core.sessions.set(sessionId, session);
        this.core.memberships.set(`${sessionId}|${input.actor.type}|${input.actor.id}`, {
          id: newEntityId(),
          sessionId,
          tenantId: input.tenantId,
          principalType: input.actor.type,
          principalId: input.actor.id,
          role: 'owner',
          historyGrant: true,
          historyFromInputSeq: null,
          status: 'active',
          policyRevision: 0,
          createdAt: input.now,
          updatedAt: input.now
        });
      }

      if (isGoalContinuationActor(input.actor)) {
        const fence = goalAdmissionFence(input.actor);
        const goal = fence ? this.core.goals.get(fence.goalId) : null;
        const member = [...this.core.memberships.values()].find(
          (m) =>
            m.sessionId === sessionId &&
            m.tenantId === input.tenantId &&
            m.principalType === 'human' &&
            m.principalId === goal?.authorization?.principalId &&
            m.status === 'active' &&
            ['owner', 'editor'].includes(m.role)
        );
        if (
          !goalAdmissionMatches(input, goal, {
            ...session,
            dispatchPaused: session.dispatchPaused ?? false
          }) ||
          !member ||
          (!member.historyGrant &&
            (member.historyFromInputSeq ?? session.nextInputSeq) >
              goal!.authorization!.sourceInputSeq)
        )
          return { outcome: 'goal_state_changed' } as const;
      }

      const resumeOnInput =
        session.dispatchPaused &&
        input.actor.type === 'human' &&
        ['advance', 'queue'].includes(input.kind);

      // 4. Steer validation against the exact target run.
      if (input.kind === 'steer' && session.dispatchPaused)
        return { outcome: 'target_settled' } as const;
      if (input.kind === 'steer') {
        if (!input.targetRunId) return { outcome: 'target_settled' } as const;
        const binding = this.core.runs.bindingOf(input.targetRunId);
        if (
          !binding ||
          binding.sessionId !== sessionId ||
          this.core.runs.isTerminal(input.targetRunId)
        ) {
          return { outcome: 'target_settled' } as const;
        }
        if (
          input.expectedControlRevision !== undefined &&
          input.expectedControlRevision !== session.controlRevision
        ) {
          return { outcome: 'control_revision_conflict' } as const;
        }
      }

      // 5. Disposition against the live mainline.
      const answerSource = answerContinuationOf(input.actor, input.content);
      const answerQuestion = answerSource
        ? this.core.questions.get(`${sessionId}|${answerSource.questionId}`)
        : undefined;
      if (
        answerSource &&
        (!answerQuestion ||
          answerQuestion.tenantId !== input.tenantId ||
          answerQuestion.status !== 'answered' ||
          !answerQuestion.followUpRequested ||
          !answerQuestion.answerEffectsPending ||
          answerQuestion.followUpInputId !== null ||
          !answerQuestion.answeredAt ||
          input.now.getTime() >= answerQuestion.answeredAt.getTime() + 300_000 ||
          (answerQuestion.askedByRun !== null && answerQuestion.askedByRun !== answerSource.runId))
      )
        return { outcome: 'permission_denied' } as const;
      const answer = this.answerContinuation(sessionId, input.actor, input.content);
      let disposition: 'scheduled' | 'queued' | 'steer_pending' | 'attached';
      let status: SessionInputStatus;
      if (input.kind === 'steer') {
        disposition = 'steer_pending';
        status = 'accepted';
      } else if (input.kind === 'context') {
        disposition = 'attached';
        status = 'attached';
      } else if (
        input.kind === 'queue' ||
        (session.dispatchPaused && !resumeOnInput) ||
        this.hasBlockingQuestion(sessionId)
      ) {
        // Explicit queue semantics: the caller asked for the queue, not a run
        // intent — only the scheduler's claim delivers it (contract §4.3: a
        // queued input lands as a formal message only once claimed). An idle
        // mainline never promotes it inline.
        disposition = 'queued';
        status = 'queued';
      } else if (
        this.core.runs.liveRootOf(sessionId) ||
        (this.inputs.get(sessionId) ?? []).some(
          (row) =>
            ['advance', 'queue'].includes(row.kind) &&
            (['accepted', 'attached'].includes(row.status) ||
              (!answer && row.status === 'queued') ||
              (isGoalContinuationActor(input.actor) &&
                ['runtime_received', 'applied'].includes(row.status)))
        ) ||
        (!answer && this.pendingAnswer(sessionId))
      ) {
        disposition = 'queued';
        status = 'queued';
      } else {
        disposition = 'scheduled';
        status = 'accepted';
      }

      // Decide under the admission lock, after receipt replay and before creating input.
      if (isGoalContinuationActor(input.actor) && disposition !== 'scheduled') {
        return { outcome: 'session_busy' } as const;
      }

      if (!planReviewMatches(input.reviewedPlan, session, null, disposition))
        return { outcome: 'plan_review_stale' };
      const inputId = newEntityId();
      if (resumeOnInput) {
        session.dispatchPaused = false;
        session.stopEpoch += 1;
        session.controlRevision += 1;
        const log = this.core.events.get(sessionId) ?? [];
        this.core.events.set(sessionId, log);
        log.push({
          sessionId,
          seq: session.nextEventSeq++,
          eventId: 'resume:' + inputId,
          schemaVersion: 1,
          source: { kind: 'session', id: sessionId, eventId: 'resume:' + inputId },
          actor: { type: input.actor.type, id: input.actor.id },
          type: 'control.acknowledged',
          itemId: null,
          payload: {
            action: 'continue',
            outcome: 'continued',
            controlRevision: session.controlRevision,
            dispatchPaused: false,
            sourceInputId: inputId
          },
          occurredAt: input.now
        });
      }
      const inputSeq = session.nextInputSeq;
      const eventSeq = session.nextEventSeq;
      const record: SessionInputRecord = {
        id: inputId,
        sessionId,
        tenantId: input.tenantId,
        inputSeq,
        actorType: input.actor.type,
        actorId: input.actor.id,
        authorityCeiling: planningCeiling(input.actor.authorityCeiling, null),
        kind: input.kind,
        targetRunId: input.targetRunId ?? null,
        expectedControlRevision: input.expectedControlRevision ?? null,
        content: input.content ?? null,
        attachmentVersionIds: [...(input.attachmentVersionIds ?? [])],
        status,
        queuePosition: null,
        claim: null,
        blockedReason: null,
        createdAt: input.now,
        updatedAt: input.now
      };
      const log = this.core.events.get(sessionId) ?? [];
      this.core.events.set(sessionId, log);
      log.push({
        sessionId,
        seq: eventSeq,
        eventId: `input:${inputId}:accepted`,
        schemaVersion: 1,
        source: { kind: 'session', id: sessionId, eventId: `input:${inputId}:accepted` },
        actor: { type: input.actor.type, id: input.actor.id },
        itemId: `input:${inputId}`,
        type: 'input.accepted',
        payload: {
          ...pluginHistory,
          inputId,
          inputSeq,
          kind: input.kind,
          disposition,
          ...(input.actor.type === 'human' && input.actor.senderDevice
            ? { senderDevice: input.actor.senderDevice }
            : {}),
          ...discussionAuthorOf(input, origin),
          targetRunId: input.targetRunId ?? null,
          ...(answerSource
            ? {
                origin: 'question-answer',
                questionId: answerSource.questionId,
                continuationRunId: answerSource.runId,
                responseMode: answerSource.responseMode
              }
            : {}),
          ...(input.handoffOrigin
            ? { origin: 'keebot-handoff', sourceSessionId: input.handoffOrigin.sourceSessionId }
            : {}),
          // US10: bounded display excerpt (same rule as the PG admission).
          ...inputExcerptOf(input.content)
        },
        occurredAt: input.now
      });
      if (debugAgentOf(input.actor.authorityCeiling)) {
        // T8: record the sealed debug agent AND its owning user subject —
        // the pair listDebugSessions filters on (the mirror of the PG
        // input_seq=1 ceiling join).
        const ceiling = input.actor.authorityCeiling as {
          executionBinding?: {
            principal?: { subject?: { kind?: unknown; id?: unknown } };
          };
        } | null;
        const ownerId = ceiling?.executionBinding?.principal?.subject;
        this.core.debugSessions.set(sessionId, {
          agentId: debugAgentOf(input.actor.authorityCeiling)!,
          ownerId: ownerId?.kind === 'user' && typeof ownerId.id === 'string' ? ownerId.id : ''
        });
      }
      session.nextInputSeq = inputSeq + 1;
      session.nextEventSeq = eventSeq + 1;
      session.updatedAt = input.now;
      const queue = this.inputs.get(sessionId) ?? [];
      this.inputs.set(sessionId, queue);
      queue.push(record);
      if (answerQuestion) answerQuestion.followUpInputId = inputId;
      const receipt: SubmissionReceipt = {
        sessionId,
        inputId,
        inputSeq,
        disposition,
        eventSeq,
        controlRevision: session.controlRevision
      };
      this.submissions.set(submissionKey, {
        tenantId: input.tenantId,
        actorId: input.actor.id,
        submissionToken: input.submissionToken,
        payloadDigest: input.payloadDigest,
        receipt
      });
      if (draft) draft.consumedAt = input.now;
      return { outcome: 'accepted', ...receipt, createdAt: input.now };
    });
  }

  async getInput(
    scope: { tenantId: string },
    sessionId: string,
    inputId: string
  ): Promise<SessionInputRecord | null> {
    const record = (this.inputs.get(sessionId) ?? []).find(
      (row) => row.id === inputId && row.tenantId === scope.tenantId
    );
    return record ? { ...record } : null;
  }

  async listInputs(
    scope: { tenantId: string },
    sessionId: string,
    options?: ListInputsOptions
  ): Promise<SessionInputRecord[]> {
    const limit = Math.min(Math.max(options?.limit ?? 100, 1), 1000);
    const from = options?.historyFromInputSeq ?? 0;
    const hidden = new Set<string | null>();
    if (from > 0)
      for (const event of this.core.events.get(sessionId) ?? []) {
        if (event.type !== 'input.accepted') continue;
        const p = event.payload as { discussionRelation?: unknown; sourceInputSeq?: number };
        if (
          p.discussionRelation &&
          typeof p.sourceInputSeq === 'number' &&
          p.sourceInputSeq < from &&
          event.itemId
        )
          hidden.add(event.itemId);
      }
    return (this.inputs.get(sessionId) ?? [])
      .filter((row) => row.inputSeq >= from && !hidden.has('input:' + row.id))
      .filter((row) => row.tenantId === scope.tenantId && row.inputSeq > (options?.afterSeq ?? 0))
      .filter(
        (row) =>
          options?.afterEventSeq === undefined ||
          !(this.core.items.get(sessionId) ?? []).some(
            (item) => item.itemId === 'input:' + row.id && item.throughSeq <= options.afterEventSeq!
          )
      )
      .filter(
        (row) =>
          !inputInRecovery(this.core.sessions.get(sessionId)?.conversationRecovery, row.inputSeq)
      )
      .filter(
        (row) =>
          !options?.pendingOnly ||
          ['queued', 'accepted', 'attached', 'runtime_received', 'applied'].includes(row.status)
      )
      .slice(0, limit)
      .map((row) => projectInput(row, options));
  }

  async withdrawQueuedInput(
    scope: { tenantId: string },
    sessionId: string,
    inputId: string,
    now: Date
  ): Promise<'withdrawn' | 'not_queued' | 'not_found'> {
    const record = (this.inputs.get(sessionId) ?? []).find(
      (row) => row.id === inputId && row.tenantId === scope.tenantId
    );
    if (!record) return 'not_found';
    if (record.status !== 'queued') return 'not_queued';
    record.status = 'withdrawn';
    record.updatedAt = now;
    return 'withdrawn';
  }

  async releaseQueuedInput(
    scope: { tenantId: string },
    sessionId: string,
    inputId: string,
    now: Date
  ): Promise<boolean> {
    return this.core.lock(sessionId, async () => {
      const queued = (this.inputs.get(sessionId) ?? []).filter(
        (row) => row.tenantId === scope.tenantId && row.status === 'queued'
      );
      const row = queued.find((candidate) => candidate.id === inputId);
      if (!row || row.claim !== null) return false;
      // Ahead of everything queued, including an earlier release.
      if (!sentNowPosition(row)) {
        row.queuePosition =
          Math.min(0, ...queued.map((candidate) => candidate.queuePosition ?? 0)) - 1;
        row.updatedAt = now;
      }
      return true;
    });
  }

  async markInputEvidence(
    scope: { tenantId: string },
    sessionId: string,
    inputId: string,
    step: InputEvidenceStep,
    detail: { claim?: unknown; blockedReason?: string },
    now: Date
  ): Promise<boolean> {
    const record = (this.inputs.get(sessionId) ?? []).find(
      (row) => row.id === inputId && row.tenantId === scope.tenantId
    );
    if (!record) return false;
    if (!EVIDENCE_ALLOWED[step].includes(record.status)) return false;
    record.status = step;
    if (step === 'queued') {
      record.kind = 'queue';
      record.targetRunId = null;
      record.claim = null;
    }
    if (detail.claim !== undefined) record.claim = detail.claim;
    if (detail.blockedReason !== undefined) record.blockedReason = detail.blockedReason;
    record.updatedAt = now;
    return true;
  }

  async claimNextQueued(
    scope: { tenantId: string },
    sessionId: string,
    claimedByRun: string,
    requestRef: string,
    now: Date
  ): Promise<ClaimQueuedInput | null> {
    return this.core.lock(sessionId, async () => {
      const session = this.core.sessions.get(sessionId);
      if (
        !session ||
        session.tenantId !== scope.tenantId ||
        session.lifecycle !== 'open' ||
        this.hasBlockingQuestion(sessionId)
      )
        return null;
      const queue = (this.inputs.get(sessionId) ?? []).filter(
        (row) => row.tenantId === scope.tenantId
      );
      // A held queue releases a message the user sent now, and only that one.
      if (session.dispatchPaused && !queue.some(isPromotedInput)) return null;
      if (
        this.core.runs.liveRootOf(sessionId) ||
        queue.some(
          (row) =>
            ['advance', 'queue'].includes(row.kind) && ['accepted', 'attached'].includes(row.status)
        )
      )
        return null;
      const next = queue
        .filter((row) => row.status === 'queued')
        .sort(
          (a, b) =>
            Number(
              this.answerContinuation(
                sessionId,
                { type: b.actorType, id: b.actorId, authorityCeiling: b.authorityCeiling },
                b.content
              )
            ) -
              Number(
                this.answerContinuation(
                  sessionId,
                  { type: a.actorType, id: a.actorId, authorityCeiling: a.authorityCeiling },
                  a.content
                )
              ) || compareQueuePosition(a, b)
        )[0];
      if (!next || !deliveryRetryReady(next.blockedReason, next.updatedAt, now)) return null;
      if (
        this.pendingAnswer(sessionId) &&
        !this.answerContinuation(
          sessionId,
          { type: next.actorType, id: next.actorId, authorityCeiling: next.authorityCeiling },
          next.content
        )
      )
        return null;
      const claim = { claimedByRun, requestRef, claimedAt: now.toISOString() };
      next.status = 'attached';
      next.claim = claim;
      next.updatedAt = now;
      return { input: { ...next }, claim };
    });
  }

  async liveRuns(
    scope: { tenantId: string },
    sessionId: string,
    beforeStopEpoch?: number
  ): Promise<string[]> {
    if (this.core.sessions.get(sessionId)?.tenantId !== scope.tenantId) return [];
    return this.core.runs.liveRunIds(sessionId, beforeStopEpoch);
  }

  async liveRootRun(
    scope: { tenantId: string },
    sessionId: string
  ): Promise<{ runId: string; status: string } | null> {
    const session = this.core.sessions.get(sessionId);
    if (!session || session.tenantId !== scope.tenantId) return null;
    return this.core.runs.liveRootOf(sessionId);
  }

  async mainlineRunOf(
    scope: { tenantId: string },
    sessionId: string
  ): Promise<{ runId: string; status: string } | null> {
    const session = this.core.sessions.get(sessionId);
    if (!session || session.tenantId !== scope.tenantId) return null;
    return this.core.runs.mainlineOf(sessionId);
  }

  async requeueIfUnclaimed(
    scope: { tenantId: string },
    sessionId: string,
    inputId: string,
    now: Date,
    failureReason?: string
  ): Promise<boolean> {
    const record = (this.inputs.get(sessionId) ?? []).find(
      (row) => row.id === inputId && row.tenantId === scope.tenantId
    );
    if (
      !record ||
      !['accepted', 'attached'].includes(record.status) ||
      !['advance', 'queue'].includes(record.kind) ||
      // A queue claim can name the previous mainline as a scheduling hint.
      // Only a run actually bound to this input proves committed delivery.
      this.core.runs.hasInputRun(sessionId, inputId)
    )
      return false;
    const failure = failureReason
      ? deliveryFailureEvidence(record.blockedReason, failureReason)
      : undefined;
    record.status = failure?.status ?? 'queued';
    if (failure) record.blockedReason = failure.blockedReason;
    record.claim = null;
    record.updatedAt = now;
    return true;
  }

  async scanSessionsNeedingAdvance(
    limit: number,
    afterSessionId?: string
  ): Promise<readonly { sessionId: string; tenantId: string }[]> {
    const found: { sessionId: string; tenantId: string }[] = [];
    for (const [sessionId, session] of [...this.core.sessions].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0
    )) {
      if (afterSessionId !== undefined && sessionId <= afterSessionId) continue;
      const queue = this.inputs.get(sessionId) ?? [];
      const dirtyDelegation = [...this.core.delegations.values()].some(
        (d) =>
          d.sessionId === sessionId &&
          !(this.core.events.get(sessionId) ?? []).some(
            (e) =>
              e.type === 'delegation.updated' &&
              (e.payload as { delegationId?: string })?.delegationId === d.id &&
              e.occurredAt >= d.updatedAt
          )
      );
      // A root submitted by a workflow can settle without any queued Session input.
      // Keep it discoverable until the shared projection has recorded its terminal fact.
      const unsettledMain =
        session.lifecycle === 'open' &&
        session.mainRunId !== null &&
        !(this.core.events.get(sessionId) ?? []).some(
          (event) =>
            event.type === 'run.settled' && event.eventId === `run:${session.mainRunId}:settled`
        );
      const needs =
        unsettledMain ||
        (await this.unsettledControls({ tenantId: session.tenantId }, sessionId)).length > 0 ||
        dirtyDelegation ||
        this.core.runs.liveRunIds(sessionId).length > 0 ||
        (session.lifecycle === 'open' &&
          queue.some(
            (row) =>
              (row.status === 'queued' &&
                (!session.dispatchPaused || isPromotedInput(row)) &&
                !this.hasBlockingQuestion(sessionId)) ||
              (row.status === 'attached' &&
                ['advance', 'queue'].includes(row.kind) &&
                (!session.dispatchPaused || (row.queuePosition ?? 0) < 0) &&
                !this.hasBlockingQuestion(sessionId)) ||
              (row.status === 'accepted' && row.claim === null) ||
              row.status === 'runtime_received' ||
              row.status === 'applied'
          ));
      if (needs) found.push({ sessionId, tenantId: session.tenantId });
      if (found.length >= limit) break;
    }
    return found;
  }

  async beginControl(input: {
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
  > {
    const existing = this.controls.get(input.controlToken);
    if (existing) {
      if (
        existing.tenantId !== input.tenantId ||
        existing.sessionId !== input.sessionId ||
        existing.actorType !== input.actorType ||
        existing.actorId !== input.actorId ||
        existing.action !== input.action
      )
        return { outcome: 'duplicate', result: { outcome: 'rejected', runId: null } };
      return {
        outcome: 'duplicate',
        result: existing.result ?? { outcome: 'unknown', runId: null }
      };
    }
    this.controls.set(input.controlToken, {
      controlToken: input.controlToken,
      sessionId: input.sessionId,
      tenantId: input.tenantId,
      actorType: input.actorType,
      actorId: input.actorId,
      action: input.action,
      expectedControlRevision: input.expectedControlRevision,
      outcome: 'pending',
      result: null
    });
    return { outcome: 'recorded' };
  }

  async settleControl(
    tenantId: string,
    controlToken: string,
    outcome: 'acknowledged' | 'target_settled' | 'control_revision_conflict' | 'rejected',
    result: { outcome: string; runId: string | null },
    _now: Date
  ): Promise<void> {
    const row = this.controls.get(controlToken);
    if (!row || row.tenantId !== tenantId) return;
    row.outcome = outcome;
    row.result = result;
  }
}
