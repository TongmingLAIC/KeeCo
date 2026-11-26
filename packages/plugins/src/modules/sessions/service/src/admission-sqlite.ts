import { discussionReviewQuery } from '@keeco/storage/session-discussion';
import { discussionAuthorOf } from './admission.js';
import { discussionHistoryFence, discussionOrigin, discussionTargetQuery } from './discussion.js';
import { deliveryRetryReady } from './admission.js';
import { inputPluginHistory } from './plugin-history.js';
import { SqliteSessionPeerAccess } from './peer-access-sqlite.js';
import { goalAdmissionFence, goalAdmissionMatches, goalAdmissionRecord } from './goal-admission.js';
import { isGoalContinuationActor, planningCeiling, planReviewMatches } from './admission.js';
/**
 * Desktop-lite (single SQLite owner) admission store — the same
 * SessionAdmissionStore contract as PgSessionAdmission.
 *
 * Cross-domain rules (goal item 5): run facts are NEVER written here; they
 * come from the injected A04 port. `agent_runs` liveness, stop-tree membership
 * and the one-live-root decision stay owned by the run ledger. Question gating
 * touches A04's `session_questions` table only through table-existence probes
 * and idempotent statements in the same owner database; when the table is
 * absent (delegation not enabled) the gates degrade to "no questions", never
 * to an in-memory lie. Project admission is an optional port: without it, a
 * requested project is refused instead of being silently dropped.
 *
 * SQLite has no interactive transactions, so each mutating method serializes
 * on `session:<tenant>:<id>` (the same key the session store uses) and commits
 * its statements as one batch. `coordinate` is not reentrant — no method calls
 * back into itself under the lock.
 */

import { newEntityId } from '@keeco/ids';
import {
  answerContinuationOf,
  inputQuotaOwner,
  deliveryFailureEvidence,
  debugAgentOf,
  inputExcerptOf,
  sameControlIntent,
  type AcceptSubmissionInput,
  type AcceptSubmissionResult,
  type ClaimQueuedInput,
  type DraftCredential,
  type InputEvidenceStep,
  type ListInputsOptions,
  type SessionAdmissionStore,
  type SessionControlIntent,
  type SessionControlReceipt,
  type SessionInputRecord,
  type SubmissionReceipt,
  type SubmissionStatusView
} from './admission.js';
import { isCompanionGreetingActor } from './companion-greeting.js';
import {
  roleAllows,
  type PrincipalType,
  type SessionInputKind,
  type SessionInputStatus
} from './domain.js';
import { DEFAULT_SESSION_TITLE } from './title.js';
import type { RecoverConversationCommand, RecoveryReceipt } from './recovery/model.js';
import { recoverConversationSqlite } from './recovery/sqlite.js';
import type { SessionSqlStatement, SessionSqlValue, SessionSqliteDatabase } from './sqlite.js';

// ---- Ports owned by A04 ---------------------------------------------------------

export interface SessionAdmissionRunPort {
  scanLiveSessionIds?(afterSessionId: string, limit: number): Promise<readonly string[]>;
  /** `keeco_owns_execution(execution_scope)` semantics for this node. */
  ownsExecution(tenantId: string, sessionId: string): Promise<boolean>;
  /**
   * Human move of an idle local session onto this node. Returns false when
   * live work, queued input, a goal, a delegation or a blocking question
   * prevents adoption. Optional: absent = never adopt.
   */
  tryAdoptExecution?(tenantId: string, sessionId: string): Promise<boolean>;
  /** Mainline run (root|continuation, parent NULL) in a live status. */
  liveRootExists(tenantId: string, sessionId: string): Promise<boolean>;
  targetRun(tenantId: string, runId: string): Promise<{ sessionId: string; status: string } | null>;
  /** Non-terminal runs: whole session tree, or mainline roots only for 'run'. */
  liveRunIds(tenantId: string, sessionId: string, scope: 'session' | 'run'): Promise<string[]>;
  latestMainlineStatus(tenantId: string, sessionId: string): Promise<string | null>;
  liveRootRun(
    tenantId: string,
    sessionId: string
  ): Promise<{ runId: string; status: string } | null>;
  mainlineRun(
    tenantId: string,
    sessionId: string
  ): Promise<{ runId: string; status: string } | null>;
  liveRuns(tenantId: string, sessionId: string, beforeStopEpoch?: number): Promise<string[]>;
  /** Run created from this input (`idempotency_key = 'session-input:' || id`). */
  inputRun(
    tenantId: string,
    sessionId: string,
    inputId: string
  ): Promise<{ runId: string; status: string } | null>;
  sessionHasLiveRuns(tenantId: string, sessionId: string): Promise<boolean>;
  /** A04 delegation port: pending/dispatched delegations block the scheduler scan. */
  hasOpenDelegations?(tenantId: string, sessionId: string): Promise<boolean>;
  /** A04 delegation: clear answer effects that a stop must drop. */
  clearAnswerEffects?(
    tenantId: string,
    sessionId: string,
    runIds: readonly string[]
  ): Promise<void>;
}

export interface SessionAdmissionProjectPort {
  /** Same decision as admitProject: join/create a project or refuse. */
  admit(input: {
    tenantId: string;
    sessionId: string;
    userId: string | null;
    requestedProjectId?: string;
    newSession: boolean;
  }): Promise<
    { ok: true; projectId?: string | null; statements?: SessionSqlStatement[] } | { ok: false }
  >;
}

// ---- Row helpers ----------------------------------------------------------------

type Row = Record<string, SessionSqlValue>;
const num = (value: SessionSqlValue | undefined): number =>
  value === null || value === undefined ? 0 : Number(value);
const text = (value: SessionSqlValue | undefined): string => String(value ?? '');
const time = (value: SessionSqlValue | undefined): Date => new Date(Number(value ?? 0));
const json = (value: SessionSqlValue | undefined): unknown => {
  if (value === null || value === undefined || value === '') return null;
  return JSON.parse(String(value)) as unknown;
};

const PENDING_STATUSES = ['queued', 'accepted', 'attached', 'blocked'] as const;
/** Controls that decide about one queued message. */
const QUEUED_INPUT_ACTIONS: readonly SessionControlIntent['action'][] = [
  'cancel_queued',
  'edit_queued',
  'steer_queued',
  'send_queued',
  'reorder_queued'
];

const INPUT_COLUMNS = `id,session_id,tenant_id,input_seq,actor_type,actor_id,kind,
  target_run_id,expected_control_revision,content,attachment_version_ids,status,
  claim,blocked_reason,created_at,updated_at`;

type InputCeilingMode = 'full' | 'continuation' | 'detail' | 'none';

const continuationCeiling = (value: SessionSqlValue | undefined): unknown =>
  value === null || value === undefined || value === ''
    ? null
    : { continuationRunId: String(value) };

function detailCeiling(row: Row): unknown {
  const present = (value: SessionSqlValue | undefined): value is SessionSqlValue =>
    value !== null && value !== undefined;
  const taskMode = row['authority_task_mode'];
  const continuationRunId = row['authority_continuation_run_id'];
  const questionResponseMode = row['authority_question_response_mode'];
  const trigger = row['authority_trigger'];
  if (
    !present(taskMode) &&
    !present(continuationRunId) &&
    !present(questionResponseMode) &&
    !present(trigger)
  )
    return null;
  const ceiling: Record<string, unknown> = {};
  if (present(taskMode)) ceiling['executionOptions'] = { taskMode: String(taskMode) };
  if (present(continuationRunId)) ceiling['continuationRunId'] = String(continuationRunId);
  if (present(questionResponseMode)) ceiling['questionResponseMode'] = String(questionResponseMode);
  if (present(trigger)) ceiling['trigger'] = String(trigger);
  return ceiling;
}

function inputCeilingColumns(mode: InputCeilingMode): string {
  if (mode === 'full') return 'authority_ceiling';
  if (mode === 'continuation')
    return `json_extract(authority_ceiling,'$.continuationRunId') AS authority_continuation_run_id`;
  if (mode === 'detail')
    return `json_extract(authority_ceiling,'$.executionOptions.taskMode') AS authority_task_mode,
    json_extract(authority_ceiling,'$.continuationRunId') AS authority_continuation_run_id,
    json_extract(authority_ceiling,'$.questionResponseMode') AS authority_question_response_mode,
    json_extract(authority_ceiling,'$.trigger') AS authority_trigger`;
  return 'NULL AS authority_ceiling';
}

