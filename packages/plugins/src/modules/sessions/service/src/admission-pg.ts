import { discussionReviewQuery } from '@keeco/storage/session-discussion';
import { discussionAuthorOf } from './admission.js';
import { discussionHistoryFence, discussionOrigin, discussionTargetQuery } from './discussion.js';
import { deliveryRetryReady } from './admission.js';
import { inputPluginHistory } from './plugin-history.js';
import { commitSessionTransaction } from './commit-policy-pg.js';
import { goalAdmissionFence, goalAdmissionMatches, goalAdmissionRecord } from './goal-admission.js';
import { isGoalContinuationActor, planningCeiling, planReviewMatches } from './admission.js';
import { isCompanionGreetingActor } from './companion-greeting.js';
import { recoverConversationPg } from './recovery/pg.js';
import type { RecoverConversationCommand } from './recovery/model.js';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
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
  sameControlIntent
} from './admission.js';
import { roleAllows } from './domain.js';
import type { PrincipalType, SessionInputKind, SessionInputStatus } from './domain.js';
import { DEFAULT_SESSION_TITLE } from './title.js';
import { admitProject } from './projects-pg.js';

/**
 * PG implementation of the T1/T2 admission store (migration 0164 tables).
 * `accept` is the single token-locked, session-locked transaction: it
 * serializes same-token submits through the (tenant, actor, token) unique
 * key, decides queue-vs-schedule against the LIVE run ledger (agent_runs
 * partial index predicate), allocates input and event seqs under the session
 * row lock, and stores the exact receipt for token-based recovery.
 */

const LIVE_ROOT_SQL = `run_role IN ('root', 'continuation') AND parent_run_id IS NULL
     AND status IN ('pending', 'running', 'canceling')`;

const ANSWER_INPUT_SQL = `i.actor_type='service' AND i.actor_id='delegation' AND EXISTS (
  SELECT 1 FROM session_questions q WHERE q.session_id=i.session_id AND q.tenant_id=i.tenant_id
    AND q.question_id=i.content->>'questionId' AND q.status='answered' AND q.follow_up_requested
    AND i.authority_ceiling->>'continuationRunId' IS NOT NULL
    AND (q.asked_by_run IS NULL OR q.asked_by_run=i.authority_ceiling->>'continuationRunId'))`;
/** Queued messages by dispatch order: sent-now first, then assigned positions, then sequence. */
const QUEUE_ORDER_SQL = `(COALESCE(i.queue_position,0) < 0) DESC, i.queue_position ASC NULLS LAST, i.input_seq ASC`;
/** Controls that decide about one queued message. */
const QUEUED_INPUT_ACTIONS: readonly SessionControlIntent['action'][] = [
  'cancel_queued',
  'edit_queued',
  'steer_queued',
  'send_queued',
  'reorder_queued'
];

/** Interrupts a scope: its live runs and the answer effects a stop must drop. */
async function interruptScope(
  client: PoolClient,
  input: { sessionId: string; tenantId: string; scope: 'session' | 'run' },
  receipt: SessionControlReceipt
): Promise<void> {
  const runs = await client.query<{
    id: string;
    run_role: string;
    parent_run_id: string | null;
  }>(
    `WITH RECURSIVE tree AS (
      SELECT id,run_role,parent_run_id FROM agent_runs WHERE session_id=$1 AND tenant_id=$2
        AND status IN ('pending','running','canceling')
        AND ($3='session' OR (run_role IN ('root','continuation') AND parent_run_id IS NULL))
      UNION
      SELECT child.id,child.run_role,child.parent_run_id FROM agent_runs child JOIN tree ON child.parent_run_id=tree.id
        WHERE child.session_id=$1 AND child.tenant_id=$2 AND child.status IN ('pending','running','canceling')
    ) SELECT * FROM tree ORDER BY id`,
    [input.sessionId, input.tenantId, input.scope]
  );
  receipt.runIds = runs.rows.map((run) => run.id);
  await client.query(
    `UPDATE session_questions SET answer_effects_pending=false,
      follow_up_requested=false, answer_recovery_after=NULL
    WHERE tenant_id=$1 AND session_id=$2 AND follow_up_input_id IS NULL
      AND ($3='session' OR asked_by_run=ANY($4::text[]))`,
    [input.tenantId, input.sessionId, input.scope, receipt.runIds]
  );
  receipt.runId =
    runs.rows.find(
      (run) => run.parent_run_id === null && ['root', 'continuation'].includes(run.run_role)
    )?.id ?? null;
}

interface InputRow extends QueryResultRow {
  id: string;
  session_id: string;
  tenant_id: string;
  input_seq: string | number;
  actor_type: string;
  actor_id: string;
  authority_ceiling: unknown;
  authority_continuation_run_id?: string | null;
  authority_task_mode?: string | null;
  authority_question_response_mode?: string | null;
  authority_trigger?: string | null;
  kind: string;
  target_run_id: string | null;
  expected_control_revision: string | number | null;
  content: unknown;
  attachment_version_ids: unknown;
  status: string;
  queue_position: number | string | null;
  claim: unknown;
  blocked_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

const INPUT_COLUMNS = `id, session_id, tenant_id, input_seq, actor_type, actor_id, kind,
  target_run_id, expected_control_revision, content, attachment_version_ids, status,
  claim, blocked_reason, created_at, updated_at`;

type InputCeilingMode = 'full' | 'continuation' | 'detail' | 'none';

function detailCeiling(row: InputRow): unknown {
  const ceiling: Record<string, unknown> = {};
  if (row.authority_task_mode) ceiling['executionOptions'] = { taskMode: row.authority_task_mode };
  if (row.authority_continuation_run_id)
    ceiling['continuationRunId'] = row.authority_continuation_run_id;
  if (row.authority_question_response_mode)
    ceiling['questionResponseMode'] = row.authority_question_response_mode;
  if (row.authority_trigger) ceiling['trigger'] = row.authority_trigger;
  return Object.keys(ceiling).length > 0 ? ceiling : null;
}

function inputCeilingColumns(mode: InputCeilingMode): string {
  if (mode === 'full') return 'authority_ceiling';
  if (mode === 'continuation')
    return `authority_ceiling->>'continuationRunId' AS authority_continuation_run_id`;
  if (mode === 'detail')
    return `authority_ceiling->'executionOptions'->>'taskMode' AS authority_task_mode,
    authority_ceiling->>'continuationRunId' AS authority_continuation_run_id,
    authority_ceiling->>'questionResponseMode' AS authority_question_response_mode,
    authority_ceiling->>'trigger' AS authority_trigger`;
  return 'NULL AS authority_ceiling';
}

function mapInput(row: InputRow, ceiling: InputCeilingMode = 'full'): SessionInputRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    tenantId: row.tenant_id,
    inputSeq: Number(row.input_seq),
    actorType: row.actor_type as PrincipalType,
    actorId: row.actor_id,
    authorityCeiling:
      ceiling === 'full'
        ? row.authority_ceiling
        : ceiling === 'continuation'
          ? row.authority_continuation_run_id
            ? { continuationRunId: row.authority_continuation_run_id }
            : null
          : ceiling === 'detail'
            ? detailCeiling(row)
            : null,
    kind: row.kind as SessionInputKind,
    targetRunId: row.target_run_id,
    expectedControlRevision:
      row.expected_control_revision === null ? null : Number(row.expected_control_revision),
    content: row.content,
    attachmentVersionIds: Array.isArray(row.attachment_version_ids)
      ? (row.attachment_version_ids as string[])
      : [],
    status: row.status as SessionInputStatus,
    queuePosition: row.queue_position == null ? null : Number(row.queue_position),
    claim: row.claim,
    blockedReason: row.blocked_reason,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at)
  };
}