function mapInput(row: Row, ceiling: InputCeilingMode = 'full'): SessionInputRecord {
  return {
    id: text(row['id']),
    sessionId: text(row['session_id']),
    tenantId: text(row['tenant_id']),
    inputSeq: num(row['input_seq']),
    actorType: text(row['actor_type']) as PrincipalType,
    actorId: text(row['actor_id']),
    authorityCeiling:
      ceiling === 'full'
        ? json(row['authority_ceiling'])
        : ceiling === 'continuation'
          ? continuationCeiling(row['authority_continuation_run_id'])
          : ceiling === 'detail'
            ? detailCeiling(row)
            : null,
    kind: text(row['kind']) as SessionInputKind,
    targetRunId: (row['target_run_id'] as string | null) ?? null,
    expectedControlRevision:
      row['expected_control_revision'] === null ? null : num(row['expected_control_revision']),
    content: json(row['content']),
    attachmentVersionIds: (json(row['attachment_version_ids']) as string[] | null) ?? [],
    status: text(row['status']) as SessionInputStatus,
    queuePosition: row['queue_position'] == null ? null : num(row['queue_position']),
    claim: json(row['claim']),
    blockedReason: (row['blocked_reason'] as string | null) ?? null,
    createdAt: time(row['created_at']),
    updatedAt: time(row['updated_at'])
  };
}

const TERMINAL_RUN_STATUSES = new Set(['succeeded', 'failed', 'canceled']);
const isTerminalRunStatus = (status: string): boolean => TERMINAL_RUN_STATUSES.has(status);

const REJECTED: SessionControlReceipt = {
  outcome: 'rejected',
  runId: null,
  runIds: [],
  controlRevision: 0,
  stopEpoch: 0,
  dispatchPaused: false
};

export class SqliteSessionAdmission implements SessionAdmissionStore {
  /** Probe cache: once the delegation table exists it is never dropped live. */
  private questionsKnown = false;

  constructor(
    private readonly database: SessionSqliteDatabase,
    private readonly runs: SessionAdmissionRunPort,
    private readonly project?: SessionAdmissionProjectPort
  ) {}

  private async hasQuestionsTable(): Promise<boolean> {
    if (this.questionsKnown) return true;
    const probe = await this.database.query(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='session_questions'"
    );
    this.questionsKnown = probe.rows.length > 0;
    return this.questionsKnown;
  }

  private lockKey(tenantId: string, sessionId: string): string {
    return `session:${tenantId}:${sessionId}`;
  }

  // ---- Recovery (A03-owned adapter; shares this store's transaction key) ----------

  recoverConversation(command: RecoverConversationCommand): Promise<RecoveryReceipt> {
    return recoverConversationSqlite(this.database, command);
  }

  // ---- Control ----------------------------------------------------------------------

  async applyControl(input: SessionControlIntent): Promise<SessionControlReceipt> {
    return this.database.coordinate(this.lockKey(input.tenantId, input.sessionId), async () => {
      // Insert-then-compare: one token records one decision; a divergent intent
      // for the same token is rejected, never applied.
      const existing = (
        await this.database.query('SELECT * FROM session_controls WHERE control_token=?', [
          input.controlToken
        ])
      ).rows[0];
      if (existing) {
        const intent = existing['intent']
          ? (json(existing['intent']) as SessionControlIntent)
          : null;
        if (
          !intent ||
          !sameControlIntent({ ...intent, now: new Date(intent.now as unknown as string) }, input)
        )
          return REJECTED;
        if (existing['result']) return json(existing['result']) as SessionControlReceipt;
      } else {
        const session = (
          await this.database.query('SELECT 1 FROM sessions WHERE id=? AND tenant_id=?', [
            input.sessionId,
            input.tenantId
          ])
        ).rows[0];
        if (!session) return REJECTED;
        await this.database.transaction([
          {
            sql: `INSERT INTO session_controls
              (control_token,session_id,tenant_id,actor_type,actor_id,action,
               expected_control_revision,intent,created_at)
              VALUES (?,?,?,?,?,?,?,?,?)
              ON CONFLICT(control_token) DO NOTHING`,
            params: [
              input.controlToken,
              input.sessionId,
              input.tenantId,
              input.actorType,
              input.actorId,
              input.action,
              input.expectedControlRevision,
              JSON.stringify(input),
              input.now.getTime()
            ]
          }
        ]);
      }
      return this.applyControlLocked(input);
    });
  }

  /** Runs with the session key held; performs the decision and its effects. */
  private async applyControlLocked(input: SessionControlIntent): Promise<SessionControlReceipt> {
    const writes: import('./sqlite.js').SessionSqlStatement[] = [];
    const transact = async (statements: import('./sqlite.js').SessionSqlStatement[]) => {
      writes.push(...statements);
    };
    const sessionRow = (
      await this.database.query(
        `SELECT control_revision,stop_epoch,dispatch_paused,lifecycle
         FROM sessions WHERE id=? AND tenant_id=?`,
        [input.sessionId, input.tenantId]
      )
    ).rows[0];
    if (!sessionRow) return REJECTED;
    const receipt: SessionControlReceipt = {
      ...REJECTED,
      committed: true,
      controlRevision: num(sessionRow['control_revision']),
      stopEpoch: num(sessionRow['stop_epoch']),
      dispatchPaused: num(sessionRow['dispatch_paused']) === 1
    };
    const member = (
      await this.database.query(
        `SELECT role,history_grant,history_from_input_seq FROM session_memberships
         WHERE session_id=? AND tenant_id=? AND principal_type=? AND principal_id=? AND status='active'`,
        [input.sessionId, input.tenantId, input.actorType, input.actorId]
      )
    ).rows[0];
    const permission =
      input.action === 'stop'
        ? 'control.stop'
        : input.action === 'continue'
          ? 'control.continue'
          : 'input.withdraw';
    if (
      text(sessionRow['lifecycle']) !== 'open' ||
      !member ||
      !roleAllows(text(member['role']) as import('./domain.js').SessionMemberRole, permission)
    ) {
      receipt.outcome = 'permission_denied';
    } else if (receipt.controlRevision !== input.expectedControlRevision) {
      receipt.outcome = 'control_revision_conflict';
    } else if (QUEUED_INPUT_ACTIONS.includes(input.action)) {
      const row = input.inputId
        ? (
            await this.database.query(
              'SELECT status,input_seq,actor_type,actor_id,claim,queue_position FROM session_inputs WHERE id=? AND session_id=? AND tenant_id=?',
              [input.inputId, input.sessionId, input.tenantId]
            )
          ).rows[0]
        : undefined;
      const readable =
        num(member['history_grant']) === 1 ||
        num(row?.['input_seq']) >=
          Number(
            member['history_from_input_seq'] === null
              ? Number.MAX_SAFE_INTEGER
              : member['history_from_input_seq']
          );
      receipt.outcome =
        !row || !readable
          ? 'not_found'
          : !(
                text(row['status']) === 'queued' ||
                (input.action === 'cancel_queued' &&
                  ['accepted', 'attached'].includes(text(row['status'])) &&
                  !(await this.runs.inputRun(input.tenantId, input.sessionId, input.inputId!)))
              )
            ? 'not_queued'
            : 'withdrawn';
      if (receipt.outcome === 'withdrawn' && input.action === 'edit_queued') {
        if (
          text(row!['actor_type']) !== input.actorType ||
          text(row!['actor_id']) !== input.actorId
        )
          receipt.outcome = 'permission_denied';
        else if (!input.text?.trim()) receipt.outcome = 'invalid_request';
        else {
          await transact([
            {
              sql: `UPDATE session_inputs
                SET content = CASE WHEN json_type(content)='object' THEN json_set(content,'$.text',?)
                     ELSE json_quote(?) END, updated_at=?
                WHERE id=? AND session_id=? AND tenant_id=?`,
              params: [
                input.text,
                input.text,
                input.now.getTime(),
                input.inputId,
                input.sessionId,
                input.tenantId
              ]
            }
          ]);
          receipt.outcome = 'edited';
        }
      }
      if (receipt.outcome === 'withdrawn' && input.action === 'steer_queued') {
        const live = await this.runs.liveRootRun(input.tenantId, input.sessionId);
        if (
          text(row!['actor_type']) !== input.actorType ||
          text(row!['actor_id']) !== input.actorId
        )
          receipt.outcome = 'permission_denied';
        else if (
          row!['claim'] != null ||
          (await this.runs.inputRun(input.tenantId, input.sessionId, input.inputId!))
        )
          receipt.outcome = 'not_queued';
        else if (
          receipt.dispatchPaused ||
          !live ||
          live.runId !== input.targetRunId ||
          !['pending', 'running'].includes(live.status)
        )
          receipt.outcome = 'steer_target_settled';
        else if (input.steerAuthorityCeiling === undefined) receipt.outcome = 'invalid_request';
        else {
          await transact([
            {
              sql: `UPDATE session_inputs SET kind='steer',status='accepted',target_run_id=?,
              authority_ceiling=?,blocked_reason=NULL,updated_at=? WHERE id=? AND session_id=? AND tenant_id=?`,
              params: [
                input.targetRunId!,
                JSON.stringify(input.steerAuthorityCeiling),
                input.now.getTime(),
                input.inputId,
                input.sessionId,
                input.tenantId
              ]
            }
          ]);
          receipt.outcome = 'steered';
          receipt.runId = input.targetRunId!;
        }
      }
      if (receipt.outcome === 'withdrawn' && input.action === 'send_queued') {
        const live = await this.runs.liveRootRun(input.tenantId, input.sessionId);
        if (
          text(row!['actor_type']) !== input.actorType ||
          text(row!['actor_id']) !== input.actorId
        )
          receipt.outcome = 'permission_denied';
        else if (
          row!['claim'] != null ||
          (await this.runs.inputRun(input.tenantId, input.sessionId, input.inputId!))
        )
          receipt.outcome = 'not_queued';
        // The task the user saw may be yielding already; another one may not be interrupted.
        else if (input.targetRunId !== undefined && (!live || live.runId !== input.targetRunId))
          receipt.outcome = 'send_target_settled';
        else {
          // Ahead of everything queued, including an earlier "sent now".
          const lowest = (
            await this.database.query(
              `SELECT MIN(COALESCE(queue_position,0)) AS lowest FROM session_inputs
               WHERE session_id=? AND tenant_id=? AND status='queued'`,
              [input.sessionId, input.tenantId]
            )
          ).rows[0];
          await transact([
            {
              sql: `UPDATE session_inputs SET queue_position=?
                WHERE id=? AND session_id=? AND tenant_id=?`,
              params: [
                Math.min(num(lowest?.['lowest']), 0) - 1,
                input.inputId,
                input.sessionId,
                input.tenantId
              ]
            }
          ]);
          if (live && ['pending', 'running'].includes(live.status)) {
            // The running task yields now; a held queue stays held for the rest.
            receipt.stopEpoch += 1;
            receipt.runIds = await this.runs.liveRunIds(
              input.tenantId,
              input.sessionId,
              input.scope
            );
            const liveMainline = await this.runs.liveRunIds(input.tenantId, input.sessionId, 'run');
            receipt.runId = liveMainline[0] ?? null;
          }
          receipt.outcome = 'promoted';
        }
      }
      if (receipt.outcome === 'withdrawn' && input.action === 'reorder_queued') {
        if (
          text(row!['actor_type']) !== input.actorType ||
          text(row!['actor_id']) !== input.actorId
        )
          receipt.outcome = 'permission_denied';
        else if (
          num(row!['queue_position']) < 0 ||
          row!['claim'] != null ||
          (await this.runs.inputRun(input.tenantId, input.sessionId, input.inputId!))
        )
          receipt.outcome = 'not_queued';
        else {
          const order = (await this.reorderableQueued(input.tenantId, input.sessionId)).filter(
            (id) => id !== input.inputId
          );
          const at = input.beforeInputId ? order.indexOf(input.beforeInputId) : -1;
          if (input.beforeInputId && at < 0) receipt.outcome = 'not_queued';
          else {
            order.splice(at < 0 ? order.length : at, 0, input.inputId!);
            // Positions only order the queue; delivery timing keeps its own clock.
            await transact(
              order.map((id, index) => ({
                sql: `UPDATE session_inputs SET queue_position=?
                  WHERE id=? AND session_id=? AND tenant_id=? AND status='queued'`,
                params: [index + 1, id, input.sessionId, input.tenantId]
              }))
            );
            receipt.outcome = 'reordered';
          }
        }
      }
      if (receipt.outcome === 'withdrawn')
        await transact([
          {
            sql: `UPDATE session_inputs SET status='withdrawn', updated_at=?
              WHERE id=? AND session_id=? AND tenant_id=?`,
            params: [input.now.getTime(), input.inputId, input.sessionId, input.tenantId]
          }
        ]);
    } else {
      if (input.action === 'continue' || input.scope === 'session') {
        receipt.stopEpoch += 1;
        receipt.dispatchPaused = input.action === 'stop';
      }
      if (input.action === 'stop') {
        receipt.runIds = await this.runs.liveRunIds(input.tenantId, input.sessionId, input.scope);
        const liveMainline = await this.runs.liveRunIds(input.tenantId, input.sessionId, 'run');
        receipt.runId = liveMainline[0] ?? null;
        const mainline =
          receipt.runIds.length === 0
            ? await this.runs.latestMainlineStatus(input.tenantId, input.sessionId)
            : null;
        receipt.outcome = receipt.runIds.length
          ? 'stopping'
          : mainline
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
      await transact([
        {
          sql: `UPDATE sessions SET control_revision=?, stop_epoch=?, dispatch_paused=?, updated_at=?
            WHERE id=? AND tenant_id=?`,
          params: [
            receipt.controlRevision,
            receipt.stopEpoch,
            receipt.dispatchPaused ? 1 : 0,
            input.now.getTime(),
            input.sessionId,
            input.tenantId
          ]
        }
      ]);
    }
    await transact([
      {
        sql: 'UPDATE session_controls SET result=? WHERE control_token=?',
        params: [JSON.stringify(receipt), input.controlToken]
      }
    ]);
    const guard = input.peerAccess
      ? [
          SqliteSessionPeerAccess.commitGuard(
            input.peerAccess,
            ['stop', 'continue'].includes(input.action) ? 'control.stop' : 'input.submit'
          )
        ]
      : [];
    if (input.peerAccess && QUEUED_INPUT_ACTIONS.includes(input.action))
      guard.push({
        sql: `SELECT 1 FROM session_inputs WHERE id=? AND session_id=? AND tenant_id=?
        AND json_extract(authority_ceiling,'$.peerAccess.deviceId')=?
        AND json_extract(authority_ceiling,'$.peerAccess.pairingId')=?
        AND json_extract(authority_ceiling,'$.peerAccess.grantId')=?`,
        params: [
          input.inputId,
          input.sessionId,
          input.tenantId,
          input.peerAccess.deviceId,
          input.peerAccess.pairingId,
          input.peerAccess.grantId
        ],
        expectRows: 1
      });
    await this.database.transaction([...guard, ...writes]);
    if (
      (input.action === 'stop' &&
        ['stopped', 'stopping', 'target_settled'].includes(receipt.outcome)) ||
      (input.action === 'send_queued' && receipt.outcome === 'promoted')
    )
      await this.runs.clearAnswerEffects?.(input.tenantId, input.sessionId, receipt.runIds);
    return receipt;
  }

  /** Queued messages in dispatch order; those sent now keep the lead. */
  private async reorderableQueued(tenantId: string, sessionId: string): Promise<string[]> {
    const rows = (
      await this.database.query(
        `SELECT id,queue_position FROM session_inputs
         WHERE session_id=? AND tenant_id=? AND status='queued'
         ORDER BY (COALESCE(queue_position,0) < 0) DESC, queue_position IS NULL,
           queue_position ASC, input_seq ASC`,
        [sessionId, tenantId]
      )
    ).rows;
    return rows.filter((row) => num(row['queue_position']) >= 0).map((row) => text(row['id']));
  }

  async getControl(
    scope: { tenantId: string },
    sessionId: string,
    controlToken: string
  ): Promise<{ intent: SessionControlIntent; receipt: SessionControlReceipt } | null> {
    const row = (
      await this.database.query(
        'SELECT intent,result FROM session_controls WHERE tenant_id=? AND session_id=? AND control_token=?',
        [scope.tenantId, sessionId, controlToken]
      )
    ).rows[0];
    if (!row?.['intent'] || !row['result']) return null;
    const intent = json(row['intent']) as SessionControlIntent;
    return {
      intent: { ...intent, now: new Date(intent.now as unknown as string) },
      receipt: json(row['result']) as SessionControlReceipt
    };
  }

  async unsettledControls(
    scope: { tenantId: string },
    sessionId: string
  ): Promise<Array<{ intent: SessionControlIntent; receipt: SessionControlReceipt }>> {
    const rows = (
      await this.database.query(
        `SELECT intent,result FROM session_controls WHERE tenant_id=? AND session_id=?
          AND intent IS NOT NULL AND result IS NOT NULL AND settled_at IS NULL ORDER BY created_at LIMIT 100`,
        [scope.tenantId, sessionId]
      )
    ).rows;
    return rows.map((row) => {
      const intent = json(row['intent']) as SessionControlIntent;
      return {
        intent: { ...intent, now: new Date(intent.now as unknown as string) },
        receipt: json(row['result']) as SessionControlReceipt
      };
    });
  }

  // ---- Drafts and submissions --------------------------------------------------------

  async createDraft(
    tenantId: string,
    actorId: string,
    ttlMs: number,
    now: Date
  ): Promise<DraftCredential> {
    const draftId = newEntityId();
    const submissionToken = newEntityId();
    const expiresAt = new Date(now.getTime() + ttlMs);
    await this.database.transaction([
      {
        sql: `INSERT INTO session_drafts (id,tenant_id,actor_id,submission_token,created_at,expires_at)
          VALUES (?,?,?,?,?,?)`,
        params: [draftId, tenantId, actorId, submissionToken, now.getTime(), expiresAt.getTime()]
      }
    ]);
    return { draftId, submissionToken, expiresAt };
  }

  async draftIsLive(tenantId: string, actorId: string, token: string, now: Date): Promise<boolean> {
    const row = (
      await this.database.query(
        `SELECT 1 FROM session_drafts WHERE tenant_id=? AND actor_id=? AND submission_token=?
          AND consumed_at IS NULL AND expires_at>?`,
        [tenantId, actorId, token, now.getTime()]
      )
    ).rows[0];
    return Boolean(row);
  }

  async reviewTargetPolicy(tenantId: string, sessionId: string, actorId: string, inputId: string) {
    const q = discussionTargetQuery('sqlite', actorId, tenantId, sessionId, {
      kind: 'review',
      inputId
    });
    const row = (await this.database.query(q.sql, q.params)).rows[0];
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
      'sqlite',
      tenantId,
      sessionId,
      actorId,
      requestId,
      sourceId,
      agentId,
      revisionId
    );
    const row = (await this.database.query(q.sql, q.params)).rows[0];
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
    const row = (
      await this.database.query(
        `SELECT status,receipt,reason,session_id,input_id FROM session_submissions
         WHERE tenant_id=? AND actor_id=? AND submission_token=?`,
        [tenantId, actorId, token]
      )
    ).rows[0];
    if (!row) return null;
    return {
      status: text(row['status']) === 'accepted' ? 'accepted' : 'not_accepted',
      ...(row['session_id'] ? { sessionId: text(row['session_id']) } : {}),
      ...(row['input_id'] ? { inputId: text(row['input_id']) } : {}),
      ...(row['reason'] ? { reason: text(row['reason']) } : {})
    };
  }