export class PgSessionAdmission implements SessionAdmissionStore {
  recoverConversation(command: RecoverConversationCommand) {
    return recoverConversationPg(this.pool, command);
  }
  async canExecuteSession(scope: { tenantId: string }, sessionId: string): Promise<boolean> {
    const result = await this.pool.query(
      'SELECT 1 FROM sessions WHERE id=$1 AND tenant_id=$2 AND keeco_owns_execution(execution_scope)',
      [sessionId, scope.tenantId]
    );
    return result.rowCount === 1;
  }
  async applyControl(input: SessionControlIntent): Promise<SessionControlReceipt> {
    const client = await this.pool.connect();
    const rejected: SessionControlReceipt = {
      outcome: 'rejected',
      runId: null,
      runIds: [],
      controlRevision: 0,
      stopEpoch: 0,
      dispatchPaused: false
    };
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO session_controls
        (control_token, session_id, tenant_id, actor_type, actor_id, action, expected_control_revision, intent)
        SELECT $1,$2,$3,$4,$5,$6,$7,$8::jsonb FROM sessions WHERE id=$2 AND tenant_id=$3
        ON CONFLICT (control_token) DO NOTHING`,
        [
          input.controlToken,
          input.sessionId,
          input.tenantId,
          input.actorType,
          input.actorId,
          input.action,
          input.expectedControlRevision,
          JSON.stringify(input)
        ]
      );
      const locked = await client.query<{
        intent: SessionControlIntent | null;
        result: SessionControlReceipt | null;
      }>('SELECT intent, result FROM session_controls WHERE control_token=$1 FOR UPDATE', [
        input.controlToken
      ]);
      const control = locked.rows[0];
      if (!control?.intent || !sameControlIntent(control.intent, input)) {
        await client.query('ROLLBACK');
        return rejected;
      }
      if (control.result) {
        await commitSessionTransaction(this.pool, client);
        return control.result;
      }
      const current = await client.query<{
        control_revision: string;
        stop_epoch: string;
        dispatch_paused: boolean;
        lifecycle: string;
      }>(
        'SELECT control_revision,stop_epoch,dispatch_paused,lifecycle FROM sessions WHERE id=$1 AND tenant_id=$2 FOR UPDATE',
        [input.sessionId, input.tenantId]
      );
      const session = current.rows[0];
      if (!session) {
        await client.query('ROLLBACK');
        return rejected;
      }
      const receipt: SessionControlReceipt = {
        ...rejected,
        committed: true,
        controlRevision: Number(session.control_revision),
        stopEpoch: Number(session.stop_epoch),
        dispatchPaused: session.dispatch_paused
      };
      const member = await client.query<{
        role: import('./domain.js').SessionMemberRole;
        history_grant: boolean;
        history_from_input_seq: string | null;
      }>(
        `SELECT role,history_grant,history_from_input_seq FROM session_memberships WHERE session_id=$1 AND tenant_id=$2
          AND principal_type=$3 AND principal_id=$4 AND status='active'`,
        [input.sessionId, input.tenantId, input.actorType, input.actorId]
      );
      const permission =
        input.action === 'stop'
          ? 'control.stop'
          : input.action === 'continue'
            ? 'control.continue'
            : 'input.withdraw';
      if (
        session.lifecycle !== 'open' ||
        !member.rows[0] ||
        !roleAllows(member.rows[0].role, permission)
      ) {
        receipt.outcome = 'permission_denied';
      } else if (receipt.controlRevision !== input.expectedControlRevision) {
        receipt.outcome = 'control_revision_conflict';
      } else if (QUEUED_INPUT_ACTIONS.includes(input.action)) {
        const queued = await client.query<{
          status: string;
          input_seq: string;
          actor_type: string;
          actor_id: string;
          claim: unknown;
          queue_position: number | null;
        }>(
          'SELECT status,input_seq,actor_type,actor_id,claim,queue_position FROM session_inputs WHERE id=$1 AND session_id=$2 AND tenant_id=$3 FOR UPDATE',
          [input.inputId, input.sessionId, input.tenantId]
        );
        const row = queued.rows[0];
        const grant = member.rows[0];
        const readable =
          grant.history_grant ||
          Number(row?.input_seq ?? 0) >=
            Number(grant.history_from_input_seq ?? Number.MAX_SAFE_INTEGER);
        const unclaimed =
          row &&
          input.action === 'cancel_queued' &&
          ['accepted', 'attached'].includes(row.status) &&
          !(
            await client.query(
              'SELECT 1 FROM agent_runs WHERE session_id=$1 AND tenant_id=$2 AND idempotency_key=$3 LIMIT 1',
              [input.sessionId, input.tenantId, 'session-input:' + input.inputId]
            )
          ).rowCount;
        receipt.outcome =
          !row || !readable
            ? 'not_found'
            : row.status !== 'queued' && !unclaimed
              ? 'not_queued'
              : 'withdrawn';
        if (receipt.outcome === 'withdrawn' && input.action === 'edit_queued') {
          if (row!.actor_type !== input.actorType || row!.actor_id !== input.actorId)
            receipt.outcome = 'permission_denied';
          else if (!input.text?.trim()) receipt.outcome = 'invalid_request';
          else {
            await client.query(
              `UPDATE session_inputs SET content=CASE WHEN jsonb_typeof(content)='object'
                THEN jsonb_set(content, '{text}', to_jsonb($4::text)) ELSE to_jsonb($4::text) END,
                updated_at=$5 WHERE id=$1 AND session_id=$2 AND tenant_id=$3`,
              [input.inputId, input.sessionId, input.tenantId, input.text, input.now]
            );
            receipt.outcome = 'edited';
          }
        }
        if (receipt.outcome === 'withdrawn' && input.action === 'steer_queued') {
          const target = await client.query<{ id: string }>(
            `SELECT id FROM agent_runs WHERE id=$1 AND session_id=$2 AND tenant_id=$3
              AND run_role IN ('root','continuation') AND parent_run_id IS NULL
              AND status IN ('pending','running') FOR UPDATE`,
            [input.targetRunId, input.sessionId, input.tenantId]
          );
          const claimed = await client.query(
            'SELECT 1 FROM agent_runs WHERE session_id=$1 AND tenant_id=$2 AND idempotency_key=$3 LIMIT 1',
            [input.sessionId, input.tenantId, 'session-input:' + input.inputId]
          );
          if (row!.actor_type !== input.actorType || row!.actor_id !== input.actorId)
            receipt.outcome = 'permission_denied';
          else if (row!.claim !== null || claimed.rowCount) receipt.outcome = 'not_queued';
          else if (receipt.dispatchPaused || !target.rows.length)
            receipt.outcome = 'steer_target_settled';
          else if (input.steerAuthorityCeiling === undefined) receipt.outcome = 'invalid_request';
          else {
            await client.query(
              `UPDATE session_inputs SET kind='steer',status='accepted',target_run_id=$4,
                authority_ceiling=$5::jsonb,blocked_reason=NULL,updated_at=$6
                WHERE id=$1 AND session_id=$2 AND tenant_id=$3`,
              [
                input.inputId,
                input.sessionId,
                input.tenantId,
                input.targetRunId,
                JSON.stringify(input.steerAuthorityCeiling),
                input.now
              ]
            );
            receipt.outcome = 'steered';
            receipt.runId = input.targetRunId!;
          }
        }
        if (receipt.outcome === 'withdrawn' && input.action === 'send_queued') {
          const claimed = await client.query(
            'SELECT 1 FROM agent_runs WHERE session_id=$1 AND tenant_id=$2 AND idempotency_key=$3 LIMIT 1',
            [input.sessionId, input.tenantId, 'session-input:' + input.inputId]
          );
          const live = (
            await client.query<{ id: string }>(
              `SELECT id FROM agent_runs WHERE session_id=$1 AND tenant_id=$2
                AND run_role IN ('root','continuation') AND parent_run_id IS NULL
                AND status IN ('pending','running','canceling')
              ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
              [input.sessionId, input.tenantId]
            )
          ).rows[0];
          if (row!.actor_type !== input.actorType || row!.actor_id !== input.actorId)
            receipt.outcome = 'permission_denied';
          else if (row!.claim !== null || claimed.rowCount) receipt.outcome = 'not_queued';
          // The task the user saw may be yielding already; another one may not be interrupted.
          else if (input.targetRunId !== undefined && live?.id !== input.targetRunId)
            receipt.outcome = 'send_target_settled';
          else {
            // Ahead of everything queued, including an earlier "sent now".
            const lowest = await client.query<{ lowest: number }>(
              `SELECT MIN(COALESCE(queue_position,0))::int AS lowest FROM session_inputs
               WHERE session_id=$1 AND tenant_id=$2 AND status='queued'`,
              [input.sessionId, input.tenantId]
            );
            await client.query(
              `UPDATE session_inputs SET queue_position=$4
               WHERE id=$1 AND session_id=$2 AND tenant_id=$3`,
              [
                input.inputId,
                input.sessionId,
                input.tenantId,
                Math.min(Number(lowest.rows[0]?.lowest ?? 0), 0) - 1
              ]
            );
            if (live && live.id) {
              // The running task yields now; a held queue stays held for the rest.
              receipt.stopEpoch += 1;
              await interruptScope(client, input, receipt);
            }
            receipt.outcome = 'promoted';
          }
        }
        if (receipt.outcome === 'withdrawn' && input.action === 'reorder_queued') {
          const claimed = await client.query(
            'SELECT 1 FROM agent_runs WHERE session_id=$1 AND tenant_id=$2 AND idempotency_key=$3 LIMIT 1',
            [input.sessionId, input.tenantId, 'session-input:' + input.inputId]
          );
          if (row!.actor_type !== input.actorType || row!.actor_id !== input.actorId)
            receipt.outcome = 'permission_denied';
          else if ((row!.queue_position ?? 0) < 0 || row!.claim !== null || claimed.rowCount)
            receipt.outcome = 'not_queued';
          else {
            const rows = (
              await client.query<{ id: string; queue_position: number | null }>(
                `SELECT i.id, i.queue_position FROM session_inputs i
                 WHERE i.session_id=$1 AND i.tenant_id=$2 AND i.status='queued'
                 ORDER BY ${QUEUE_ORDER_SQL} FOR UPDATE OF i`,
                [input.sessionId, input.tenantId]
              )
            ).rows.filter((queuedRow) => (queuedRow.queue_position ?? 0) >= 0);
            const order = rows
              .map((queuedRow) => queuedRow.id)
              .filter((id) => id !== input.inputId);
            const at = input.beforeInputId ? order.indexOf(input.beforeInputId) : -1;
            if (input.beforeInputId && at < 0) receipt.outcome = 'not_queued';
            else {
              order.splice(at < 0 ? order.length : at, 0, input.inputId!);
              // Positions only order the queue; delivery timing keeps its own clock.
              for (const [index, id] of order.entries())
                await client.query(
                  `UPDATE session_inputs SET queue_position=$4
                   WHERE id=$1 AND session_id=$2 AND tenant_id=$3 AND status='queued'`,
                  [id, input.sessionId, input.tenantId, index + 1]
                );
              receipt.outcome = 'reordered';
            }
          }
        }
        if (receipt.outcome === 'withdrawn')
          await client.query(
            `UPDATE session_inputs SET status='withdrawn',updated_at=$4 WHERE id=$1 AND session_id=$2 AND tenant_id=$3`,
            [input.inputId, input.sessionId, input.tenantId, input.now]
          );
      } else {
        if (input.action === 'continue' || input.scope === 'session') {
          receipt.stopEpoch += 1;
          receipt.dispatchPaused = input.action === 'stop';
        }
        if (input.action === 'stop') {
          await interruptScope(client, input, receipt);
          const mainline =
            receipt.runIds.length === 0
              ? await client.query<{ status: string }>(
                  `SELECT status FROM agent_runs WHERE session_id=$1 AND tenant_id=$2 AND run_role IN ('root','continuation')
              AND parent_run_id IS NULL ORDER BY created_at DESC LIMIT 1`,
                  [input.sessionId, input.tenantId]
                )
              : null;
          receipt.outcome = receipt.runIds.length
            ? 'stopping'
            : mainline?.rows[0]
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
        await client.query(
          `UPDATE sessions SET control_revision=$3,stop_epoch=$4,dispatch_paused=$5,updated_at=$6
          WHERE id=$1 AND tenant_id=$2`,
          [
            input.sessionId,
            input.tenantId,
            receipt.controlRevision,
            receipt.stopEpoch,
            receipt.dispatchPaused,
            input.now
          ]
        );
      }
      await client.query('UPDATE session_controls SET result=$2::jsonb WHERE control_token=$1', [
        input.controlToken,
        JSON.stringify(receipt)
      ]);
      await commitSessionTransaction(this.pool, client);
      return receipt;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async getControl(scope: { tenantId: string }, sessionId: string, controlToken: string) {
    const result = await this.pool.query<{
      intent: SessionControlIntent | null;
      result: SessionControlReceipt | null;
    }>(
      'SELECT intent,result FROM session_controls WHERE tenant_id=$1 AND session_id=$2 AND control_token=$3',
      [scope.tenantId, sessionId, controlToken]
    );
    const row = result.rows[0];
    return row?.intent && row.result
      ? { intent: { ...row.intent, now: new Date(row.intent.now) }, receipt: row.result }
      : null;
  }
  async unsettledControls(scope: { tenantId: string }, sessionId: string) {
    const rows = await this.pool.query<{
      intent: SessionControlIntent;
      result: SessionControlReceipt;
    }>(
      `SELECT intent,result FROM session_controls WHERE tenant_id=$1 AND session_id=$2
        AND intent IS NOT NULL AND result IS NOT NULL AND settled_at IS NULL ORDER BY created_at LIMIT 100`,
      [scope.tenantId, sessionId]
    );
    return rows.rows.map((row) => ({
      intent: { ...row.intent, now: new Date(row.intent.now) },
      receipt: row.result
    }));
  }
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async createDraft(
    tenantId: string,
    actorId: string,
    ttlMs: number,
    now: Date
  ): Promise<DraftCredential> {
    const draftId = newEntityId();
    const submissionToken = newEntityId();
    const expiresAt = new Date(now.getTime() + ttlMs);
    await this.pool.query(
      `INSERT INTO session_drafts (id, tenant_id, actor_id, submission_token, expires_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [draftId, tenantId, actorId, submissionToken, expiresAt]
    );
    return { draftId, submissionToken, expiresAt };
  }

  async draftIsLive(tenantId: string, actorId: string, token: string, now: Date): Promise<boolean> {
    const result = await this.pool.query(
      `SELECT 1 FROM session_drafts
       WHERE tenant_id = $1 AND actor_id = $2 AND submission_token = $3
         AND consumed_at IS NULL AND expires_at > $4`,
      [tenantId, actorId, token, now]
    );
    return (result.rowCount ?? 0) === 1;
  }

  async reviewTargetPolicy(tenantId: string, sessionId: string, actorId: string, inputId: string) {
    const q = discussionTargetQuery('pg', actorId, tenantId, sessionId, {
      kind: 'review',
      inputId
    });
    const row = (await this.pool.query(q.sql, q.params)).rows[0];
    return row ? Number(row.policy_revision) : null;
  }
  async readDiscussionReview(
    tenantId: string,
    sessionId: string,
    actorId: string,
    requestId: string,
    sourceId: string,
    agentId: string,
    revisionId: string
  ) {
    const q = discussionReviewQuery(
      'pg',
      tenantId,
      sessionId,
      actorId,
      requestId,
      sourceId,
      agentId,
      revisionId
    );
    const row = (await this.pool.query(q.sql, q.params)).rows[0];
    return row && typeof row.text === 'string'
      ? {
          text: row.text,
          instruction: String(row.instruction),
          authorId: String(row.actor_id),
          sourceSeq: Number(row.source_seq),
          requestSeq: Number(row.request_seq),
          policyRevision: Number(row.policy_revision)
        }
      : null;
  }

  async getSubmission(
    tenantId: string,
    actorId: string,
    token: string
  ): Promise<SubmissionStatusView | null> {
    const result = await this.pool.query<QueryResultRow>(
      `SELECT status, receipt, reason, session_id, input_id
       FROM session_submissions
       WHERE tenant_id = $1 AND actor_id = $2 AND submission_token = $3`,
      [tenantId, actorId, token]
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      status: String(row['status']) === 'accepted' ? 'accepted' : 'not_accepted',
      ...(row['session_id'] ? { sessionId: String(row['session_id']) } : {}),
      ...(row['input_id'] ? { inputId: String(row['input_id']) } : {}),
      ...(row['reason'] ? { reason: String(row['reason']) } : {})
    };
  }

  async accept(input: AcceptSubmissionInput): Promise<AcceptSubmissionResult> {
    if (isGoalContinuationActor(input.actor) && !input.sessionId)
      return { outcome: 'goal_state_changed' };
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // 1. Insert-then-lock serializes concurrent same-token submits.
      await client.query(
        `INSERT INTO session_submissions (tenant_id, actor_id, submission_token,
                                          payload_digest, status)
         VALUES ($1, $2, $3, $4, 'accepted')
         ON CONFLICT (tenant_id, actor_id, submission_token) DO NOTHING`,
        [input.tenantId, input.actor.id, input.submissionToken, input.payloadDigest]
      );
      const raced = (
        await client.query<QueryResultRow>(
          `SELECT payload_digest, receipt FROM session_submissions
           WHERE tenant_id = $1 AND actor_id = $2 AND submission_token = $3
           FOR UPDATE`,
          [input.tenantId, input.actor.id, input.submissionToken]
        )
      ).rows[0]!;
      if (
        String(raced['payload_digest']) !== input.payloadDigest &&
        !(
          raced['receipt'] && input.legacyAcceptedDigests?.includes(String(raced['payload_digest']))
        )
      ) {
        await client.query('ROLLBACK');
        return { outcome: 'submission_conflict' };
      }
      if (raced['receipt']) {
        const receipt = raced['receipt'] as SubmissionReceipt;
        await commitSessionTransaction(this.pool, client);
        return {
          outcome: 'replay',
          sessionId: receipt.sessionId,
          inputId: receipt.inputId,
          receipt
        };
      }

      // Shared admission for normal, debug and service inputs; count queued
      // bytes independently of execution slots. Replays above spend nothing.
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':input-admission',0))"
      );
      const pending = await client.query<{
        count: string;
        bytes: string;
        owner_count: string;
        owner_bytes: string;
      }>(
        `SELECT count(*)::text AS count,
        COALESCE(sum(octet_length(content::text)),0)::text AS bytes,
        count(*) FILTER (WHERE actor_type=$1 AND (CASE WHEN actor_type='service' THEN COALESCE(authority_ceiling->'onBehalfOf'->>'userId',tenant_id) ELSE actor_id END)=$2)::text AS owner_count,
        COALESCE(sum(octet_length(content::text)) FILTER (WHERE actor_type=$1 AND (CASE WHEN actor_type='service' THEN COALESCE(authority_ceiling->'onBehalfOf'->>'userId',tenant_id) ELSE actor_id END)=$2),0)::text AS owner_bytes
        FROM session_inputs WHERE tenant_id=$3 AND status IN ('queued','accepted','attached','blocked')`,
        [input.actor.type, inputQuotaOwner(input.actor, input.tenantId), input.tenantId]
      );
      const queued = pending.rows[0]!;
      const incoming = Buffer.byteLength(JSON.stringify(input.content));
      if (
        Number(queued.count) >= 1000 ||
        Number(queued.owner_count) >= 32 ||
        incoming > 1024 * 1024 ||
        Number(queued.bytes) + incoming > 64 * 1024 * 1024 ||
        Number(queued.owner_bytes) + incoming > 4 * 1024 * 1024
      ) {
        await client.query('ROLLBACK');
        return { outcome: 'queue_capacity_exceeded' };
      }

      // Reserve capacity atomically with the accepted input. Pending inputs
      // without a run count too, so a crash between accept and delivery cannot
      // oversubscribe the quota. Same-token receipts above remain replayable.
      if (
        debugAgentOf(input.actor.authorityCeiling) &&
        !input.targetRunId &&
        (input.kind === 'advance' || input.kind === 'queue')
      ) {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
          JSON.stringify(['debug-quota', input.tenantId, input.workspaceId, input.actor.id])
        ]);
        const active = await client.query<{ count: string }>(
          `
          SELECT count(*) AS count FROM session_inputs i
          JOIN sessions s ON s.id=i.session_id AND s.tenant_id=i.tenant_id
          WHERE i.tenant_id=$1 AND s.workspace_id=$2 AND i.actor_id=$3
            AND i.authority_ceiling->'executionBinding'->'agentDebug'->>'agentId' IS NOT NULL
            AND i.kind IN ('advance','queue')
            AND (EXISTS (SELECT 1 FROM agent_runs r WHERE r.tenant_id=i.tenant_id
                   AND r.session_id=i.session_id AND r.idempotency_key='session-input:' || i.id
                   AND r.status IN ('pending','running','canceling'))
              OR (i.status IN ('accepted','queued','attached','runtime_received','applied','blocked')
                AND NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r.tenant_id=i.tenant_id
                  AND r.session_id=i.session_id AND r.idempotency_key='session-input:' || i.id)))`,
          [input.tenantId, input.workspaceId, input.actor.id]
        );
        if (Number(active.rows[0]?.count ?? 0) >= (input.debugRunLimit ?? 2)) {
          await client.query('ROLLBACK');
          return { outcome: 'debug_quota_exceeded' };
        }
      }

      // 2. Consume the draft credential inside the same transaction. Service
      // actors are exempt: they present DETERMINISTIC tokens (goal wakes —
      // `goal:{goalId}:wake:{n}`), whose idempotency is the submission-row
      // token dedup above. Requiring a draft credential would force a fresh
      // random token per attempt and break crash recovery (a retry after a
      // crash between submit and wake-fact would insert a duplicate input).
      if (input.actor.type !== 'service') {
        const consumed = await client.query(
          `UPDATE session_drafts SET consumed_at = $4
           WHERE tenant_id = $1 AND actor_id = $2 AND submission_token = $3
             AND consumed_at IS NULL AND expires_at > $4
             AND COALESCE(to_jsonb(session_drafts)->'peer_binding','null'::jsonb)=$5::jsonb`,
          [
            input.tenantId,
            input.actor.id,
            input.submissionToken,
            input.now,
            JSON.stringify(
              (input.actor.authorityCeiling as { peerAccess?: unknown } | null)?.peerAccess ?? null
            )
          ]
        );
        if ((consumed.rowCount ?? 0) !== 1) {
          await client.query('ROLLBACK');
          return { outcome: 'draft_invalid' };
        }
      }

      // 3. Resolve the session under its row lock (lock order: submission →
      //    session → run → interaction). Counter convention: next_input_seq is
      //    the next 1-based seq to allocate; next_event_seq the next 0-based
      //    event seq (both post-increment after allocation).
      let sessionId: string;
      let origin: ReturnType<typeof discussionOrigin>;
      let controlRevision = 0;
      let nextInputSeq = 1;
      let nextEventSeq = 0;
      let dispatchPaused = false;
      let resumeOnInput = false;
      let revision = 0,
        policyRevision = 0;
      if (input.sessionId) {
        const locked = (
          await client.query<QueryResultRow>(
            `SELECT id, lifecycle, revision, policy_revision, control_revision, next_input_seq, next_event_seq, dispatch_paused, stop_epoch,
                    keeco_owns_execution(execution_scope) AS local_execution
             FROM sessions WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
            [input.sessionId, input.tenantId]
          )
        ).rows[0];
        if (!locked) {
          await client.query('ROLLBACK');
          return { outcome: 'session_not_found' };
        }
        if (String(locked['lifecycle']) !== 'open') {
          await client.query('ROLLBACK');
          return { outcome: 'session_not_writable' };
        }
        if (isGoalContinuationActor(input.actor)) {
          const fence = goalAdmissionFence(input.actor);
          const goal = fence
            ? goalAdmissionRecord(
                (
                  await client.query(
                    'SELECT * FROM session_goals WHERE id=$1 AND session_id=$2 AND tenant_id=$3',
                    [fence.goalId, input.sessionId, input.tenantId]
                  )
                ).rows[0]
              )
            : null;
          const member =
            goal?.authorization &&
            (
              await client.query(
                `SELECT 1 FROM session_memberships WHERE session_id=$1 AND tenant_id=$2
            AND principal_type='human' AND principal_id=$3 AND status='active' AND role IN ('owner','editor')
            AND (history_grant OR COALESCE(history_from_input_seq,$4)<=$5)`,
                [
                  input.sessionId,
                  input.tenantId,
                  goal.authorization.principalId,
                  locked['next_input_seq'],
                  goal.authorization.sourceInputSeq
                ]
              )
            ).rowCount;
          if (
            !member ||
            !goalAdmissionMatches(input, goal, {
              stopEpoch: Number(locked['stop_epoch']),
              policyRevision: Number(locked['policy_revision']),
              controlRevision: Number(locked['control_revision']),
              dispatchPaused: locked['dispatch_paused'] === true
            })
          ) {
            await client.query('ROLLBACK');
            return { outcome: 'goal_state_changed' };
          }
        }
        // Under the session lock; include restored/hidden inputs so recovery
        // cannot turn a debug session into a normal session (or vice versa).
        const first = (
          await client.query<{ authority_ceiling: unknown }>(
            'SELECT authority_ceiling FROM session_inputs WHERE session_id=$1 AND tenant_id=$2 ORDER BY input_seq ASC LIMIT 1',
            [input.sessionId, input.tenantId]
          )
        ).rows[0];
        if (debugAgentOf(first?.authority_ceiling) !== debugAgentOf(input.actor.authorityCeiling)) {
          await client.query('ROLLBACK');
          return { outcome: 'permission_denied' };
        }
        sessionId = String(locked['id']);
        dispatchPaused = locked['dispatch_paused'] === true;
        const visitingUser = isCompanionGreetingActor(input.actor)
          ? (input.actor.authorityCeiling as { onBehalfOf?: { userId?: string } }).onBehalfOf
              ?.userId
          : undefined;
        if (input.actor.type === 'human' || visitingUser) {
          const member = await client.query(
            `SELECT id FROM session_memberships WHERE session_id=$1 AND tenant_id=$2
             AND principal_type='human' AND principal_id=$3 AND status='active'
             AND role IN ('owner','editor')`,
            [sessionId, input.tenantId, visitingUser ?? input.actor.id]
          );
          if (!member.rowCount) {
            await client.query('ROLLBACK');
            return { outcome: 'permission_denied' };
          }
        }
        if (!locked['local_execution']) {
          // A human submission or an authenticated companion visit may move an idle session. Never
          // transfer live work, queued input, a goal, or an unresolved question.
          const adopted =
            (input.actor.type === 'human' || Boolean(visitingUser)) &&
            ['advance', 'queue'].includes(input.kind)
              ? await client.query(
                  `UPDATE sessions s SET execution_scope=keeco_execution_scope()
                WHERE id=$1 AND tenant_id=$2
                  AND NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r.session_id=s.id AND r.status IN ('pending','running','canceling'))
                  AND NOT EXISTS (SELECT 1 FROM session_inputs i WHERE i.session_id=s.id AND
                    (i.status IN ('queued','accepted','attached') OR (i.status IN ('runtime_received','applied') AND NOT EXISTS (
                      SELECT 1 FROM agent_runs settled WHERE settled.session_id=s.id
                        AND settled.id IN (i.claim->>'claimedByRun',i.claim->>'adoptedByRun')
                        AND settled.status IN ('succeeded','failed','canceled')))))
                  AND NOT EXISTS (SELECT 1 FROM session_goals g WHERE g.session_id=s.id AND g.status IN ('active','paused'))
                  AND NOT EXISTS (SELECT 1 FROM session_delegations d WHERE d.session_id=s.id AND d.state IN ('pending','dispatched'))
                  AND NOT session_has_blocking_question(s.id,s.tenant_id)
                RETURNING id`,
                  [sessionId, input.tenantId]
                )
              : null;
          if (!adopted?.rowCount) {
            await client.query('ROLLBACK');
            return { outcome: 'execution_service_conflict' };
          }
        }
        revision = Number(locked['revision']);
        policyRevision = Number(locked['policy_revision']);
        if (
          input.discussionPolicyRevision !== undefined &&
          policyRevision !== input.discussionPolicyRevision
        ) {
          await client.query('ROLLBACK');
          return { outcome: 'discussion_audience_changed' };
        }
        controlRevision = Number(locked['control_revision']);
        if (input.discussionReference) {
          const target = discussionTargetQuery(
            'pg',
            input.actor.id,
            input.tenantId,
            sessionId,
            input.discussionReference
          );
          origin = discussionOrigin((await client.query(target.sql, target.params)).rows[0]);
          if (!origin) {
            await client.query('ROLLBACK');
            return { outcome: 'discussion_reference_changed' };
          }
        }
        nextInputSeq = Number(locked['next_input_seq']);
        nextEventSeq = Number(locked['next_event_seq']);
      } else {
        sessionId = newEntityId();
        await client.query(
          `INSERT INTO sessions (id, tenant_id, workspace_id, owner_type, owner_id,
                                 lifecycle, title, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, 'open', $7, $6, $6)`,
          [
            sessionId,
            input.tenantId,
            input.workspaceId,
            input.actor.type,
            input.actor.id,
            input.now,
            DEFAULT_SESSION_TITLE
          ]
        );
        await client.query(
          `INSERT INTO session_memberships (id, session_id, tenant_id, principal_type,
                                            principal_id, role, history_grant, status,
                                            created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, 'owner', true, 'active', $6, $6)
           ON CONFLICT (session_id, principal_type, principal_id) DO NOTHING`,
          [newEntityId(), sessionId, input.tenantId, input.actor.type, input.actor.id, input.now]
        );
      }

      const project = await admitProject(client, {
        tenantId: input.tenantId,
        sessionId,
        userId: input.actor.type === 'human' ? input.actor.id : null,
        ...(input.projectId ? { requestedProjectId: input.projectId } : {}),
        newSession: !input.sessionId
      });
      if (!project.ok) {
        await client.query('ROLLBACK');
        return { outcome: 'permission_denied' };
      }
      // 4. Steer validation against the exact target run.
      resumeOnInput =
        dispatchPaused && input.actor.type === 'human' && ['advance', 'queue'].includes(input.kind);
      if (resumeOnInput) dispatchPaused = false;

      if (input.kind === 'steer' && dispatchPaused) {
        await client.query('ROLLBACK');
        return { outcome: 'target_settled' };
      }
      if (input.kind === 'steer') {
        if (!input.targetRunId) {
          await client.query('ROLLBACK');
          return { outcome: 'target_settled' };
        }
        const target = (
          await client.query<QueryResultRow>(
            `SELECT status, session_id FROM agent_runs
             WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
            [input.targetRunId, input.tenantId]
          )
        ).rows[0];
        if (
          !target ||
          target['session_id'] !== sessionId ||
          isTerminalRunStatus(String(target['status']))
        ) {
          await client.query('ROLLBACK');
          return { outcome: 'target_settled' };
        }
        if (
          input.expectedControlRevision !== undefined &&
          input.expectedControlRevision !== controlRevision
        ) {
          await client.query('ROLLBACK');
          return { outcome: 'control_revision_conflict' };
        }
      }

      // 5. Disposition: a live mainline run queues the input (F03); steer
      //    binds pending; context attaches directly.
      let disposition: 'scheduled' | 'queued' | 'steer_pending' | 'attached';
      const source = answerContinuationOf(input.actor, input.content);
      const answer =
        source &&
        (
          await client.query(
            `SELECT 1 FROM session_questions WHERE session_id=$1 AND tenant_id=$2 AND question_id=$3
         AND status='answered' AND follow_up_requested AND answer_effects_pending
         AND follow_up_input_id IS NULL AND answered_at + interval '5 minutes' > $5
         AND (asked_by_run IS NULL OR asked_by_run=$4) FOR UPDATE`,
            [sessionId, input.tenantId, source.questionId, source.runId, input.now]
          )
        ).rowCount;
      if (source && !answer) {
        await client.query('ROLLBACK');
        return { outcome: 'permission_denied' };
      }
      let status: SessionInputStatus;
      if (input.kind === 'steer') {
        disposition = 'steer_pending';
        status = 'accepted';
      } else if (input.kind === 'context') {
        disposition = 'attached';
        status = 'attached';
      } else if (
        input.kind === 'queue' ||
        dispatchPaused ||
        (
          await client.query<{ blocked: boolean }>(
            'SELECT session_has_blocking_question($1,$2) AS blocked',
            [sessionId, input.tenantId]
          )
        ).rows[0]?.blocked
      ) {
        // Explicit queue semantics: the caller asked for the queue, not a run
        // intent — only the scheduler's claim delivers it (contract §4.3).
        // Twin parity with the memory store's identical branch.
        disposition = 'queued';
        status = 'queued';
      } else {
        const liveRoot = (
          await client.query(
            `SELECT 1 FROM agent_runs
             WHERE session_id = $1 AND ${LIVE_ROOT_SQL} LIMIT 1`,
            [sessionId]
          )
        ).rows[0];
        const outstanding = await client.query(
          `SELECT 1 FROM session_inputs WHERE session_id=$1 AND tenant_id=$2
           AND kind IN ('advance','queue') AND (status IN ('accepted','attached') OR (status='queued' AND NOT $3::boolean) OR ($4::boolean AND status IN ('runtime_received','applied'))) LIMIT 1`,
          [sessionId, input.tenantId, Boolean(answer), isGoalContinuationActor(input.actor)]
        );
        const pendingAnswer =
          !answer &&
          (
            await client.query(
              `SELECT 1 FROM session_questions WHERE session_id=$1 AND tenant_id=$2 AND status='answered'
           AND follow_up_requested AND answer_effects_pending AND follow_up_input_id IS NULL LIMIT 1`,
              [sessionId, input.tenantId]
            )
          ).rowCount;
        if (liveRoot || outstanding.rowCount || pendingAnswer) {
          disposition = 'queued';
          status = 'queued';
        } else {
          disposition = 'scheduled';
          status = 'accepted';
        }
      }

      // Decide under the admission lock, after receipt replay and before creating input.
      if (isGoalContinuationActor(input.actor) && disposition !== 'scheduled') {
        await client.query('ROLLBACK');
        return { outcome: 'session_busy' } as const;
      }

      // A greeting is opportunistic: never enqueue it after a competing user input.
      if (
        isCompanionGreetingActor(input.actor) &&
        (disposition !== 'scheduled' ||
          nextInputSeq !==
            Number(
              (input.actor.authorityCeiling as { greetingAfterInputSeq?: number })
                .greetingAfterInputSeq
            ) +
              1)
      ) {
        await client.query('ROLLBACK');
        return { outcome: 'session_not_writable' } as const;
      }

      if (
        !planReviewMatches(
          input.reviewedPlan,
          { nextInputSeq, revision, controlRevision, policyRevision },
          project.projectId ?? null,
          disposition
        )
      ) {
        await client.query('ROLLBACK');
        return { outcome: 'plan_review_stale' };
      }

      // 6. Allocate seqs and write the input + durable event together.
      const inputId = newEntityId();
      if (resumeOnInput) {
        controlRevision += 1;
        await client.query(
          'UPDATE sessions SET dispatch_paused=false,stop_epoch=stop_epoch+1,control_revision=$3 WHERE id=$1 AND tenant_id=$2',
          [sessionId, input.tenantId, controlRevision]
        );
        await client.query(
          `INSERT INTO session_events (session_id,seq,event_id,source_kind,source_id,source_event_id,actor_type,actor_id,type,payload,occurred_at)
          VALUES ($1,$2,$3,'session',$1,$3,$4,$5,'control.acknowledged',$6::jsonb,$7)`,
          [
            sessionId,
            nextEventSeq++,
            'resume:' + inputId,
            input.actor.type,
            input.actor.id,
            JSON.stringify({
              action: 'continue',
              outcome: 'continued',
              controlRevision,
              dispatchPaused: false,
              sourceInputId: inputId
            }),
            input.now
          ]
        );
      }
      const inputSeq = nextInputSeq;
      const eventSeq = nextEventSeq;
      await client.query(
        `INSERT INTO session_inputs (id, session_id, tenant_id, input_seq, actor_type,
                                     actor_id, authority_ceiling, kind, target_run_id,
                                     expected_control_revision, content,
                                     attachment_version_ids, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11::jsonb,
                 $12::jsonb, $13, $14, $14)`,
        [
          inputId,
          sessionId,
          input.tenantId,
          inputSeq,
          input.actor.type,
          input.actor.id,
          JSON.stringify(planningCeiling(input.actor.authorityCeiling, project.projectId ?? null)),
          input.kind,
          input.targetRunId ?? null,
          input.expectedControlRevision ?? null,
          JSON.stringify(input.content ?? null),
          JSON.stringify(input.attachmentVersionIds ?? []),
          status,
          input.now
        ]
      );
      if (source)
        await client.query(
          `UPDATE session_questions SET follow_up_input_id=$4
         WHERE session_id=$1 AND tenant_id=$2 AND question_id=$3`,
          [sessionId, input.tenantId, source.questionId, inputId]
        );
      await client.query(
        `INSERT INTO session_events (session_id, seq, event_id, source_kind, source_id,
                                     source_event_id, actor_type, actor_id, type,
                                     item_id, payload, occurred_at)
         VALUES ($1, $2, $3, 'session', $1, $3, $4, $5, 'input.accepted', $6, $7::jsonb, $8)`,
        [
          sessionId,
          eventSeq,
          `input:${inputId}:accepted`,
          input.actor.type,
          input.actor.id,
          `input:${inputId}`,
          JSON.stringify({
            ...inputPluginHistory(input.actor.authorityCeiling),
            inputId,
            inputSeq,
            kind: input.kind,
            disposition,
            ...discussionAuthorOf(input, origin),
            targetRunId: input.targetRunId ?? null,
            ...(source
              ? {
                  origin: 'question-answer',
                  questionId: source.questionId,
                  continuationRunId: source.runId,
                  responseMode: source.responseMode
                }
              : {}),
            // US10: bounded display excerpt so the semantic timeline (and any
            // ACL-filtered tail consumer) can render the human's own words
            // without re-reading session_inputs.content. The row stays the
            // authority; the excerpt is never used for execution.
            ...(isCompanionGreetingActor(input.actor)
              ? { origin: 'companion-greeting' }
              : inputExcerptOf(input.content))
          }),
          input.now
        ]
      );
      await client.query(
        `UPDATE sessions SET next_input_seq = $3, next_event_seq = $4, updated_at = $5
         WHERE id = $1 AND tenant_id = $2`,
        [sessionId, input.tenantId, inputSeq + 1, eventSeq + 1, input.now]
      );
      const receipt = {
        sessionId,
        inputId,
        inputSeq,
        disposition,
        eventSeq,
        controlRevision
      };
      await client.query(
        `UPDATE session_submissions SET session_id = $4, input_id = $5, receipt = $6::jsonb
         WHERE tenant_id = $1 AND actor_id = $2 AND submission_token = $3`,
        [
          input.tenantId,
          input.actor.id,
          input.submissionToken,
          sessionId,
          inputId,
          JSON.stringify(receipt)
        ]
      );
      await commitSessionTransaction(this.pool, client);
      return { outcome: 'accepted', ...receipt, createdAt: input.now };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async getInput(
    scope: { tenantId: string },
    sessionId: string,
    inputId: string
  ): Promise<SessionInputRecord | null> {
    const result = await this.pool.query<InputRow>(
      `SELECT * FROM session_inputs
       WHERE id = $1 AND session_id = $2 AND tenant_id = $3`,
      [inputId, sessionId, scope.tenantId]
    );
    return result.rows[0] ? mapInput(result.rows[0]) : null;
  }

  async listInputs(
    scope: { tenantId: string },
    sessionId: string,
    options?: ListInputsOptions
  ): Promise<SessionInputRecord[]> {
    const limit = Math.min(Math.max(options?.limit ?? 100, 1), 1000);
    const ceiling: InputCeilingMode =
      options?.withAuthorityCeiling === false
        ? 'none'
        : options?.withContinuationRunId
          ? 'continuation'
          : options?.withDetailCeiling
            ? 'detail'
            : 'full';
    const result = await this.pool.query<InputRow>(
      `SELECT ${INPUT_COLUMNS},${inputCeilingColumns(ceiling)} FROM session_inputs
       WHERE session_id = $1 AND tenant_id = $2 AND input_seq > $3
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE((
         SELECT e.payload->'recovery'->'ranges' FROM session_events e WHERE e.session_id=session_inputs.session_id
           AND e.type='session.conversation_restored' ORDER BY e.seq DESC LIMIT 1), '[]'::jsonb)) r
         WHERE to_jsonb(session_inputs.input_seq) >= r->'fromInputSeq' AND to_jsonb(session_inputs.input_seq) <= r->'throughInputSeq')
       AND (NOT $5::boolean OR status IN ('queued','accepted','attached','runtime_received','applied'))
       AND ($6::bigint IS NULL OR NOT EXISTS (SELECT 1 FROM session_items i WHERE i.session_id=$1 AND i.tenant_id=$2
         AND i.id='input:' || session_inputs.id AND i.through_seq <= $6))
       ${options?.historyFromInputSeq ? discussionHistoryFence('$7') : ''}
       ORDER BY input_seq ASC LIMIT $4`,
      [
        sessionId,
        scope.tenantId,
        Math.max(options?.afterSeq ?? 0, (options?.historyFromInputSeq ?? 0) - 1),
        limit,
        options?.pendingOnly ?? false,
        options?.afterEventSeq ?? null,
        ...(options?.historyFromInputSeq ? [options.historyFromInputSeq] : [])
      ]
    );
    return result.rows.map((row) => mapInput(row, ceiling));
  }

  async withdrawQueuedInput(
    scope: { tenantId: string },
    sessionId: string,
    inputId: string,
    now: Date
  ): Promise<'withdrawn' | 'not_queued' | 'not_found'> {
    const result = await this.pool.query<QueryResultRow>(
      `UPDATE session_inputs SET status = 'withdrawn', updated_at = $4
       WHERE id = $1 AND session_id = $2 AND tenant_id = $3 AND status = 'queued'
       RETURNING id`,
      [inputId, sessionId, scope.tenantId, now]
    );
    if ((result.rowCount ?? 0) === 1) return 'withdrawn';
    const exists = await this.pool.query(
      `SELECT 1 FROM session_inputs WHERE id = $1 AND session_id = $2 AND tenant_id = $3`,
      [inputId, sessionId, scope.tenantId]
    );
    return (exists.rowCount ?? 0) === 1 ? 'not_queued' : 'not_found';
  }

  async releaseQueuedInput(
    scope: { tenantId: string },
    sessionId: string,
    inputId: string,
    now: Date
  ): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // The session row serializes this with claims, as in claimNextQueued.
      await client.query('SELECT id FROM sessions WHERE id=$1 AND tenant_id=$2 FOR UPDATE', [
        sessionId,
        scope.tenantId
      ]);
      const row = (
        await client.query<{ queue_position: number | null; claim: unknown }>(
          `SELECT queue_position, claim FROM session_inputs
           WHERE id=$1 AND session_id=$2 AND tenant_id=$3 AND status='queued' FOR UPDATE`,
          [inputId, sessionId, scope.tenantId]
        )
      ).rows[0];
      let released = false;
      if (row && row.claim === null) {
        // Ahead of everything queued, including an earlier release.
        if ((row.queue_position ?? 0) < 0) released = true;
        else {
          const lowest = await client.query<{ lowest: number }>(
            `SELECT MIN(COALESCE(queue_position,0))::int AS lowest FROM session_inputs
             WHERE session_id=$1 AND tenant_id=$2 AND status='queued'`,
            [sessionId, scope.tenantId]
          );
          const changed = await client.query(
            `UPDATE session_inputs SET queue_position=$4,updated_at=$5
             WHERE id=$1 AND session_id=$2 AND tenant_id=$3 AND status='queued'`,
            [
              inputId,
              sessionId,
              scope.tenantId,
              Math.min(Number(lowest.rows[0]?.lowest ?? 0), 0) - 1,
              now
            ]
          );
          released = (changed.rowCount ?? 0) === 1;
        }
      }
      await commitSessionTransaction(this.pool, client);
      return released;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async markInputEvidence(
    scope: { tenantId: string },
    sessionId: string,
    inputId: string,
    step: InputEvidenceStep,
    detail: { claim?: unknown; blockedReason?: string },
    now: Date
  ): Promise<boolean> {
    const allowed: Record<InputEvidenceStep, readonly SessionInputStatus[]> = {
      runtime_received: ['attached', 'accepted'],
      applied: ['runtime_received'],
      processed: ['applied'],
      failed: ['runtime_received', 'applied'],
      canceled: ['runtime_received', 'applied'],
      queued: ['accepted', 'runtime_received'],
      rejected: ['accepted', 'queued', 'attached', 'runtime_received'],
      blocked: ['attached', 'runtime_received', 'applied']
    };
    const result = await this.pool.query<QueryResultRow>(
      `UPDATE session_inputs
       SET status = $4, claim = CASE WHEN $4='queued' THEN NULL ELSE COALESCE($5::jsonb, claim) END,
           kind = CASE WHEN $4='queued' THEN 'queue' ELSE kind END,
           target_run_id = CASE WHEN $4='queued' THEN NULL ELSE target_run_id END,
           blocked_reason = COALESCE($6, blocked_reason), updated_at = $7
       WHERE id = $1 AND session_id = $2 AND tenant_id = $3 AND status = ANY($8)
       RETURNING id`,
      [
        inputId,
        sessionId,
        scope.tenantId,
        step,
        detail.claim === undefined ? null : JSON.stringify(detail.claim),
        detail.blockedReason ?? null,
        now,
        allowed[step]
      ]
    );
    return (result.rowCount ?? 0) === 1;
  }

  async claimNextQueued(
    scope: { tenantId: string },
    sessionId: string,
    claimedByRun: string,
    requestRef: string,
    now: Date
  ): Promise<ClaimQueuedInput | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Lock the session row first, then claim the head of the queue.
      const session = await client.query(
        `SELECT id, lifecycle, dispatch_paused FROM sessions WHERE id = $1 AND tenant_id = $2 AND keeco_owns_execution(execution_scope) FOR UPDATE`,
        [sessionId, scope.tenantId]
      );
      if (!session.rows[0] || session.rows[0]['lifecycle'] !== 'open') {
        await commitSessionTransaction(this.pool, client);
        return null;
      }
      if (session.rows[0]['dispatch_paused']) {
        // A held queue releases a message the user sent now, and only that one.
        const promoted = await client.query(
          `SELECT 1 FROM session_inputs WHERE session_id=$1 AND tenant_id=$2
            AND status='queued' AND queue_position < 0 LIMIT 1`,
          [sessionId, scope.tenantId]
        );
        if (!promoted.rowCount) {
          await commitSessionTransaction(this.pool, client);
          return null;
        }
      }
      if (
        (
          await client.query<{ blocked: boolean }>(
            'SELECT session_has_blocking_question($1,$2) AS blocked',
            [sessionId, scope.tenantId]
          )
        ).rows[0]?.blocked
      ) {
        await commitSessionTransaction(this.pool, client);
        return null;
      }
      const candidate = (
        await client.query<InputRow>(
          `SELECT i.* FROM session_inputs i
           WHERE i.session_id = $1 AND i.tenant_id = $2 AND i.status = 'queued'
             AND NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r.session_id=$1 AND r.tenant_id=$2
               AND r.parent_run_id IS NULL AND r.run_role IN ('root','continuation')
               AND r.status IN ('pending','running','canceling'))
             AND NOT EXISTS (SELECT 1 FROM session_inputs pending WHERE pending.session_id=$1
               AND pending.tenant_id=$2 AND pending.kind IN ('advance','queue')
               AND pending.status IN ('accepted','attached'))
             AND (i.queue_position < 0 OR (${ANSWER_INPUT_SQL}) OR NOT EXISTS (SELECT 1 FROM session_questions q
               WHERE q.session_id=$1 AND q.tenant_id=$2 AND q.status='answered' AND q.follow_up_requested
                 AND q.answer_effects_pending AND q.follow_up_input_id IS NULL))
           ORDER BY (${ANSWER_INPUT_SQL}) DESC, (i.queue_position < 0) DESC NULLS LAST,
             i.queue_position ASC NULLS LAST, i.input_seq ASC LIMIT 1 FOR UPDATE OF i SKIP LOCKED`,
          [sessionId, scope.tenantId]
        )
      ).rows[0];
      if (
        !candidate ||
        !deliveryRetryReady(mapInput(candidate).blockedReason, mapInput(candidate).updatedAt, now)
      ) {
        await commitSessionTransaction(this.pool, client);
        return null;
      }
      const claimed = await client.query<InputRow>(
        `UPDATE session_inputs SET status='attached',claim=$3::jsonb,updated_at=$4
         WHERE id=$5 AND session_id=$1 AND tenant_id=$2 AND status='queued' RETURNING *`,
        [
          sessionId,
          scope.tenantId,
          JSON.stringify({ claimedByRun, requestRef, claimedAt: now.toISOString() }),
          now,
          candidate.id
        ]
      );
      if ((claimed.rowCount ?? 0) !== 1) {
        await commitSessionTransaction(this.pool, client);
        return null;
      }
      await commitSessionTransaction(this.pool, client);
      const input = mapInput(claimed.rows[0]!);
      return { input, claim: { claimedByRun, requestRef, claimedAt: now.toISOString() } };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async liveRootRun(
    scope: { tenantId: string },
    sessionId: string
  ): Promise<{ runId: string; status: string } | null> {
    const result = await this.pool.query<QueryResultRow>(
      `SELECT id, status FROM agent_runs
       WHERE session_id = $1 AND tenant_id = $2 AND ${LIVE_ROOT_SQL}
       ORDER BY created_at DESC LIMIT 1`,
      [sessionId, scope.tenantId]
    );
    const row = result.rows[0];
    return row ? { runId: String(row['id']), status: String(row['status']) } : null;
  }

  async mainlineRunOf(
    scope: { tenantId: string },
    sessionId: string
  ): Promise<{ runId: string; status: string } | null> {
    const result = await this.pool.query<QueryResultRow>(
      `SELECT id, status FROM agent_runs
       WHERE session_id = $1 AND tenant_id = $2
         AND run_role IN ('root', 'continuation') AND parent_run_id IS NULL
       ORDER BY created_at DESC LIMIT 1`,
      [sessionId, scope.tenantId]
    );
    const row = result.rows[0];
    return row ? { runId: String(row['id']), status: String(row['status']) } : null;
  }

  async liveRuns(
    scope: { tenantId: string },
    sessionId: string,
    beforeStopEpoch?: number
  ): Promise<string[]> {
    const result = await this.pool.query<{ id: string }>(
      `SELECT id FROM agent_runs WHERE session_id=$1 AND tenant_id=$2
       AND status IN ('pending','running','canceling')
         AND ($3::bigint IS NULL OR session_stop_epoch IS NULL OR session_stop_epoch < $3)`,
      [sessionId, scope.tenantId, beforeStopEpoch ?? null]
    );
    return result.rows.map((r) => r.id);
  }

  async requeueIfUnclaimed(
    scope: { tenantId: string },
    sessionId: string,
    inputId: string,
    now: Date,
    failureReason?: string
  ): Promise<boolean> {
    const previous = await this.getInput(scope, sessionId, inputId);
    const failure = failureReason
      ? deliveryFailureEvidence(previous?.blockedReason ?? null, failureReason)
      : undefined;
    const result = await this.pool.query(
      `UPDATE session_inputs SET status = $5, blocked_reason = COALESCE($6,blocked_reason), claim = NULL, updated_at = $4
       WHERE id = $1 AND session_id = $2 AND tenant_id = $3
         AND blocked_reason IS NOT DISTINCT FROM $7
         AND kind IN ('advance','queue') AND status IN ('accepted','attached')
         AND NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r.tenant_id=$3
           AND r.session_id=$2 AND r.idempotency_key='session-input:' || $1)
       RETURNING id`,
      [
        inputId,
        sessionId,
        scope.tenantId,
        now,
        failure?.status ?? 'queued',
        failure?.blockedReason ?? null,
        previous?.blockedReason ?? null
      ]
    );
    return (result.rowCount ?? 0) === 1;
  }

  async scanSessionsNeedingAdvance(
    limit: number,
    afterSessionId?: string
  ): Promise<readonly { sessionId: string; tenantId: string }[]> {
    const result = await this.pool.query<{ session_id: string; tenant_id: string }>(
      `SELECT DISTINCT s.id AS session_id, s.tenant_id
       FROM sessions s
       LEFT JOIN session_inputs i ON i.session_id = s.id AND i.tenant_id = s.tenant_id
       WHERE keeco_owns_execution(s.execution_scope) AND s.id > $2 AND (
           (s.lifecycle='open' AND s.main_run_id IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM session_events e WHERE e.session_id=s.id
               AND e.event_id='run:'||s.main_run_id||':settled' AND e.type='run.settled')) OR
           EXISTS (SELECT 1 FROM session_controls c WHERE c.session_id=s.id AND c.tenant_id=s.tenant_id
             AND c.intent IS NOT NULL AND c.result IS NOT NULL AND c.settled_at IS NULL)
           OR EXISTS (SELECT 1 FROM session_delegations d WHERE d.session_id=s.id AND d.tenant_id=s.tenant_id
             AND NOT EXISTS (SELECT 1 FROM session_events e WHERE e.session_id=s.id AND e.type='delegation.updated'
               AND e.payload->>'delegationId'=d.id AND e.occurred_at>=d.updated_at))
           OR
           EXISTS (SELECT 1 FROM agent_runs r WHERE r.session_id=s.id AND r.tenant_id=s.tenant_id
             AND r.status IN ('pending','running','canceling'))
           OR (s.lifecycle = 'open' AND (
           (s.dispatch_paused AND EXISTS (SELECT 1 FROM agent_runs r WHERE r.session_id=s.id AND r.tenant_id=s.tenant_id AND r.status IN ('pending','running','canceling')))
           OR (i.status = 'queued' AND (NOT s.dispatch_paused OR i.queue_position < 0)
             AND NOT session_has_blocking_question(s.id,s.tenant_id))
           OR (i.status = 'attached' AND i.kind IN ('advance','queue')
             AND (NOT s.dispatch_paused OR i.queue_position < 0)
             AND NOT session_has_blocking_question(s.id,s.tenant_id))
           OR (i.status = 'accepted' AND i.claim IS NULL)
           OR i.status IN ('runtime_received', 'applied')))
         )
       ORDER BY s.id
       LIMIT $1`,
      [limit, afterSessionId ?? '']
    );
    return result.rows.map((row) => ({ sessionId: row.session_id, tenantId: row.tenant_id }));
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
    const inserted = await this.pool.query(
      `INSERT INTO session_controls (control_token, session_id, tenant_id, actor_type,
                                    actor_id, action, expected_control_revision)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (control_token) DO NOTHING`,
      [
        input.controlToken,
        input.sessionId,
        input.tenantId,
        input.actorType,
        input.actorId,
        input.action,
        input.expectedControlRevision
      ]
    );
    if ((inserted.rowCount ?? 0) === 1) return { outcome: 'recorded' };
    const existing = await this.pool.query<QueryResultRow>(
      `SELECT result FROM session_controls WHERE control_token = $1 AND tenant_id=$2
       AND session_id=$3 AND actor_type=$4 AND actor_id=$5 AND action=$6`,
      [
        input.controlToken,
        input.tenantId,
        input.sessionId,
        input.actorType,
        input.actorId,
        input.action
      ]
    );
    if (!existing.rows[0])
      return { outcome: 'duplicate', result: { outcome: 'rejected', runId: null } };
    const result = (existing.rows[0]?.['result'] ?? null) as {
      outcome: string;
      runId: string | null;
    } | null;
    return { outcome: 'duplicate', result: result ?? { outcome: 'unknown', runId: null } };
  }

  async settleControl(
    tenantId: string,
    controlToken: string,
    outcome: 'acknowledged' | 'target_settled' | 'control_revision_conflict' | 'rejected',
    result: { outcome: string; runId: string | null },
    now: Date
  ): Promise<void> {
    await this.pool.query(
      `UPDATE session_controls
       SET outcome = $3, result = $4::jsonb, settled_at = $5
       WHERE control_token = $1 AND tenant_id = $2`,
      [controlToken, tenantId, outcome, JSON.stringify(result), now]
    );
  }
}

const TERMINAL_RUN_STATUSES = new Set(['succeeded', 'failed', 'canceled']);

function isTerminalRunStatus(status: string): boolean {
  return TERMINAL_RUN_STATUSES.has(status);
}