  // ---- Accept ------------------------------------------------------------------------

  async accept(input: AcceptSubmissionInput): Promise<AcceptSubmissionResult> {
    if (isGoalContinuationActor(input.actor) && !input.sessionId)
      return { outcome: 'goal_state_changed' };
    // First accept mints the session id; a concurrent retry of the SAME token
    // must not mint a second session, so token identity is the lock for the
    // create path (the id itself is unknowable to competitors until commit).
    const lockKey = input.sessionId
      ? this.lockKey(input.tenantId, input.sessionId)
      : `session-create:${input.tenantId}:${input.actor.type}:${input.actor.id}:${input.submissionToken}`;
    const sessionId = input.sessionId ?? newEntityId();
    return this.database.coordinate(lockKey, () => this.acceptLocked(input, sessionId));
  }

  private async acceptLocked(
    input: AcceptSubmissionInput,
    sessionId: string
  ): Promise<AcceptSubmissionResult> {
    const submission = (
      await this.database.query(
        `SELECT payload_digest,receipt FROM session_submissions
         WHERE tenant_id=? AND actor_id=? AND submission_token=?`,
        [input.tenantId, input.actor.id, input.submissionToken]
      )
    ).rows[0];
    if (submission) {
      if (
        text(submission['payload_digest']) !== input.payloadDigest &&
        !(
          submission['receipt'] &&
          input.legacyAcceptedDigests?.includes(text(submission['payload_digest']))
        )
      )
        return { outcome: 'submission_conflict' };
      if (submission['receipt']) {
        const receipt = json(submission['receipt']) as SubmissionReceipt;
        return {
          outcome: 'replay',
          sessionId: receipt.sessionId,
          inputId: receipt.inputId,
          receipt
        };
      }
    }

    // Bounded shared admission: queued bytes and counts are measured across
    // the tenant. Same-token replays above spend nothing.
    const quota = (
      await this.database.query(
        `SELECT COUNT(*) AS count,
          COALESCE(SUM(length(CAST(content AS BLOB))),0) AS bytes,
          COALESCE(SUM(CASE WHEN actor_type=? AND (CASE WHEN actor_type='service' THEN COALESCE(json_extract(authority_ceiling,'$.onBehalfOf.userId'),tenant_id) ELSE actor_id END)=? THEN 1 ELSE 0 END),0) AS owner_count,
          COALESCE(SUM(CASE WHEN actor_type=? AND (CASE WHEN actor_type='service' THEN COALESCE(json_extract(authority_ceiling,'$.onBehalfOf.userId'),tenant_id) ELSE actor_id END)=? THEN length(CAST(content AS BLOB)) ELSE 0 END),0) AS owner_bytes
         FROM session_inputs WHERE tenant_id=? AND status IN (${PENDING_STATUSES.map(() => '?').join(',')})`,
        [
          input.actor.type,
          inputQuotaOwner(input.actor, input.tenantId),
          input.actor.type,
          inputQuotaOwner(input.actor, input.tenantId),
          input.tenantId,
          ...PENDING_STATUSES
        ]
      )
    ).rows[0]!;
    // UTF-8 byte size via TextEncoder — the exact number Buffer.byteLength
    // computed, with no Node builtin (portable since phase 5d).
    const incoming = new TextEncoder().encode(JSON.stringify(input.content ?? null)).length;
    if (
      num(quota['count']) >= 1000 ||
      num(quota['owner_count']) >= 32 ||
      incoming > 1024 * 1024 ||
      num(quota['bytes']) + incoming > 64 * 1024 * 1024 ||
      num(quota['owner_bytes']) + incoming > 4 * 1024 * 1024
    )
      return { outcome: 'queue_capacity_exceeded' };

    const debugAgent = debugAgentOf(input.actor.authorityCeiling);
    if (debugAgent && !input.targetRunId && (input.kind === 'advance' || input.kind === 'queue')) {
      const debugInputs = (
        await this.database.query(
          `SELECT i.id,i.status,i.session_id FROM session_inputs i
           JOIN sessions s ON s.id=i.session_id AND s.tenant_id=i.tenant_id
           WHERE i.tenant_id=? AND s.workspace_id=? AND i.actor_id=?
             AND json_extract(i.authority_ceiling,'$.executionBinding.agentDebug.agentId') IS NOT NULL
             AND i.kind IN ('advance','queue')`,
          [input.tenantId, input.workspaceId, input.actor.id]
        )
      ).rows;
      let active = 0;
      for (const candidate of debugInputs) {
        const run = await this.runs.inputRun(
          input.tenantId,
          text(candidate['session_id']),
          text(candidate['id'])
        );
        if (run && !isTerminalRunStatus(run.status)) active += 1;
        else if (
          !run &&
          (PENDING_STATUSES as readonly string[]).includes(text(candidate['status']))
        )
          active += 1;
      }
      if (active >= (input.debugRunLimit ?? 2)) return { outcome: 'debug_quota_exceeded' };
    }

    if (input.actor.type !== 'service') {
      const draft = (
        await this.database.query(
          `SELECT 1 FROM session_drafts WHERE tenant_id=? AND actor_id=? AND submission_token=?
            AND consumed_at IS NULL AND expires_at>?`,
          [input.tenantId, input.actor.id, input.submissionToken, input.now.getTime()]
        )
      ).rows[0];
      if (!draft) return { outcome: 'draft_invalid' };
    }

    let controlRevision = 0;
    let nextInputSeq = 1;
    let nextEventSeq = 0;
    let dispatchPaused = false;
    let revision = 0,
      policyRevision = 0;
    let projectId: string | null = null;
    const preStatements: SessionSqlStatement[] = [];
    let origin: ReturnType<typeof discussionOrigin>;
    if (input.actor.type !== 'service')
      preStatements.push({
        sql: `UPDATE session_drafts SET consumed_at=? WHERE tenant_id=? AND actor_id=?
          AND submission_token=? AND consumed_at IS NULL AND expires_at>?`,
        params: [
          input.now.getTime(),
          input.tenantId,
          input.actor.id,
          input.submissionToken,
          input.now.getTime()
        ],
        expectRows: 1
      });

    if (input.sessionId) {
      const locked = (
        await this.database.query(
          `SELECT id,lifecycle,revision,policy_revision,control_revision,next_input_seq,next_event_seq,dispatch_paused,stop_epoch
           FROM sessions WHERE id=? AND tenant_id=?`,
          [sessionId, input.tenantId]
        )
      ).rows[0];
      if (!locked) return { outcome: 'session_not_found' };
      if (text(locked['lifecycle']) !== 'open') return { outcome: 'session_not_writable' };
      if (isGoalContinuationActor(input.actor)) {
        const fence = goalAdmissionFence(input.actor);
        const goal = fence
          ? goalAdmissionRecord(
              (
                await this.database.query(
                  'SELECT * FROM session_goals WHERE id=? AND session_id=? AND tenant_id=?',
                  [fence.goalId, sessionId, input.tenantId]
                )
              ).rows[0]
            )
          : null;
        const member =
          goal?.authorization &&
          (
            await this.database.query(
              `SELECT 1 FROM session_memberships WHERE session_id=? AND tenant_id=?
          AND principal_type='human' AND principal_id=? AND status='active' AND role IN ('owner','editor')
          AND (history_grant=1 OR COALESCE(history_from_input_seq,?)<=?)`,
              [
                sessionId,
                input.tenantId,
                goal.authorization.principalId,
                num(locked['next_input_seq']),
                goal.authorization.sourceInputSeq
              ]
            )
          ).rows[0];
        if (
          !member ||
          !goalAdmissionMatches(input, goal, {
            stopEpoch: num(locked['stop_epoch']),
            policyRevision: num(locked['policy_revision']),
            controlRevision: num(locked['control_revision']),
            dispatchPaused: num(locked['dispatch_paused']) === 1
          })
        )
          return { outcome: 'goal_state_changed' };
        preStatements.push({
          sql: `SELECT 1 FROM session_goals g JOIN sessions s ON s.id=g.session_id AND s.tenant_id=g.tenant_id
            WHERE g.id=? AND g.session_id=? AND g.tenant_id=? AND g.revision=? AND g.status='active'
              AND s.stop_epoch=g.stop_epoch AND s.policy_revision=? AND s.control_revision=? AND s.dispatch_paused=0
              AND s.lifecycle='open' AND g.next_wake<=?
              AND EXISTS (SELECT 1 FROM session_memberships m WHERE m.session_id=s.id AND m.tenant_id=s.tenant_id
                AND m.principal_type='human' AND m.principal_id=? AND m.status='active' AND m.role IN ('owner','editor')
                AND (m.history_grant=1 OR COALESCE(m.history_from_input_seq,s.next_input_seq)<=?))`,
          params: [
            fence!.goalId,
            sessionId,
            input.tenantId,
            fence!.revision,
            fence!.policyRevision,
            fence!.controlRevision,
            input.now.getTime(),
            goal!.authorization!.principalId,
            goal!.authorization!.sourceInputSeq
          ],
          expectRows: 1
        });
      }
      const first = (
        await this.database.query(
          `SELECT authority_ceiling FROM session_inputs WHERE session_id=? AND tenant_id=?
           ORDER BY input_seq ASC LIMIT 1`,
          [sessionId, input.tenantId]
        )
      ).rows[0];
      if (
        debugAgentOf(first?.['authority_ceiling'] ? json(first['authority_ceiling']) : null) !==
        debugAgent
      )
        return { outcome: 'permission_denied' };
      dispatchPaused = num(locked['dispatch_paused']) === 1;
      const visitingUser = isCompanionGreetingActor(input.actor)
        ? (input.actor.authorityCeiling as { onBehalfOf?: { userId?: string } }).onBehalfOf?.userId
        : undefined;
      if (input.actor.type === 'human' || visitingUser) {
        const member = (
          await this.database.query(
            `SELECT 1 FROM session_memberships WHERE session_id=? AND tenant_id=?
              AND principal_type='human' AND principal_id=? AND status='active'
              AND role IN ('owner','editor')`,
            [sessionId, input.tenantId, visitingUser ?? input.actor.id]
          )
        ).rows[0];
        if (!member) return { outcome: 'permission_denied' };
      }
      if (!(await this.runs.ownsExecution(input.tenantId, sessionId))) {
        const adopted =
          (input.actor.type === 'human' || Boolean(visitingUser)) &&
          ['advance', 'queue'].includes(input.kind) &&
          (await this.runs.tryAdoptExecution?.(input.tenantId, sessionId));
        if (!adopted) return { outcome: 'execution_service_conflict' };
      }
      revision = num(locked['revision']);
      policyRevision = num(locked['policy_revision']);
      if (
        input.discussionPolicyRevision !== undefined &&
        policyRevision !== input.discussionPolicyRevision
      )
        return { outcome: 'discussion_audience_changed' };
      controlRevision = num(locked['control_revision']);
      if (input.discussionReference) {
        const target = discussionTargetQuery(
          'sqlite',
          input.actor.id,
          input.tenantId,
          sessionId,
          input.discussionReference
        );
        origin = discussionOrigin((await this.database.query(target.sql, target.params)).rows[0]);
        if (!origin) return { outcome: 'discussion_reference_changed' };
        preStatements.push({ ...target, expectRows: 1 });
      }
      nextInputSeq = num(locked['next_input_seq']);
      nextEventSeq = num(locked['next_event_seq']);
    } else {
      preStatements.push(
        {
          sql: `INSERT INTO sessions (id,tenant_id,workspace_id,owner_type,owner_id,lifecycle,title,created_at,updated_at)
            VALUES (?,?,?,?,?,'open',?,?,?)`,
          params: [
            sessionId,
            input.tenantId,
            input.workspaceId,
            input.actor.type,
            input.actor.id,
            DEFAULT_SESSION_TITLE,
            input.now.getTime(),
            input.now.getTime()
          ]
        },
        {
          sql: `INSERT INTO session_memberships
            (id,session_id,tenant_id,principal_type,principal_id,role,history_grant,status,created_at,updated_at)
            VALUES (?,?,?,?,?,'owner',1,'active',?,?)
            ON CONFLICT(session_id,principal_type,principal_id) DO NOTHING`,
          params: [
            newEntityId(),
            sessionId,
            input.tenantId,
            input.actor.type,
            input.actor.id,
            input.now.getTime(),
            input.now.getTime()
          ]
        }
      );
    }

    if (this.project) {
      const admitted = await this.project.admit({
        tenantId: input.tenantId,
        sessionId,
        userId: input.actor.type === 'human' ? input.actor.id : null,
        ...(input.projectId ? { requestedProjectId: input.projectId } : {}),
        newSession: !input.sessionId
      });
      if (!admitted.ok) return { outcome: 'permission_denied' };
      projectId = admitted.projectId ?? null;
      preStatements.push(...(admitted.statements ?? []));
    } else if (input.projectId) {
      return { outcome: 'permission_denied' };
    }

    const resumeOnInput =
      dispatchPaused && input.actor.type === 'human' && ['advance', 'queue'].includes(input.kind);
    if (resumeOnInput) dispatchPaused = false;

    if (input.kind === 'steer' && dispatchPaused) return { outcome: 'target_settled' };
    if (input.kind === 'steer') {
      if (!input.targetRunId) return { outcome: 'target_settled' };
      const target = await this.runs.targetRun(input.tenantId, input.targetRunId);
      if (!target || target.sessionId !== sessionId || isTerminalRunStatus(target.status))
        return { outcome: 'target_settled' };
      if (
        input.expectedControlRevision !== undefined &&
        input.expectedControlRevision !== controlRevision
      )
        return { outcome: 'control_revision_conflict' };
    }

    const questions = await this.hasQuestionsTable();
    const source = answerContinuationOf(input.actor, input.content);
    let answer = false;
    if (source) {
      if (!questions) return { outcome: 'permission_denied' };
      const eligible = (
        await this.database.query(
          `SELECT 1 FROM session_questions WHERE session_id=? AND tenant_id=? AND question_id=?
            AND status='answered' AND follow_up_requested=1 AND answer_effects_pending=1
            AND follow_up_input_id IS NULL AND answered_at + 300000 > ?
            AND (asked_by_run IS NULL OR asked_by_run=?)`,
          [sessionId, input.tenantId, source.questionId, input.now.getTime(), source.runId]
        )
      ).rows[0];
      if (!eligible) return { outcome: 'permission_denied' };
      answer = true;
    }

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
      dispatchPaused ||
      (questions && (await this.blockingQuestion(sessionId, input.tenantId)))
    ) {
      disposition = 'queued';
      status = 'queued';
    } else {
      const liveRoot = await this.runs.liveRootExists(input.tenantId, sessionId);
      const outstanding = (
        await this.database.query(
          `SELECT 1 FROM session_inputs WHERE session_id=? AND tenant_id=?
            AND kind IN ('advance','queue') AND (status IN ('accepted','attached') OR (status='queued' AND NOT ?) OR (? AND status IN ('runtime_received','applied'))) LIMIT 1`,
          [sessionId, input.tenantId, answer ? 1 : 0, isGoalContinuationActor(input.actor) ? 1 : 0]
        )
      ).rows[0];
      const pendingAnswer =
        !answer &&
        questions &&
        Boolean(
          (
            await this.database.query(
              `SELECT 1 FROM session_questions WHERE session_id=? AND tenant_id=? AND status='answered'
                AND follow_up_requested=1 AND answer_effects_pending=1 AND follow_up_input_id IS NULL LIMIT 1`,
              [sessionId, input.tenantId]
            )
          ).rows[0]
        );
      if (liveRoot || outstanding || pendingAnswer) {
        disposition = 'queued';
        status = 'queued';
      } else {
        disposition = 'scheduled';
        status = 'accepted';
      }
    }

    // Decide under the admission lock, after receipt replay and before creating input.
    if (isGoalContinuationActor(input.actor) && disposition !== 'scheduled') {
      return { outcome: 'session_busy' } as const;
    }

    if (
      isCompanionGreetingActor(input.actor) &&
      (disposition !== 'scheduled' ||
        nextInputSeq !==
          Number(
            (input.actor.authorityCeiling as { greetingAfterInputSeq?: number })
              .greetingAfterInputSeq
          ) +
            1)
    )
      return { outcome: 'session_not_writable' };

    const inputId = newEntityId();
    if (
      !planReviewMatches(
        input.reviewedPlan,
        { nextInputSeq, revision, controlRevision, policyRevision },
        projectId,
        disposition
      )
    )
      return { outcome: 'plan_review_stale' };
    if (input.reviewedPlan)
      preStatements.push({
        sql: `SELECT 1 FROM sessions WHERE id=? AND tenant_id=? AND next_input_seq=? AND revision=? AND control_revision=? AND policy_revision=?`,
        params: [
          sessionId,
          input.tenantId,
          nextInputSeq,
          revision,
          controlRevision,
          policyRevision
        ],
        expectRows: 1
      });
    if (resumeOnInput) {
      controlRevision += 1;
      preStatements.push(
        {
          sql: 'UPDATE sessions SET dispatch_paused=0,stop_epoch=stop_epoch+1,control_revision=? WHERE id=? AND tenant_id=?',
          params: [controlRevision, sessionId, input.tenantId]
        },
        {
          sql: `INSERT INTO session_events (session_id,seq,event_id,schema_version,source_kind,source_id,source_event_id,actor_type,actor_id,type,payload,occurred_at)
          VALUES (?,?,?,1,'session',?,?,?,?,'control.acknowledged',?,?)`,
          params: [
            sessionId,
            nextEventSeq++,
            'resume:' + inputId,
            sessionId,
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
            input.now.getTime()
          ]
        }
      );
    }
    const inputSeq = nextInputSeq;
    const eventSeq = nextEventSeq;
    const receipt: SubmissionReceipt = {
      sessionId,
      inputId,
      inputSeq,
      disposition,
      eventSeq,
      controlRevision
    };
    const statements: SessionSqlStatement[] = [
      ...preStatements,
      {
        sql: `INSERT INTO session_inputs
          (id,session_id,tenant_id,input_seq,actor_type,actor_id,authority_ceiling,kind,
           target_run_id,expected_control_revision,content,attachment_version_ids,status,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        params: [
          inputId,
          sessionId,
          input.tenantId,
          inputSeq,
          input.actor.type,
          input.actor.id,
          JSON.stringify(planningCeiling(input.actor.authorityCeiling, projectId)),
          input.kind,
          input.targetRunId ?? null,
          input.expectedControlRevision ?? null,
          JSON.stringify(input.content ?? null),
          JSON.stringify(input.attachmentVersionIds ?? []),
          status,
          input.now.getTime(),
          input.now.getTime()
        ]
      },
      {
        sql: `INSERT INTO session_events
          (session_id,seq,event_id,schema_version,source_kind,source_id,source_event_id,actor_type,actor_id,type,item_id,payload,occurred_at)
          VALUES (?,?,?,1,'session',?,?,?,?,'input.accepted',?,?,?)`,
        params: [
          sessionId,
          eventSeq,
          `input:${inputId}:accepted`,
          sessionId,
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
            ...(isCompanionGreetingActor(input.actor)
              ? { origin: 'companion-greeting' }
              : inputExcerptOf(input.content))
          }),
          input.now.getTime()
        ]
      },
      {
        sql: `UPDATE sessions SET next_input_seq=?,next_event_seq=?,updated_at=? WHERE id=? AND tenant_id=?`,
        params: [inputSeq + 1, eventSeq + 1, input.now.getTime(), sessionId, input.tenantId]
      },
      {
        sql: `INSERT INTO session_submissions
          (tenant_id,actor_id,submission_token,payload_digest,status,session_id,input_id,receipt,created_at)
          VALUES (?,?,?,?,'accepted',?,?,?,?)
          ON CONFLICT(tenant_id,actor_id,submission_token) DO UPDATE SET
            session_id=excluded.session_id,input_id=excluded.input_id,receipt=excluded.receipt`,
        params: [
          input.tenantId,
          input.actor.id,
          input.submissionToken,
          input.payloadDigest,
          sessionId,
          inputId,
          JSON.stringify(receipt),
          input.now.getTime()
        ]
      }
    ];
    if (source)
      statements.push({
        sql: `UPDATE session_questions SET follow_up_input_id=? WHERE session_id=? AND tenant_id=? AND question_id=?`,
        params: [inputId, sessionId, input.tenantId, source.questionId]
      });
    try {
      await this.database.transaction(statements);
    } catch (error) {
      if (
        input.discussionReference &&
        (error as { code?: unknown })?.code === 'sqlite_compare_and_swap_failed'
      ) {
        const target = discussionTargetQuery(
          'sqlite',
          input.actor.id,
          input.tenantId,
          sessionId,
          input.discussionReference
        );
        if (!(await this.database.query(target.sql, target.params)).rows.length)
          return { outcome: 'discussion_reference_changed' };
      }
      // A stale goal fence rolls the complete acceptance batch back. Disk and
      // transport failures remain errors; they must never look like a refusal.
      if (
        isGoalContinuationActor(input.actor) &&
        (error as { code?: unknown })?.code === 'sqlite_compare_and_swap_failed'
      )
        return { outcome: 'goal_state_changed' };
      throw error;
    }
    return { outcome: 'accepted', ...receipt, createdAt: input.now };
  }

  private async blockingQuestion(sessionId: string, tenantId: string): Promise<boolean> {
    // Same predicate as session_has_blocking_question: an answered question
    // whose follow-up has not been accepted yet holds the queue.
    return Boolean(
      (
        await this.database.query(
          `SELECT 1 FROM session_questions WHERE session_id=? AND tenant_id=? AND (status='asked' OR (status='answered'
            AND follow_up_requested=1 AND answer_effects_pending=1 AND follow_up_input_id IS NULL)) LIMIT 1`,
          [sessionId, tenantId]
        )
      ).rows[0]
    );
  }

  // ---- Input reads and evidence ------------------------------------------------------

  async getInput(
    scope: { tenantId: string },
    sessionId: string,
    inputId: string
  ): Promise<SessionInputRecord | null> {
    const row = (
      await this.database.query(
        'SELECT * FROM session_inputs WHERE id=? AND session_id=? AND tenant_id=?',
        [inputId, sessionId, scope.tenantId]
      )
    ).rows[0];
    return row ? mapInput(row) : null;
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
    const rows = (
      await this.database.query(
        `SELECT ${INPUT_COLUMNS},${inputCeilingColumns(ceiling)} FROM session_inputs
         WHERE session_id=? AND tenant_id=? AND input_seq>?
           AND NOT EXISTS (
             SELECT 1 FROM json_each(COALESCE((SELECT e.payload FROM session_events e
               WHERE e.session_id=session_inputs.session_id AND e.type='session.conversation_restored'
               ORDER BY e.seq DESC LIMIT 1), '{"recovery":{"ranges":[]}}'), '$.recovery.ranges') r
             WHERE session_inputs.input_seq >= CAST(json_extract(r.value,'$.fromInputSeq') AS INTEGER)
               AND session_inputs.input_seq <= CAST(json_extract(r.value,'$.throughInputSeq') AS INTEGER))
           AND (NOT ? OR status IN ('queued','accepted','attached','runtime_received','applied'))
           AND (? IS NULL OR NOT EXISTS (SELECT 1 FROM session_items i
             WHERE i.session_id=? AND i.tenant_id=? AND i.id='input:' || session_inputs.id
               AND i.through_seq <= ?))
         ${options?.historyFromInputSeq ? discussionHistoryFence('?') : ''}
         ORDER BY input_seq ASC LIMIT ?`,
        [
          sessionId,
          scope.tenantId,
          Math.max(options?.afterSeq ?? 0, (options?.historyFromInputSeq ?? 0) - 1),
          options?.pendingOnly ? 1 : 0,
          options?.afterEventSeq ?? null,
          sessionId,
          scope.tenantId,
          options?.afterEventSeq ?? null,
          ...(options?.historyFromInputSeq ? [options.historyFromInputSeq] : []),
          limit
        ]
      )
    ).rows;
    return rows.map((row) => mapInput(row, ceiling));
  }

  async withdrawQueuedInput(
    scope: { tenantId: string },
    sessionId: string,
    inputId: string,
    now: Date
  ): Promise<'withdrawn' | 'not_queued' | 'not_found'> {
    return this.database.coordinate(this.lockKey(scope.tenantId, sessionId), async () => {
      const changed = await this.database.query(
        `UPDATE session_inputs SET status='withdrawn',updated_at=?
         WHERE id=? AND session_id=? AND tenant_id=? AND status='queued' RETURNING id`,
        [now.getTime(), inputId, sessionId, scope.tenantId]
      );
      if (changed.rows.length === 1) return 'withdrawn' as const;
      const exists = (
        await this.database.query(
          'SELECT 1 FROM session_inputs WHERE id=? AND session_id=? AND tenant_id=?',
          [inputId, sessionId, scope.tenantId]
        )
      ).rows[0];
      return exists ? ('not_queued' as const) : ('not_found' as const);
    });
  }

  async releaseQueuedInput(
    scope: { tenantId: string },
    sessionId: string,
    inputId: string,
    now: Date
  ): Promise<boolean> {
    return this.database.coordinate(this.lockKey(scope.tenantId, sessionId), async () => {
      const row = (
        await this.database.query(
          `SELECT queue_position,claim FROM session_inputs
           WHERE id=? AND session_id=? AND tenant_id=? AND status='queued'`,
          [inputId, sessionId, scope.tenantId]
        )
      ).rows[0];
      if (!row || row['claim'] != null) return false;
      // Ahead of everything queued, including an earlier release.
      if (num(row['queue_position']) < 0) return true;
      const lowest = (
        await this.database.query(
          `SELECT MIN(COALESCE(queue_position,0)) AS lowest FROM session_inputs
           WHERE session_id=? AND tenant_id=? AND status='queued'`,
          [sessionId, scope.tenantId]
        )
      ).rows[0];
      const changed = await this.database.query(
        `UPDATE session_inputs SET queue_position=?,updated_at=?
         WHERE id=? AND session_id=? AND tenant_id=? AND status='queued' RETURNING id`,
        [
          Math.min(num(lowest?.['lowest']), 0) - 1,
          now.getTime(),
          inputId,
          sessionId,
          scope.tenantId
        ]
      );
      return changed.rows.length === 1;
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
    return this.database.coordinate(this.lockKey(scope.tenantId, sessionId), async () => {
      const result = await this.database.query(
        `UPDATE session_inputs SET status=?,
           claim=CASE WHEN ?='queued' THEN NULL ELSE COALESCE(?,claim) END,
           kind=CASE WHEN ?='queued' THEN 'queue' ELSE kind END,
           target_run_id=CASE WHEN ?='queued' THEN NULL ELSE target_run_id END,
           blocked_reason=COALESCE(?,blocked_reason), updated_at=?
         WHERE id=? AND session_id=? AND tenant_id=? AND status IN (${allowed[step].map(() => '?').join(',')})
         RETURNING id`,
        [
          step,
          step,
          detail.claim === undefined ? null : JSON.stringify(detail.claim),
          step,
          step,
          detail.blockedReason ?? null,
          now.getTime(),
          inputId,
          sessionId,
          scope.tenantId,
          ...allowed[step]
        ]
      );
      return result.rows.length === 1;
    });
  }

  async claimNextQueued(
    scope: { tenantId: string },
    sessionId: string,
    claimedByRun: string,
    requestRef: string,
    now: Date
  ): Promise<ClaimQueuedInput | null> {
    return this.database.coordinate(this.lockKey(scope.tenantId, sessionId), async () => {
      const session = (
        await this.database.query(
          'SELECT lifecycle,dispatch_paused FROM sessions WHERE id=? AND tenant_id=?',
          [sessionId, scope.tenantId]
        )
      ).rows[0];
      if (!session || text(session['lifecycle']) !== 'open') return null;
      if (num(session['dispatch_paused']) === 1) {
        // A held queue releases a message the user sent now, and only that one.
        const promoted = (
          await this.database.query(
            `SELECT 1 FROM session_inputs WHERE session_id=? AND tenant_id=?
              AND status='queued' AND queue_position < 0 LIMIT 1`,
            [sessionId, scope.tenantId]
          )
        ).rows[0];
        if (!promoted) return null;
      }
      if (!(await this.runs.ownsExecution(scope.tenantId, sessionId))) return null;
      const questions = await this.hasQuestionsTable();
      if (questions && (await this.blockingQuestion(sessionId, scope.tenantId))) return null;
      const answerSql = questions
        ? `(i.actor_type='service' AND i.actor_id='delegation' AND EXISTS (
             SELECT 1 FROM session_questions q WHERE q.session_id=i.session_id AND q.tenant_id=i.tenant_id
               AND q.question_id=json_extract(i.content,'$.questionId') AND q.status='answered'
               AND q.follow_up_requested=1
               AND json_extract(i.authority_ceiling,'$.continuationRunId') IS NOT NULL
               AND (q.asked_by_run IS NULL OR q.asked_by_run=json_extract(i.authority_ceiling,'$.continuationRunId'))))`
        : '0';
      const liveRoot = await this.runs.liveRootExists(scope.tenantId, sessionId);
      if (liveRoot) return null;
      const outstanding = (
        await this.database.query(
          `SELECT 1 FROM session_inputs WHERE session_id=? AND tenant_id=?
            AND kind IN ('advance','queue') AND status IN ('accepted','attached') LIMIT 1`,
          [sessionId, scope.tenantId]
        )
      ).rows[0];
      if (outstanding) return null;
      const pendingAnswered = questions
        ? (
            await this.database.query(
              `SELECT 1 FROM session_questions WHERE session_id=? AND tenant_id=? AND status='answered'
                AND follow_up_requested=1 AND answer_effects_pending=1 AND follow_up_input_id IS NULL LIMIT 1`,
              [sessionId, scope.tenantId]
            )
          ).rows[0]
        : undefined;
      const candidates = (
        await this.database.query(
          `SELECT i.* FROM session_inputs i
           WHERE i.session_id=? AND i.tenant_id=? AND i.status='queued'
             AND (i.queue_position < 0 OR ${answerSql} OR NOT ?)
           ORDER BY (${answerSql}) DESC, (i.queue_position < 0) DESC,
             i.queue_position IS NULL, i.queue_position ASC, i.input_seq ASC LIMIT 1`,
          [sessionId, scope.tenantId, pendingAnswered ? 1 : 0]
        )
      ).rows;
      const candidate = candidates[0];
      if (
        !candidate ||
        !deliveryRetryReady(mapInput(candidate).blockedReason, mapInput(candidate).updatedAt, now)
      )
        return null;
      const claim = { claimedByRun, requestRef, claimedAt: now.toISOString() };
      const changed = await this.database.query(
        `UPDATE session_inputs SET status='attached',claim=?,updated_at=?
         WHERE id=? AND session_id=? AND tenant_id=? AND status='queued' RETURNING *`,
        [JSON.stringify(claim), now.getTime(), text(candidate['id']), sessionId, scope.tenantId]
      );
      const row = changed.rows[0];
      return row ? { input: mapInput(row), claim } : null;
    });
  }

  async liveRootRun(
    scope: { tenantId: string },
    sessionId: string
  ): Promise<{ runId: string; status: string } | null> {
    return this.runs.liveRootRun(scope.tenantId, sessionId);
  }

  async mainlineRunOf(
    scope: { tenantId: string },
    sessionId: string
  ): Promise<{ runId: string; status: string } | null> {
    return this.runs.mainlineRun(scope.tenantId, sessionId);
  }

  async liveRuns(
    scope: { tenantId: string },
    sessionId: string,
    beforeStopEpoch?: number
  ): Promise<string[]> {
    return this.runs.liveRuns(scope.tenantId, sessionId, beforeStopEpoch);
  }

  async canExecuteSession(scope: { tenantId: string }, sessionId: string): Promise<boolean> {
    return this.runs.ownsExecution(scope.tenantId, sessionId);
  }

  async requeueIfUnclaimed(
    scope: { tenantId: string },
    sessionId: string,
    inputId: string,
    now: Date,
    failureReason?: string
  ): Promise<boolean> {
    return this.database.coordinate(this.lockKey(scope.tenantId, sessionId), async () => {
      const run = await this.runs.inputRun(scope.tenantId, sessionId, inputId);
      if (run) return false;
      const previous = await this.getInput(scope, sessionId, inputId);
      const failure = failureReason
        ? deliveryFailureEvidence(previous?.blockedReason ?? null, failureReason)
        : undefined;
      const changed = await this.database.query(
        `UPDATE session_inputs SET status=?,blocked_reason=COALESCE(?,blocked_reason),claim=NULL,updated_at=?
         WHERE id=? AND session_id=? AND tenant_id=?
           AND kind IN ('advance','queue') AND status IN ('accepted','attached') RETURNING id`,
        [
          failure?.status ?? 'queued',
          failure?.blockedReason ?? null,
          now.getTime(),
          inputId,
          sessionId,
          scope.tenantId
        ]
      );
      return changed.rows.length === 1;
    });
  }

  async scanSessionsNeedingAdvance(
    limit: number,
    afterSessionId?: string
  ): Promise<readonly { sessionId: string; tenantId: string }[]> {
    const liveSessionIds =
      (await this.runs.scanLiveSessionIds?.(afterSessionId ?? '', limit)) ?? [];
    // Over-inclusion is only work, never error: the advance step re-derives
    // every fact. Candidate rows are filtered by own-table evidence; run and
    // delegation liveness are asked of A04 rather than guessed.
    const candidates = (
      await this.database.query(
        `SELECT s.id AS session_id, s.tenant_id, s.dispatch_paused,
           (s.lifecycle='open' AND s.main_run_id IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM session_events e WHERE e.session_id=s.id
               AND e.event_id='run:'||s.main_run_id||':settled' AND e.type='run.settled')) AS unsettled_main,
           EXISTS (SELECT 1 FROM session_controls c WHERE c.session_id=s.id AND c.tenant_id=s.tenant_id
             AND c.intent IS NOT NULL AND c.result IS NOT NULL AND c.settled_at IS NULL) AS pending_control,
           EXISTS (SELECT 1 FROM session_inputs i WHERE i.session_id=s.id AND i.tenant_id=s.tenant_id
             AND (i.status IN ('runtime_received','applied') OR ((s.dispatch_paused=0 OR i.queue_position < 0) AND i.status IN ('queued','accepted','attached')))) AS pending_input
         FROM sessions s
         WHERE s.id > ? AND (
           (s.lifecycle='open' AND s.main_run_id IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM session_events e WHERE e.session_id=s.id
               AND e.event_id='run:'||s.main_run_id||':settled' AND e.type='run.settled')) OR
           EXISTS (SELECT 1 FROM session_controls c WHERE c.session_id=s.id AND c.tenant_id=s.tenant_id
             AND c.intent IS NOT NULL AND c.result IS NOT NULL AND c.settled_at IS NULL)
           OR EXISTS (SELECT 1 FROM session_inputs i WHERE i.session_id=s.id AND i.tenant_id=s.tenant_id
             AND (i.status IN ('runtime_received','applied') OR ((s.dispatch_paused=0 OR i.queue_position < 0) AND i.status IN ('queued','accepted','attached'))))
           OR s.id IN (SELECT value FROM json_each(?))
         )
         ORDER BY s.id LIMIT ?`,
        [afterSessionId ?? '', JSON.stringify(liveSessionIds), limit]
      )
    ).rows;
    const found: Array<{ sessionId: string; tenantId: string }> = [];
    for (const row of candidates) {
      const sessionId = text(row['session_id']);
      const tenantId = text(row['tenant_id']);
      if (
        !Number(row['unsettled_main']) &&
        !Number(row['pending_control']) &&
        !Number(row['pending_input']) &&
        !(await this.runs.liveRuns(tenantId, sessionId)).length
      )
        continue;
      found.push({ sessionId, tenantId });
      if (found.length >= limit) break;
    }
    return found;
  }

  // ---- Control token journal ---------------------------------------------------------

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
    const inserted = await this.database.query(
      `INSERT INTO session_controls (control_token,session_id,tenant_id,actor_type,actor_id,action,expected_control_revision,created_at)
       VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(control_token) DO NOTHING RETURNING control_token`,
      [
        input.controlToken,
        input.sessionId,
        input.tenantId,
        input.actorType,
        input.actorId,
        input.action,
        input.expectedControlRevision,
        input.now.getTime()
      ]
    );
    if (inserted.rows.length === 1) return { outcome: 'recorded' };
    const existing = (
      await this.database.query(
        `SELECT result FROM session_controls WHERE control_token=? AND tenant_id=? AND session_id=?
          AND actor_type=? AND actor_id=? AND action=?`,
        [
          input.controlToken,
          input.tenantId,
          input.sessionId,
          input.actorType,
          input.actorId,
          input.action
        ]
      )
    ).rows[0];
    if (!existing) return { outcome: 'duplicate', result: { outcome: 'rejected', runId: null } };
    const result = existing['result']
      ? (json(existing['result']) as { outcome: string; runId: string | null })
      : null;
    return { outcome: 'duplicate', result: result ?? { outcome: 'unknown', runId: null } };
  }

  async settleControl(
    tenantId: string,
    controlToken: string,
    outcome: 'acknowledged' | 'target_settled' | 'control_revision_conflict' | 'rejected',
    result: { outcome: string; runId: string | null },
    now: Date
  ): Promise<void> {
    await this.database.transaction([
      {
        sql: `UPDATE session_controls SET outcome=?,result=?,settled_at=?
          WHERE control_token=? AND tenant_id=?`,
        params: [outcome, JSON.stringify(result), now.getTime(), controlToken, tenantId]
      }
    ]);
  }
}
