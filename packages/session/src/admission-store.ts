import { blockingQuestionSql } from '@keeco/agent-runtime/portable';
import { newEntityId } from '@keeco/ids';
import { discussionReviewQuery } from '@keeco/storage/session-discussion';
import {
  ownsExecution,
  StorageEngineError,
  type EngineValue,
  type GuardStatement,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage/driver';
import {
  answerContinuationOf,
  compareQueuePosition,
  debugAgentOf,
  deliveryFailureEvidence,
  deliveryRetryReady,
  discussionAuthorOf,
  inputExcerptOf,
  inputQuotaOwner,
  isGoalContinuationActor,
  planningCeiling,
  planReviewMatches,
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
import { canonicalJson } from './canonical-json.js';
import { SqlAdmissionRunPort } from './delegation-admission-run-port.js';
import { discussionHistoryFence, discussionOrigin, discussionTargetQuery } from './discussion.js';
import {
  roleAllows,
  type PrincipalType,
  type SessionInputKind,
  type SessionInputStatus,
  type SessionMemberRole
} from './domain.js';
import { goalAdmissionFence, goalAdmissionMatches, goalAdmissionRecord } from './goal-admission.js';
import type { PeerAccessGuard, SessionPeerBinding } from './peer-access.js';
import { inputPluginHistory } from './plugin-history.js';
import {
  admitProject,
  prepareProjectAdmission,
  type SessionAdmissionProjectPort
} from './project-admission.js';
import type { RecoverConversationCommand, RecoveryReceipt } from './recovery/model.js';
import { recoverConversation } from './recovery/store.js';
import { DEFAULT_SESSION_TITLE } from './title.js';

export type { SessionAdmissionProjectPort } from './project-admission.js';

/** The run facts admission reads; it never writes a run. */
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
  hasOpenDelegations?(tenantId: string, sessionId: string): Promise<boolean>;
}

export interface SqlSessionAdmissionOptions {
  runs: SessionAdmissionRunPort;
  /** Without it a requested project is refused instead of dropped. */
  project?: SessionAdmissionProjectPort;
  /** Decides peer-device writes inside their transaction. */
  peerGuard?: PeerAccessGuard;
  /** The SQL of the shared discussion queries. */
  discussionDialect: 'pg' | 'sqlite';
  /**
   * The run facts live in this database's `agent_runs`: admission holds the
   * ones it decided on until it commits and applies the run ledger's blocking
   * question rule. Defaults to whether `runs` reads that ledger.
   */
  runLedger?: boolean;
  /** A human submission may move an idle session onto this host. */
  adopt?: boolean;
  ignoreAttachedNotes?: boolean;
}

type Row = Record<string, EngineValue>;
type RunFact = { runId: string; status: string } | null;

const num = (value: EngineValue | undefined): number =>
  value === null || value === undefined ? 0 : Number(value);
const text = (value: EngineValue | undefined): string => String(value ?? '');
const time = (value: EngineValue | undefined): Date => new Date(String(value));
const flag = (value: EngineValue | undefined): boolean => Number(value) === 1;
const json = (value: EngineValue | undefined): unknown =>
  value === null || value === undefined || value === '' ? null : JSON.parse(String(value));
const utf8Length = (value: string) => new TextEncoder().encode(value).length;
const marks = (values: readonly unknown[]) => values.map(() => '?').join(',');

const PENDING_STATUSES = ['queued', 'accepted', 'attached', 'blocked'] as const;
/** Inputs that hold a debug run slot while no run exists for them. */
const DEBUG_SLOT_STATUSES = [
  'accepted',
  'queued',
  'attached',
  'runtime_received',
  'applied',
  'blocked'
] as const;
const QUEUED_INPUT_ACTIONS: readonly SessionControlIntent['action'][] = [
  'cancel_queued',
  'edit_queued',
  'steer_queued',
  'send_queued',
  'reorder_queued'
];
const RECORDED_OUTCOMES = [
  'withdrawn',
  'edited',
  'steered',
  'promoted',
  'reordered',
  'stopped',
  'stopping',
  'target_settled',
  'continued'
];
const TERMINAL_RUN_STATUSES = new Set(['succeeded', 'failed', 'canceled']);
const isTerminalRunStatus = (status: string): boolean => TERMINAL_RUN_STATUSES.has(status);

const LIVE_RUN_SQL = "status IN ('pending','running','canceling')";
const MAINLINE_RUN_SQL = "run_role IN ('root','continuation') AND parent_run_id IS NULL";

const runFacts = {
  noLiveRoot: (tenantId: string, sessionId: string): GuardStatement => ({
    sql: `SELECT id FROM agent_runs WHERE session_id=? AND tenant_id=? AND ${MAINLINE_RUN_SQL} AND ${LIVE_RUN_SQL}`,
    params: [sessionId, tenantId],
    expectRows: 0
  }),
  noLiveRun: (tenantId: string, sessionId: string): GuardStatement => ({
    sql: `SELECT id FROM agent_runs WHERE session_id=? AND tenant_id=? AND ${LIVE_RUN_SQL}`,
    params: [sessionId, tenantId],
    expectRows: 0
  }),
  noMainline: (tenantId: string, sessionId: string): GuardStatement => ({
    sql: `SELECT id FROM agent_runs WHERE session_id=? AND tenant_id=? AND ${MAINLINE_RUN_SQL}`,
    params: [sessionId, tenantId],
    expectRows: 0
  }),
  at: (tenantId: string, runId: string, status: string): GuardStatement => ({
    sql: 'SELECT id FROM agent_runs WHERE id=? AND tenant_id=? AND status=?',
    params: [runId, tenantId, status],
    expectRows: 1
  }),
  inputRun: (tenantId: string, sessionId: string, inputId: string, run: RunFact): GuardStatement =>
    run
      ? runFacts.at(tenantId, run.runId, run.status)
      : {
          sql: 'SELECT id FROM agent_runs WHERE tenant_id=? AND session_id=? AND idempotency_key=?',
          params: [tenantId, sessionId, `session-input:${inputId}`],
          expectRows: 0
        },
  liveRoot: (tenantId: string, sessionId: string, run: RunFact): GuardStatement =>
    run ? runFacts.at(tenantId, run.runId, run.status) : runFacts.noLiveRoot(tenantId, sessionId)
};

const inputColumns = (of = '') => `${of}id,${of}session_id,${of}tenant_id,${of}input_seq,
  ${of}actor_type,${of}actor_id,${of}kind,${of}target_run_id,${of}expected_control_revision,
  CAST(${of}content AS TEXT) AS content,
  CAST(${of}attachment_version_ids AS TEXT) AS attachment_version_ids,${of}status,
  CAST(${of}claim AS TEXT) AS claim,${of}blocked_reason,${of}created_at,${of}updated_at`;
const recordColumns = (of = '') =>
  `${inputColumns(of)},${of}queue_position,CAST(${of}authority_ceiling AS TEXT) AS authority_ceiling`;
const INPUT_COLUMNS = inputColumns();
const RECORD_COLUMNS = recordColumns();
const DELIVERY_KEYS = ['continuationRunId', 'questionResponseMode', 'trigger', 'modelRoute'];
const DELIVERY_COLUMNS = DELIVERY_KEYS.map(
  (key) => `CAST(authority_ceiling -> '${key}' AS TEXT) AS "${key}"`
).join(', ');
const ITEM_CEILING_KEYS = [
  'peerAccess',
  'localOwnerAuthentication',
  'accountAuthentication',
  'onBehalfOf'
];
const ITEM_CEILING_COLUMNS = ITEM_CEILING_KEYS.map(
  (key) => `CAST(authority_ceiling -> '${key}' AS TEXT) AS "${key}"`
).join(', ');

type InputCeilingMode = 'full' | 'continuation' | 'detail' | 'none';

function inputCeilingColumns(mode: InputCeilingMode): string {
  if (mode === 'full' || mode === 'detail')
    return 'CAST(authority_ceiling AS TEXT) AS authority_ceiling';
  if (mode === 'continuation') return 'continuation_run_id';
  return 'NULL AS authority_ceiling';
}

/** The ceiling fields a detail listing shows, each only when it is a string. */
function detailCeiling(ceiling: unknown): unknown {
  const record = (value: unknown) =>
    typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
  const field = (source: unknown, key: string) =>
    typeof record(source)?.[key] === 'string' ? (record(source)![key] as string) : null;
  const taskMode = field(record(ceiling)?.['executionOptions'], 'taskMode');
  const continuationRunId = field(ceiling, 'continuationRunId');
  const questionResponseMode = field(ceiling, 'questionResponseMode');
  const trigger = field(ceiling, 'trigger');
  if (
    taskMode === null &&
    continuationRunId === null &&
    questionResponseMode === null &&
    trigger === null
  )
    return null;
  return {
    ...(taskMode !== null ? { executionOptions: { taskMode } } : {}),
    ...(continuationRunId !== null ? { continuationRunId } : {}),
    ...(questionResponseMode !== null ? { questionResponseMode } : {}),
    ...(trigger !== null ? { trigger } : {})
  };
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
          ? row['continuation_run_id'] === null || row['continuation_run_id'] === undefined
            ? null
            : { continuationRunId: text(row['continuation_run_id']) }
          : ceiling === 'detail'
            ? detailCeiling(json(row['authority_ceiling']))
            : null,
    kind: text(row['kind']) as SessionInputKind,
    targetRunId: (row['target_run_id'] as string | null) ?? null,
    expectedControlRevision:
      row['expected_control_revision'] === null || row['expected_control_revision'] === undefined
        ? null
        : num(row['expected_control_revision']),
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

const REJECTED: SessionControlReceipt = {
  outcome: 'rejected',
  runId: null,
  runIds: [],
  controlRevision: 0,
  stopEpoch: 0,
  dispatchPaused: false
};

/** A decision that commits nothing: the transaction rolls back and `result` is returned. */
class Refusal extends Error {
  constructor(readonly result: unknown) {
    super('session_admission_refused');
  }
}

/** A run fact read before the transaction changed before it committed. */
class RunFactsChanged extends Error {
  constructor() {
    super('session_admission_run_facts_changed');
  }
}

const DECISION_ATTEMPTS = 3;

const expectationFailed = (error: unknown) =>
  error instanceof StorageEngineError && error.code === 'engine_expectation_failed';

const sessionKey = (tenantId: string, sessionId: string) => `session:${tenantId}:${sessionId}`;

/**
 * Session admission on any storage engine. Every decision runs under the
 * session's coordinate key and commits in one transaction that first writes
 * the session row, so it excludes every other writer of that session. Run
 * facts come from the run port before the transaction; where they live in
 * the same database they are held by guards until the commit, and a change
 * repeats the whole decision.
 */
export class SqlSessionAdmission implements SessionAdmissionStore {
  private readonly runs: SessionAdmissionRunPort;
  private readonly project: SessionAdmissionProjectPort | undefined;
  private readonly peerGuard: PeerAccessGuard | undefined;
  private readonly dialect: 'pg' | 'sqlite';
  private readonly ledger: boolean;
  private readonly adopt: boolean;
  private readonly ignoreAttachedNotes: boolean;
  private draftBindingKnown = false;
  private delegationsKnown = false;

  constructor(
    readonly engine: StorageEngine,
    options: SqlSessionAdmissionOptions
  ) {
    this.runs = options.runs;
    this.project = options.project;
    this.peerGuard = options.peerGuard;
    this.dialect = options.discussionDialect;
    this.ledger = options.runLedger ?? options.runs instanceof SqlAdmissionRunPort;
    this.adopt = options.adopt ?? false;
    this.ignoreAttachedNotes = options.ignoreAttachedNotes ?? false;
  }

  private async decide<T>(key: string, attempt: () => Promise<T>): Promise<T> {
    return this.engine.coordinate(key, async () => {
      for (let attempts = 1; ; attempts += 1) {
        try {
          return await attempt();
        } catch (error) {
          if (error instanceof Refusal) return error.result as T;
          if (!(error instanceof RunFactsChanged) || attempts >= DECISION_ATTEMPTS) throw error;
        }
      }
    });
  }

  /** Holds the run facts a decision used; a change repeats the decision. */
  private async holdRunFacts(tx: StorageTransaction, facts: readonly GuardStatement[]) {
    if (!this.ledger || facts.length === 0) return;
    try {
      await tx.guard(facts);
    } catch (error) {
      if (expectationFailed(error)) throw new RunFactsChanged();
      throw error;
    }
  }

  /** The guarded row, or undefined when it is not there. */
  private async heldRow(tx: StorageTransaction, guard: GuardStatement): Promise<Row | undefined> {
    try {
      return (await tx.guard([guard]))[0]?.rows[0];
    } catch (error) {
      if (expectationFailed(error)) return undefined;
      throw error;
    }
  }

  private async holdOrRefuse(
    tx: StorageTransaction,
    guards: readonly GuardStatement[],
    refusal: unknown
  ) {
    try {
      await tx.guard(guards);
    } catch (error) {
      if (expectationFailed(error)) throw new Refusal(refusal);
      throw error;
    }
  }

  private async guardPeer(tx: StorageTransaction, binding: SessionPeerBinding, action: string) {
    if (this.peerGuard && !(await this.peerGuard(tx, binding, action)))
      throw new Error('peer_session_authorization_revoked');
  }

  /** SQL boolean over bound session id and tenant: a question holds the session's queue. */
  private blockingQuestion(): string {
    return this.ledger
      ? blockingQuestionSql('?', '?')
      : `EXISTS (SELECT 1 FROM session_questions WHERE session_id=? AND tenant_id=? AND (status='asked'
          OR (status='answered' AND follow_up_requested AND answer_effects_pending
            AND follow_up_input_id IS NULL)))`;
  }

  private async hasDraftBinding(): Promise<boolean> {
    if (!this.draftBindingKnown)
      this.draftBindingKnown = (await this.engine.describe('session_drafts')).some(
        (column) => column.name === 'peer_binding'
      );
    return this.draftBindingKnown;
  }

  private async hasDelegations(): Promise<boolean> {
    if (!this.delegationsKnown)
      this.delegationsKnown = (await this.engine.describe('session_delegations')).length > 0;
    return this.delegationsKnown;
  }

  recoverConversation(command: RecoverConversationCommand): Promise<RecoveryReceipt> {
    return recoverConversation(this.engine, command);
  }

  // ---- Control ----------------------------------------------------------------------

  async applyControl(input: SessionControlIntent): Promise<SessionControlReceipt> {
    return this.decide(sessionKey(input.tenantId, input.sessionId), () =>
      this.applyControlOnce(input)
    );
  }

  private async applyControlOnce(input: SessionControlIntent): Promise<SessionControlReceipt> {
    const { tenantId, sessionId } = input;
    const queuedAction = QUEUED_INPUT_ACTIONS.includes(input.action);
    const facts: GuardStatement[] = [];
    const inputRun =
      queuedAction && input.inputId
        ? await this.runs.inputRun(tenantId, sessionId, input.inputId)
        : null;
    if (queuedAction && input.inputId)
      facts.push(runFacts.inputRun(tenantId, sessionId, input.inputId, inputRun));
    const interrupts = input.action === 'stop' || input.action === 'send_queued';
    const live =
      interrupts || input.action === 'steer_queued'
        ? await this.runs.liveRootRun(tenantId, sessionId)
        : null;
    // Steering and sending decide on the live root; a stop only names it.
    if (input.action === 'steer_queued' || input.action === 'send_queued')
      facts.push(runFacts.liveRoot(tenantId, sessionId, live));
    const liveRunIds = interrupts
      ? await this.runs.liveRunIds(tenantId, sessionId, input.scope)
      : [];
    if (interrupts && liveRunIds.length === 0)
      facts.push(
        input.scope === 'session'
          ? runFacts.noLiveRun(tenantId, sessionId)
          : runFacts.noLiveRoot(tenantId, sessionId)
      );
    const mainlineStatus =
      input.action === 'stop' && liveRunIds.length === 0
        ? await this.runs.latestMainlineStatus(tenantId, sessionId)
        : null;
    if (input.action === 'stop' && liveRunIds.length === 0 && mainlineStatus === null)
      facts.push(runFacts.noMainline(tenantId, sessionId));

    return this.engine.transact(async (tx) => {
      const session = (
        await tx.query(
          `UPDATE sessions SET revision=revision WHERE id=? AND tenant_id=?
           RETURNING control_revision,stop_epoch,dispatch_paused,lifecycle`,
          [sessionId, tenantId]
        )
      ).rows[0];
      // Insert-then-compare: one token records one decision; a divergent intent
      // for the same token is rejected, never applied.
      if (session)
        await tx.query(
          `INSERT INTO session_controls
            (control_token,session_id,tenant_id,actor_type,actor_id,action,
             expected_control_revision,intent,created_at)
            VALUES (?,?,?,?,?,?,?,?,?)
            ON CONFLICT (control_token) DO NOTHING`,
          [
            input.controlToken,
            sessionId,
            tenantId,
            input.actorType,
            input.actorId,
            input.action,
            input.expectedControlRevision,
            JSON.stringify(input),
            input.now.toISOString()
          ]
        );
      const control = (
        await tx.query(
          `UPDATE session_controls SET control_token=control_token WHERE control_token=?
           RETURNING CAST(intent AS TEXT) AS intent, CAST(result AS TEXT) AS result`,
          [input.controlToken]
        )
      ).rows[0];
      const intent = control ? (json(control['intent']) as SessionControlIntent | null) : null;
      if (
        !intent ||
        !sameControlIntent({ ...intent, now: new Date(intent.now as unknown as string) }, input)
      )
        throw new Refusal(REJECTED);
      if (control!['result'] !== null && control!['result'] !== undefined)
        return json(control!['result']) as SessionControlReceipt;
      if (!session) throw new Refusal(REJECTED);
      await this.holdRunFacts(tx, facts);
      const receipt: SessionControlReceipt = {
        ...REJECTED,
        committed: true,
        controlRevision: num(session['control_revision']),
        stopEpoch: num(session['stop_epoch']),
        dispatchPaused: flag(session['dispatch_paused'])
      };
      const member = await this.heldRow(tx, {
        sql: `SELECT role,history_grant,history_from_input_seq FROM session_memberships
          WHERE session_id=? AND tenant_id=? AND principal_type=? AND principal_id=? AND status='active'`,
        params: [sessionId, tenantId, input.actorType, input.actorId],
        expectRows: 1
      });
      const permission =
        input.action === 'stop'
          ? 'control.stop'
          : input.action === 'continue'
            ? 'control.continue'
            : 'input.withdraw';
      let clearScope = false;
      if (
        text(session['lifecycle']) !== 'open' ||
        !member ||
        !roleAllows(text(member['role']) as SessionMemberRole, permission)
      ) {
        receipt.outcome = 'permission_denied';
      } else if (receipt.controlRevision !== input.expectedControlRevision) {
        receipt.outcome = 'control_revision_conflict';
      } else if (queuedAction) {
        const row = input.inputId
          ? (
              await tx.query(
                `UPDATE session_inputs SET status=status WHERE id=? AND session_id=? AND tenant_id=?
                 RETURNING status,input_seq,actor_type,actor_id,queue_position,
                   CAST(claim AS TEXT) AS claim,CAST(content AS TEXT) AS content,
                   CAST(authority_ceiling AS TEXT) AS authority_ceiling`,
                [input.inputId, sessionId, tenantId]
              )
            ).rows[0]
          : undefined;
        if (input.peerAccess) {
          const owner = (json(row?.['authority_ceiling']) as { peerAccess?: SessionPeerBinding })
            ?.peerAccess;
          if (
            !owner ||
            owner.deviceId !== input.peerAccess.deviceId ||
            owner.pairingId !== input.peerAccess.pairingId ||
            owner.grantId !== input.peerAccess.grantId
          )
            throw new Error('peer_session_authorization_revoked');
        }
        const readable =
          flag(member['history_grant']) ||
          num(row?.['input_seq']) >=
            (member['history_from_input_seq'] === null ||
            member['history_from_input_seq'] === undefined
              ? Number.MAX_SAFE_INTEGER
              : num(member['history_from_input_seq']));
        const own =
          text(row?.['actor_type']) === input.actorType &&
          text(row?.['actor_id']) === input.actorId;
        const claimed = row?.['claim'] !== null && row?.['claim'] !== undefined;
        receipt.outcome =
          !row || !readable
            ? 'not_found'
            : !(
                  text(row['status']) === 'queued' ||
                  (input.action === 'cancel_queued' &&
                    ['accepted', 'attached'].includes(text(row['status'])) &&
                    !inputRun)
                )
              ? 'not_queued'
              : 'withdrawn';
        if (receipt.outcome === 'withdrawn' && input.action === 'edit_queued') {
          if (!own) receipt.outcome = 'permission_denied';
          else if (!input.text?.trim()) receipt.outcome = 'invalid_request';
          else {
            const current = json(row!['content']);
            const edited =
              current !== null && typeof current === 'object' && !Array.isArray(current)
                ? { ...(current as Record<string, unknown>), text: input.text }
                : input.text;
            const content = JSON.stringify(edited);
            await tx.query(
              `UPDATE session_inputs SET content=?,content_bytes=?,updated_at=?
               WHERE id=? AND session_id=? AND tenant_id=?`,
              [
                content,
                utf8Length(content),
                input.now.toISOString(),
                input.inputId,
                sessionId,
                tenantId
              ]
            );
            receipt.outcome = 'edited';
          }
        }
        if (receipt.outcome === 'withdrawn' && input.action === 'steer_queued') {
          if (!own) receipt.outcome = 'permission_denied';
          else if (claimed || inputRun) receipt.outcome = 'not_queued';
          else if (
            receipt.dispatchPaused ||
            !live ||
            live.runId !== input.targetRunId ||
            !['pending', 'running'].includes(live.status)
          )
            receipt.outcome = 'steer_target_settled';
          else if (input.steerAuthorityCeiling === undefined) receipt.outcome = 'invalid_request';
          else {
            await tx.query(
              `UPDATE session_inputs SET kind='steer',status='accepted',target_run_id=?,
                 authority_ceiling=?,blocked_reason=NULL,updated_at=?
               WHERE id=? AND session_id=? AND tenant_id=?`,
              [
                input.targetRunId!,
                JSON.stringify(input.steerAuthorityCeiling),
                input.now.toISOString(),
                input.inputId,
                sessionId,
                tenantId
              ]
            );
            receipt.outcome = 'steered';
            receipt.runId = input.targetRunId!;
          }
        }
        if (receipt.outcome === 'withdrawn' && input.action === 'send_queued') {
          if (!own) receipt.outcome = 'permission_denied';
          else if (claimed || inputRun) receipt.outcome = 'not_queued';
          // The task the user saw may be yielding already; another one may not be interrupted.
          else if (input.targetRunId !== undefined && live?.runId !== input.targetRunId)
            receipt.outcome = 'send_target_settled';
          else {
            // Ahead of everything queued, including an earlier "sent now".
            const lowest = (
              await tx.query(
                `SELECT MIN(COALESCE(queue_position,0)) AS lowest FROM session_inputs
                 WHERE session_id=? AND tenant_id=? AND status='queued'`,
                [sessionId, tenantId]
              )
            ).rows[0];
            await tx.query(
              `UPDATE session_inputs SET queue_position=? WHERE id=? AND session_id=? AND tenant_id=?`,
              [Math.min(num(lowest?.['lowest']), 0) - 1, input.inputId, sessionId, tenantId]
            );
            if (live && ['pending', 'running'].includes(live.status)) {
              // The running task yields now; a held queue stays held for the rest.
              receipt.stopEpoch += 1;
              receipt.runIds = liveRunIds;
              receipt.runId = live.runId;
              clearScope = true;
            }
            receipt.outcome = 'promoted';
          }
        }
        if (receipt.outcome === 'withdrawn' && input.action === 'reorder_queued') {
          if (!own) receipt.outcome = 'permission_denied';
          else if (num(row!['queue_position']) < 0 || claimed || inputRun)
            receipt.outcome = 'not_queued';
          else {
            const queued = (
              await tx.query(
                `UPDATE session_inputs SET status=status
                 WHERE session_id=? AND tenant_id=? AND status='queued'
                 RETURNING id,status,queue_position,input_seq`,
                [sessionId, tenantId]
              )
            ).rows
              .map((queuedRow) => ({
                id: text(queuedRow['id']),
                status: text(queuedRow['status']) as SessionInputStatus,
                queuePosition:
                  queuedRow['queue_position'] == null ? null : num(queuedRow['queue_position']),
                inputSeq: num(queuedRow['input_seq'])
              }))
              .sort(compareQueuePosition);
            const order = queued
              .filter((queuedRow) => (queuedRow.queuePosition ?? 0) >= 0)
              .map((queuedRow) => queuedRow.id)
              .filter((id) => id !== input.inputId);
            const at = input.beforeInputId ? order.indexOf(input.beforeInputId) : -1;
            if (input.beforeInputId && at < 0) receipt.outcome = 'not_queued';
            else {
              order.splice(at < 0 ? order.length : at, 0, input.inputId!);
              // Positions only order the queue; delivery timing keeps its own clock.
              for (const [index, id] of order.entries())
                await tx.query(
                  `UPDATE session_inputs SET queue_position=?
                   WHERE id=? AND session_id=? AND tenant_id=? AND status='queued'`,
                  [index + 1, id, sessionId, tenantId]
                );
              receipt.outcome = 'reordered';
            }
          }
        }
        if (receipt.outcome === 'withdrawn')
          await tx.query(
            `UPDATE session_inputs SET status='withdrawn',updated_at=?
             WHERE id=? AND session_id=? AND tenant_id=?`,
            [input.now.toISOString(), input.inputId, sessionId, tenantId]
          );
      } else {
        if (input.action === 'continue' || input.scope === 'session') {
          receipt.stopEpoch += 1;
          receipt.dispatchPaused = input.action === 'stop';
        }
        if (input.action === 'stop') {
          receipt.runIds = liveRunIds;
          receipt.runId = live && liveRunIds.includes(live.runId) ? live.runId : null;
          receipt.outcome = liveRunIds.length
            ? 'stopping'
            : mainlineStatus
              ? 'target_settled'
              : 'stopped';
          clearScope = true;
        } else receipt.outcome = 'continued';
      }
      if (clearScope && (input.scope === 'session' || receipt.runIds.length > 0))
        // A stop drops the answer effects its runs raised that nobody followed up yet.
        await tx.query(
          `UPDATE session_questions SET answer_effects_pending=FALSE, follow_up_requested=FALSE,
             answer_recovery_after=NULL
           WHERE tenant_id=? AND session_id=? AND follow_up_input_id IS NULL${
             input.scope === 'session' ? '' : ` AND asked_by_run IN (${marks(receipt.runIds)})`
           }`,
          [tenantId, sessionId, ...(input.scope === 'session' ? [] : receipt.runIds)]
        );
      if (input.action === 'stop' && (input.scope === 'session' || receipt.runIds.length > 0))
        // The stopped runs' questions stay unanswered records but no longer hold the queue.
        await tx.query(
          `UPDATE session_questions SET blocking='none'
           WHERE tenant_id=? AND session_id=? AND status='asked'${
             input.scope === 'session' ? '' : ` AND asked_by_run IN (${marks(receipt.runIds)})`
           }`,
          [tenantId, sessionId, ...(input.scope === 'session' ? [] : receipt.runIds)]
        );
      if (RECORDED_OUTCOMES.includes(receipt.outcome)) {
        receipt.controlRevision += 1;
        await tx.query(
          `UPDATE sessions SET control_revision=?,stop_epoch=?,dispatch_paused=?,updated_at=?
           WHERE id=? AND tenant_id=?`,
          [
            receipt.controlRevision,
            receipt.stopEpoch,
            receipt.dispatchPaused ? 1 : 0,
            input.now.toISOString(),
            sessionId,
            tenantId
          ]
        );
      }
      await tx.query('UPDATE session_controls SET result=? WHERE control_token=?', [
        JSON.stringify(receipt),
        input.controlToken
      ]);
      if (input.peerAccess)
        await this.guardPeer(
          tx,
          input.peerAccess,
          input.action === 'stop' || input.action === 'continue' ? 'control.stop' : 'input.submit'
        );
      return receipt;
    });
  }

  async getControl(
    scope: { tenantId: string },
    sessionId: string,
    controlToken: string
  ): Promise<{ intent: SessionControlIntent; receipt: SessionControlReceipt } | null> {
    const row = (
      await this.engine.query(
        `SELECT CAST(intent AS TEXT) AS intent, CAST(result AS TEXT) AS result FROM session_controls
         WHERE tenant_id=? AND session_id=? AND control_token=?`,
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
      await this.engine.query(
        `SELECT CAST(intent AS TEXT) AS intent, CAST(result AS TEXT) AS result FROM session_controls
         WHERE tenant_id=? AND session_id=? AND intent IS NOT NULL AND result IS NOT NULL
           AND settled_at IS NULL ORDER BY created_at LIMIT 100`,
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
    await this.engine.query(
      `INSERT INTO session_drafts (id,tenant_id,actor_id,submission_token,created_at,expires_at)
       VALUES (?,?,?,?,?,?)`,
      [draftId, tenantId, actorId, submissionToken, now.toISOString(), expiresAt.toISOString()]
    );
    return { draftId, submissionToken, expiresAt };
  }

  async draftIsLive(tenantId: string, actorId: string, token: string, now: Date): Promise<boolean> {
    const { rows } = await this.engine.query(
      `SELECT 1 AS live FROM session_drafts WHERE tenant_id=? AND actor_id=? AND submission_token=?
        AND consumed_at IS NULL AND expires_at>?`,
      [tenantId, actorId, token, now.toISOString()]
    );
    return rows.length === 1;
  }

  async reviewTargetPolicy(tenantId: string, sessionId: string, actorId: string, inputId: string) {
    const q = discussionTargetQuery(this.dialect, actorId, tenantId, sessionId, {
      kind: 'review',
      inputId
    });
    const row = (await this.engine.query(q.sql, q.params)).rows[0];
    return row ? Number(row['policy_revision']) : null;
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
      this.dialect,
      tenantId,
      sessionId,
      actorId,
      requestId,
      sourceId,
      agentId,
      revisionId
    );
    const row = (await this.engine.query(q.sql, q.params)).rows[0];
    return row && typeof row['text'] === 'string'
      ? {
          text: row['text'],
          instruction: String(row['instruction']),
          authorId: String(row['actor_id']),
          sourceSeq: Number(row['source_seq']),
          requestSeq: Number(row['request_seq']),
          policyRevision: Number(row['policy_revision'])
        }
      : null;
  }

  async getSubmission(
    tenantId: string,
    actorId: string,
    token: string
  ): Promise<SubmissionStatusView | null> {
    const row = (
      await this.engine.query(
        `SELECT status,reason,session_id,input_id FROM session_submissions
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
    // A new session's id is unknown to a concurrent retry of the same token
    // until commit, so the token is the key of the create path.
    const key = input.sessionId
      ? sessionKey(input.tenantId, input.sessionId)
      : `session-create:${input.tenantId}:${input.actor.type}:${input.actor.id}:${input.submissionToken}`;
    const sessionId = input.sessionId ?? newEntityId();
    return this.decide(key, () => this.acceptOnce(input, sessionId));
  }

  /** Debug inputs of the actor in the workspace, with the run each one started. */
  private async debugSlots(
    input: AcceptSubmissionInput,
    reader: Pick<StorageTransaction, 'query'>
  ) {
    return (
      await reader.query(
        `SELECT i.id,i.status,i.session_id FROM session_inputs i
         JOIN sessions s ON s.id=i.session_id AND s.tenant_id=i.tenant_id
         WHERE i.tenant_id=? AND s.workspace_id=? AND i.actor_id=?
           AND i.debug_agent_id IS NOT NULL AND i.kind IN ('advance','queue')`,
        [input.tenantId, input.workspaceId, input.actor.id]
      )
    ).rows;
  }

  private async acceptOnce(
    input: AcceptSubmissionInput,
    sessionId: string
  ): Promise<AcceptSubmissionResult> {
    const { tenantId } = input;
    const existing = Boolean(input.sessionId);
    const human = input.actor.type === 'human';
    const advancing = ['advance', 'queue'].includes(input.kind);
    const debugAgent = debugAgentOf(input.actor.authorityCeiling);
    const debugQuota = Boolean(debugAgent) && !input.targetRunId && advancing;
    const peerAccess = (input.actor.authorityCeiling as { peerAccess?: SessionPeerBinding } | null)
      ?.peerAccess;

    // Run facts, read before the transaction and held in it.
    const facts: GuardStatement[] = [];
    const debugRuns = new Map<string, RunFact>();
    if (debugQuota)
      for (const slot of await this.debugSlots(input, this.engine)) {
        const slotSession = text(slot['session_id']);
        const slotInput = text(slot['id']);
        const run = await this.runs.inputRun(tenantId, slotSession, slotInput);
        debugRuns.set(slotInput, run);
      }
    const owned =
      existing && !this.adopt && !this.ledger
        ? (await this.runs.ownsExecution(tenantId, sessionId)) ||
          (human &&
            advancing &&
            ((await this.runs.tryAdoptExecution?.(tenantId, sessionId)) ?? false))
        : null;
    const target =
      existing && input.kind === 'steer' && input.targetRunId
        ? await this.runs.targetRun(tenantId, input.targetRunId)
        : null;
    if (target && input.targetRunId)
      facts.push(runFacts.at(tenantId, input.targetRunId, target.status));
    const liveRoot =
      existing && input.kind === 'advance'
        ? await this.runs.liveRootExists(tenantId, sessionId)
        : false;
    if (existing && input.kind === 'advance' && !liveRoot)
      facts.push(runFacts.noLiveRoot(tenantId, sessionId));
    const projectInput = {
      tenantId,
      sessionId,
      userId: human ? input.actor.id : null,
      ...(input.projectId ? { requestedProjectId: input.projectId } : {}),
      newSession: !existing
    };
    const project = this.project
      ? await prepareProjectAdmission(this.engine, this.project, projectInput)
      : null;
    const draftBinding = input.actor.type !== 'service' && (await this.hasDraftBinding());
    const now = input.now.toISOString();

    return this.engine.transact(async (tx) => {
      // The submission row serializes same-token submits.
      await tx.query(
        `INSERT INTO session_submissions
          (tenant_id,actor_id,submission_token,payload_digest,status,created_at)
          VALUES (?,?,?,?,'accepted',?)
          ON CONFLICT (tenant_id,actor_id,submission_token) DO NOTHING`,
        [tenantId, input.actor.id, input.submissionToken, input.payloadDigest, now]
      );
      const submission = (
        await tx.query(
          `UPDATE session_submissions SET status=status
           WHERE tenant_id=? AND actor_id=? AND submission_token=?
           RETURNING payload_digest, CAST(receipt AS TEXT) AS receipt`,
          [tenantId, input.actor.id, input.submissionToken]
        )
      ).rows[0]!;
      const recorded = submission['receipt'] !== null && submission['receipt'] !== undefined;
      if (
        text(submission['payload_digest']) !== input.payloadDigest &&
        !(recorded && input.legacyAcceptedDigests?.includes(text(submission['payload_digest'])))
      )
        throw new Refusal({ outcome: 'submission_conflict' });
      if (recorded) {
        const receipt = json(submission['receipt']) as SubmissionReceipt;
        return {
          outcome: 'replay',
          sessionId: receipt.sessionId,
          inputId: receipt.inputId,
          receipt
        } as const;
      }

      // Queued counts and bytes are bounded across the tenant, apart from
      // execution slots. Replays above spend nothing.
      await tx.lock('input-admission/all');
      const quotaOwner = inputQuotaOwner(input.actor, tenantId);
      const quota = (
        await tx.query(
          `SELECT COUNT(*) AS count, COALESCE(SUM(content_bytes),0) AS bytes,
             COALESCE(SUM(CASE WHEN actor_type=? AND quota_owner=? THEN 1 ELSE 0 END),0) AS owner_count,
             COALESCE(SUM(CASE WHEN actor_type=? AND quota_owner=? THEN content_bytes ELSE 0 END),0) AS owner_bytes
           FROM session_inputs WHERE tenant_id=? AND status IN (${marks(PENDING_STATUSES)})`,
          [
            input.actor.type,
            quotaOwner,
            input.actor.type,
            quotaOwner,
            tenantId,
            ...PENDING_STATUSES
          ]
        )
      ).rows[0]!;
      const content = JSON.stringify(input.content ?? null);
      const incoming = utf8Length(content);
      if (
        num(quota['count']) >= 1000 ||
        num(quota['owner_count']) >= 32 ||
        incoming > 1024 * 1024 ||
        num(quota['bytes']) + incoming > 64 * 1024 * 1024 ||
        num(quota['owner_bytes']) + incoming > 4 * 1024 * 1024
      )
        throw new Refusal({ outcome: 'queue_capacity_exceeded' });

      // Pending debug inputs without a run hold a slot too, so a crash between
      // accept and delivery cannot oversubscribe the quota.
      if (debugQuota) {
        await tx.lock(JSON.stringify(['debug-quota', tenantId, input.workspaceId, input.actor.id]));
        let active = 0;
        for (const slot of await this.debugSlots(input, tx)) {
          const slotInput = text(slot['id']);
          if (!debugRuns.has(slotInput)) throw new RunFactsChanged();
          const run = debugRuns.get(slotInput)!;
          if (
            run
              ? !isTerminalRunStatus(run.status)
              : (DEBUG_SLOT_STATUSES as readonly string[]).includes(text(slot['status']))
          )
            active += 1;
        }
        if (active >= (input.debugRunLimit ?? 2))
          throw new Refusal({ outcome: 'debug_quota_exceeded' });
      }

      // Service actors present deterministic tokens whose idempotency is the
      // submission row above; everyone else consumes the draft credential.
      if (input.actor.type !== 'service') {
        const draft = (
          await tx.query(
            `UPDATE session_drafts SET consumed_at=?
             WHERE tenant_id=? AND actor_id=? AND submission_token=?
               AND consumed_at IS NULL AND expires_at>?
             RETURNING ${draftBinding ? 'CAST(peer_binding AS TEXT)' : 'NULL'} AS peer_binding`,
            [now, tenantId, input.actor.id, input.submissionToken, now]
          )
        ).rows;
        if (
          draft.length !== 1 ||
          canonicalJson(json(draft[0]!['peer_binding'])) !== canonicalJson(peerAccess ?? null)
        )
          throw new Refusal({ outcome: 'draft_invalid' });
      }

      // Counter convention: next_input_seq is the next 1-based seq to allocate,
      // next_event_seq the next 0-based event seq.
      let controlRevision = 0;
      let nextInputSeq = 1;
      let nextEventSeq = 0;
      let dispatchPaused = false;
      let revision = 0;
      let policyRevision = 0;
      let origin: ReturnType<typeof discussionOrigin>;
      if (existing) {
        const owns = ownsExecution(this.engine, 'execution_scope');
        const locked = (
          await tx.query(
            `UPDATE sessions SET revision=revision WHERE id=? AND tenant_id=?
             RETURNING lifecycle,revision,policy_revision,control_revision,next_input_seq,
               next_event_seq,dispatch_paused,stop_epoch,${owns.sql} AS local_execution`,
            [sessionId, tenantId, ...owns.params]
          )
        ).rows[0];
        if (!locked) throw new Refusal({ outcome: 'session_not_found' });
        if (text(locked['lifecycle']) !== 'open')
          throw new Refusal({ outcome: 'session_not_writable' });
        await this.holdRunFacts(tx, facts);
        if (isGoalContinuationActor(input.actor)) {
          const fence = goalAdmissionFence(input.actor);
          const goalRow = fence
            ? await this.heldRow(tx, {
                // JSON columns arrive as their JSON text: each holds an object or null.
                sql: `SELECT id,session_id,tenant_id,revision,status,stop_epoch,next_wake,created_at,
                    quota,continuation_policy,"authorization"
                  FROM session_goals WHERE id=? AND session_id=? AND tenant_id=?`,
                params: [fence.goalId, sessionId, tenantId],
                expectRows: 1
              })
            : undefined;
          const goal = goalAdmissionRecord(goalRow);
          if (goal?.authorization)
            await this.holdOrRefuse(
              tx,
              [
                {
                  sql: `SELECT id FROM session_memberships WHERE session_id=? AND tenant_id=?
                    AND principal_type='human' AND principal_id=? AND status='active'
                    AND role IN ('owner','editor')
                    AND (history_grant OR COALESCE(history_from_input_seq,?)<=?)`,
                  params: [
                    sessionId,
                    tenantId,
                    goal.authorization.principalId,
                    num(locked['next_input_seq']),
                    goal.authorization.sourceInputSeq
                  ],
                  expectRows: 1
                }
              ],
              { outcome: 'goal_state_changed' }
            );
          if (
            !goal?.authorization ||
            !goalAdmissionMatches(input, goal, {
              stopEpoch: num(locked['stop_epoch']),
              policyRevision: num(locked['policy_revision']),
              controlRevision: num(locked['control_revision']),
              dispatchPaused: flag(locked['dispatch_paused'])
            })
          )
            throw new Refusal({ outcome: 'goal_state_changed' });
        }
        // Restored and hidden inputs count, so recovery cannot turn a debug
        // session into a normal one or back.
        const first = (
          await tx.query(
            `SELECT CAST(authority_ceiling AS TEXT) AS authority_ceiling FROM session_inputs
             WHERE session_id=? AND tenant_id=? ORDER BY input_seq ASC LIMIT 1`,
            [sessionId, tenantId]
          )
        ).rows[0];
        if (debugAgentOf(json(first?.['authority_ceiling'])) !== debugAgent)
          throw new Refusal({ outcome: 'permission_denied' });
        dispatchPaused = flag(locked['dispatch_paused']);
        if (human)
          await this.holdOrRefuse(
            tx,
            [
              {
                sql: `SELECT id FROM session_memberships WHERE session_id=? AND tenant_id=?
                  AND principal_type='human' AND principal_id=? AND status='active'
                  AND role IN ('owner','editor')`,
                params: [sessionId, tenantId, input.actor.id],
                expectRows: 1
              }
            ],
            { outcome: 'permission_denied' }
          );
        if (!(owned ?? flag(locked['local_execution']))) {
          // A human submission may move an idle session. Never live work,
          // queued input, a goal, a delegation or an unresolved question.
          const adopted =
            this.adopt &&
            human &&
            advancing &&
            (
              await tx.query(
                `UPDATE sessions SET execution_scope=?
                 WHERE id=? AND tenant_id=?
                   AND NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r.session_id=sessions.id
                     AND r.status IN ('pending','running','canceling'))
                   AND NOT EXISTS (SELECT 1 FROM session_inputs i WHERE i.session_id=sessions.id AND
                     (i.status IN ('queued','accepted','attached') OR (i.status IN ('runtime_received','applied')
                       AND NOT EXISTS (SELECT 1 FROM agent_runs settled WHERE settled.session_id=sessions.id
                         AND settled.id IN (i.claimed_by_run,i.adopted_by_run)
                         AND settled.status IN ('succeeded','failed','canceled')))))
                   AND NOT EXISTS (SELECT 1 FROM session_goals g WHERE g.session_id=sessions.id
                     AND g.status IN ('active','paused'))
                   AND NOT EXISTS (SELECT 1 FROM session_delegations d WHERE d.session_id=sessions.id
                     AND d.state IN ('pending','dispatched'))
                   AND NOT ${blockingQuestionSql('sessions.id', 'sessions.tenant_id')}
                 RETURNING id`,
                [this.engine.executionScope, sessionId, tenantId]
              )
            ).rows.length === 1;
          if (!adopted) throw new Refusal({ outcome: 'execution_service_conflict' });
        }
        revision = num(locked['revision']);
        policyRevision = num(locked['policy_revision']);
        if (
          input.discussionPolicyRevision !== undefined &&
          policyRevision !== input.discussionPolicyRevision
        )
          throw new Refusal({ outcome: 'discussion_audience_changed' });
        controlRevision = num(locked['control_revision']);
        if (input.discussionReference) {
          const reference = discussionTargetQuery(
            this.dialect,
            input.actor.id,
            tenantId,
            sessionId,
            input.discussionReference
          );
          origin = discussionOrigin((await tx.query(reference.sql, reference.params)).rows[0]);
          if (!origin) throw new Refusal({ outcome: 'discussion_reference_changed' });
        }
        nextInputSeq = num(locked['next_input_seq']);
        nextEventSeq = num(locked['next_event_seq']);
      } else {
        await tx.query(
          `INSERT INTO sessions (id,tenant_id,workspace_id,owner_type,owner_id,lifecycle,title,created_at,updated_at)
           VALUES (?,?,?,?,?,'open',?,?,?)`,
          [
            sessionId,
            tenantId,
            input.workspaceId,
            input.actor.type,
            input.actor.id,
            DEFAULT_SESSION_TITLE,
            now,
            now
          ]
        );
        await tx.query(
          `INSERT INTO session_memberships
            (id,session_id,tenant_id,principal_type,principal_id,role,history_grant,status,created_at,updated_at)
            VALUES (?,?,?,?,?,'owner',?,'active',?,?)
            ON CONFLICT (session_id,principal_type,principal_id) DO NOTHING`,
          [newEntityId(), sessionId, tenantId, input.actor.type, input.actor.id, 1, now, now]
        );
      }

      let projectId: string | null = null;
      if (this.project && project) {
        const admitted = await admitProject(tx, this.project, projectInput, project);
        if (!admitted.ok) throw new Refusal({ outcome: 'permission_denied' });
        projectId = admitted.projectId;
      } else if (input.projectId) throw new Refusal({ outcome: 'permission_denied' });

      const resumeOnInput = dispatchPaused && human && advancing;
      if (resumeOnInput) dispatchPaused = false;

      if (input.kind === 'steer') {
        if (dispatchPaused || !input.targetRunId) throw new Refusal({ outcome: 'target_settled' });
        if (!target || target.sessionId !== sessionId || isTerminalRunStatus(target.status))
          throw new Refusal({ outcome: 'target_settled' });
        if (
          input.expectedControlRevision !== undefined &&
          input.expectedControlRevision !== controlRevision
        )
          throw new Refusal({ outcome: 'control_revision_conflict' });
      }

      const source = answerContinuationOf(input.actor, input.content);
      if (source) {
        // The answered question is written first: one answer, one follow-up.
        const answered = await tx.query(
          `UPDATE session_questions SET follow_up_input_id=follow_up_input_id
           WHERE session_id=? AND tenant_id=? AND question_id=? AND status='answered'
             AND follow_up_requested AND answer_effects_pending AND follow_up_input_id IS NULL
             AND answered_at > ? AND (asked_by_run IS NULL OR asked_by_run=?)
           RETURNING question_id`,
          [
            sessionId,
            tenantId,
            source.questionId,
            new Date(input.now.getTime() - 300_000).toISOString(),
            source.runId
          ]
        );
        if (answered.rows.length === 0) throw new Refusal({ outcome: 'permission_denied' });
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
        flag(
          (
            await tx.query(
              `SELECT CASE WHEN ${this.blockingQuestion()} THEN 1 ELSE 0 END AS blocked`,
              [sessionId, tenantId]
            )
          ).rows[0]?.['blocked']
        )
      ) {
        // Only the scheduler's claim delivers an explicitly queued input.
        disposition = 'queued';
        status = 'queued';
      } else {
        const outstanding = (
          await tx.query(
            `SELECT 1 AS outstanding FROM session_inputs WHERE session_id=? AND tenant_id=?
              AND kind IN ('advance','queue') AND (status IN ('accepted','attached')
                OR (status='queued' AND ?=0) OR (?=1 AND status IN ('runtime_received','applied')))
              LIMIT 1`,
            [sessionId, tenantId, source ? 1 : 0, isGoalContinuationActor(input.actor) ? 1 : 0]
          )
        ).rows[0];
        const pendingAnswer =
          !source &&
          (
            await tx.query(
              `SELECT 1 AS pending FROM session_questions WHERE session_id=? AND tenant_id=?
                AND status='answered' AND follow_up_requested AND answer_effects_pending
                AND follow_up_input_id IS NULL LIMIT 1`,
              [sessionId, tenantId]
            )
          ).rows.length > 0;
        if (liveRoot || outstanding || pendingAnswer) {
          disposition = 'queued';
          status = 'queued';
        } else {
          disposition = 'scheduled';
          status = 'accepted';
        }
      }

      // Decided under the admission lock, after receipt replay and before creating input.
      if (isGoalContinuationActor(input.actor) && disposition !== 'scheduled')
        throw new Refusal({ outcome: 'session_busy' });
      if (
        !planReviewMatches(
          input.reviewedPlan,
          { nextInputSeq, revision, controlRevision, policyRevision },
          projectId,
          disposition
        )
      )
        throw new Refusal({ outcome: 'plan_review_stale' });
      if (peerAccess) {
        if (peerAccess.sessionId !== sessionId)
          throw new Error('peer_session_authorization_revoked');
        await this.guardPeer(tx, peerAccess, 'input.submit');
      }

      const inputId = newEntityId();
      if (resumeOnInput) {
        controlRevision += 1;
        await tx.query(
          'UPDATE sessions SET dispatch_paused=?,stop_epoch=stop_epoch+1,control_revision=? WHERE id=? AND tenant_id=?',
          [0, controlRevision, sessionId, tenantId]
        );
        await tx.query(
          `INSERT INTO session_events (session_id,seq,event_id,schema_version,source_kind,source_id,
             source_event_id,actor_type,actor_id,type,payload,occurred_at)
           VALUES (?,?,?,1,'session',?,?,?,?,'control.acknowledged',?,?)`,
          [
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
            now
          ]
        );
      }
      const inputSeq = nextInputSeq;
      const eventSeq = nextEventSeq;
      await tx.query(
        `INSERT INTO session_inputs
          (id,session_id,tenant_id,input_seq,actor_type,actor_id,authority_ceiling,kind,target_run_id,
           expected_control_revision,content,content_bytes,attachment_version_ids,status,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          inputId,
          sessionId,
          tenantId,
          inputSeq,
          input.actor.type,
          input.actor.id,
          JSON.stringify(planningCeiling(input.actor.authorityCeiling, projectId)),
          input.kind,
          input.targetRunId ?? null,
          input.expectedControlRevision ?? null,
          content,
          incoming,
          JSON.stringify(input.attachmentVersionIds ?? []),
          status,
          now,
          now
        ]
      );
      if (source)
        await tx.query(
          'UPDATE session_questions SET follow_up_input_id=? WHERE session_id=? AND tenant_id=? AND question_id=?',
          [inputId, sessionId, tenantId, source.questionId]
        );
      await tx.query(
        `INSERT INTO session_events (session_id,seq,event_id,schema_version,source_kind,source_id,
           source_event_id,actor_type,actor_id,type,item_id,payload,occurred_at)
         VALUES (?,?,?,1,'session',?,?,?,?,'input.accepted',?,?,?)`,
        [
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
            ...(input.actor.type === 'human' && input.actor.senderDevice
              ? { senderDevice: input.actor.senderDevice }
              : {}),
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
            ...(input.handoffOrigin
              ? { origin: 'keebot-handoff', sourceSessionId: input.handoffOrigin.sourceSessionId }
              : {}),
            // A bounded display excerpt; the input row stays the authority.
            ...inputExcerptOf(input.content)
          }),
          now
        ]
      );
      await tx.query(
        'UPDATE sessions SET next_input_seq=?,next_event_seq=?,updated_at=? WHERE id=? AND tenant_id=?',
        [inputSeq + 1, eventSeq + 1, now, sessionId, tenantId]
      );
      const receipt: SubmissionReceipt = {
        sessionId,
        inputId,
        inputSeq,
        disposition,
        eventSeq,
        controlRevision
      };
      await tx.query(
        `UPDATE session_submissions SET session_id=?,input_id=?,receipt=?
         WHERE tenant_id=? AND actor_id=? AND submission_token=?`,
        [
          sessionId,
          inputId,
          JSON.stringify(receipt),
          tenantId,
          input.actor.id,
          input.submissionToken
        ]
      );
      return { outcome: 'accepted', ...receipt, createdAt: input.now } as const;
    });
  }

  // ---- Input reads and evidence ------------------------------------------------------

  async getInput(
    scope: { tenantId: string },
    sessionId: string,
    inputId: string
  ): Promise<SessionInputRecord | null> {
    const row = (
      await this.engine.query(
        `SELECT ${RECORD_COLUMNS} FROM session_inputs WHERE id=? AND session_id=? AND tenant_id=?`,
        [inputId, sessionId, scope.tenantId]
      )
    ).rows[0];
    return row ? mapInput(row) : null;
  }

  async getDeliveryInput(
    scope: { tenantId: string },
    sessionId: string,
    inputId: string
  ): Promise<SessionInputRecord | null> {
    const row = (
      await this.engine.query(
        `SELECT ${INPUT_COLUMNS},queue_position,${DELIVERY_COLUMNS}
         FROM session_inputs WHERE id=? AND session_id=? AND tenant_id=?`,
        [inputId, sessionId, scope.tenantId],
        'session.deliveryInput'
      )
    ).rows[0];
    if (!row) return null;
    return {
      ...mapInput(row, 'none'),
      authorityCeiling: Object.fromEntries(
        DELIVERY_KEYS.filter((key) => row[key] != null).map((key) => [key, json(row[key])])
      )
    };
  }

  /** Timeline display only. Admission and execution require the complete stored ceiling. */
  async getSessionItemInput(
    scope: { tenantId: string },
    sessionId: string,
    inputId: string
  ): Promise<SessionInputRecord | null> {
    const row = (
      await this.engine.query(
        `SELECT ${INPUT_COLUMNS},queue_position,${ITEM_CEILING_COLUMNS},
                CASE WHEN authority_ceiling <> 'null' THEN 1 ELSE 0 END AS has_ceiling
         FROM session_inputs WHERE id=? AND session_id=? AND tenant_id=?`,
        [inputId, sessionId, scope.tenantId]
      )
    ).rows[0];
    if (!row) return null;
    return {
      ...mapInput(row, 'none'),
      authorityCeiling: flag(row['has_ceiling'])
        ? Object.fromEntries(
            ITEM_CEILING_KEYS.filter((key) => row[key] != null).map((key) => [key, json(row[key])])
          )
        : null
    };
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
    // Inputs a conversation restore removed stay hidden.
    const restored = (
      await this.engine.query(
        `SELECT CAST(payload AS TEXT) AS payload FROM session_events
         WHERE session_id=? AND type='session.conversation_restored' ORDER BY seq DESC LIMIT 1`,
        [sessionId]
      )
    ).rows[0];
    const ranges = ((json(restored?.['payload']) as { recovery?: { ranges?: unknown } } | null)
      ?.recovery?.ranges ?? []) as unknown[];
    const hidden = (Array.isArray(ranges) ? ranges : []).flatMap((range) => {
      const from = (range as { fromInputSeq?: unknown } | null)?.fromInputSeq;
      const through = (range as { throughInputSeq?: unknown } | null)?.throughInputSeq;
      return typeof from === 'number' &&
        typeof through === 'number' &&
        Number.isFinite(from) &&
        Number.isFinite(through)
        ? [[from, through] as const]
        : [];
    });
    const rows = (
      await this.engine.query(
        `SELECT ${INPUT_COLUMNS},${inputCeilingColumns(ceiling)} FROM session_inputs
         WHERE session_id=? AND tenant_id=? AND input_seq>?
           ${hidden.map(() => 'AND NOT (input_seq >= ? AND input_seq <= ?)').join(' ')}
           AND (?=0 OR status IN ('queued','accepted','attached','runtime_received','applied'))
           AND (CAST(? AS INTEGER) IS NULL OR NOT EXISTS (SELECT 1 FROM session_items i
             WHERE i.session_id=? AND i.tenant_id=? AND i.id='input:' || session_inputs.id
               AND i.through_seq <= ?))
         ${options?.historyFromInputSeq ? discussionHistoryFence('?') : ''}
         ORDER BY input_seq ASC LIMIT ?`,
        [
          sessionId,
          scope.tenantId,
          Math.max(options?.afterSeq ?? 0, (options?.historyFromInputSeq ?? 0) - 1),
          ...hidden.flat(),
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
    const changed = await this.engine.query(
      `UPDATE session_inputs SET status='withdrawn',updated_at=?
       WHERE id=? AND session_id=? AND tenant_id=? AND status='queued' RETURNING id`,
      [now.toISOString(), inputId, sessionId, scope.tenantId]
    );
    if (changed.rows.length === 1) return 'withdrawn';
    const exists = await this.engine.query(
      'SELECT id FROM session_inputs WHERE id=? AND session_id=? AND tenant_id=?',
      [inputId, sessionId, scope.tenantId]
    );
    return exists.rows.length === 1 ? 'not_queued' : 'not_found';
  }

  async releaseQueuedInput(
    scope: { tenantId: string },
    sessionId: string,
    inputId: string,
    now: Date
  ): Promise<boolean> {
    return this.decide(sessionKey(scope.tenantId, sessionId), () =>
      this.engine.transact(async (tx) => {
        // The session row serializes this with claims.
        await tx.query('UPDATE sessions SET revision=revision WHERE id=? AND tenant_id=?', [
          sessionId,
          scope.tenantId
        ]);
        const row = (
          await tx.query(
            `UPDATE session_inputs SET status=status
             WHERE id=? AND session_id=? AND tenant_id=? AND status='queued'
             RETURNING queue_position, CAST(claim AS TEXT) AS claim`,
            [inputId, sessionId, scope.tenantId]
          )
        ).rows[0];
        if (!row || (row['claim'] !== null && row['claim'] !== undefined)) return false;
        // Ahead of everything queued, including an earlier release.
        if (num(row['queue_position']) < 0) return true;
        const lowest = (
          await tx.query(
            `SELECT MIN(COALESCE(queue_position,0)) AS lowest FROM session_inputs
             WHERE session_id=? AND tenant_id=? AND status='queued'`,
            [sessionId, scope.tenantId]
          )
        ).rows[0];
        const changed = await tx.query(
          `UPDATE session_inputs SET queue_position=?,updated_at=?
           WHERE id=? AND session_id=? AND tenant_id=? AND status='queued' RETURNING id`,
          [
            Math.min(num(lowest?.['lowest']), 0) - 1,
            now.toISOString(),
            inputId,
            sessionId,
            scope.tenantId
          ]
        );
        return changed.rows.length === 1;
      })
    );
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
    const requeue = step === 'queued';
    const claim = detail.claim === undefined ? null : JSON.stringify(detail.claim);
    const result = await this.engine.query(
      `UPDATE session_inputs SET status=?,
         ${requeue ? "claim=NULL,kind='queue',target_run_id=NULL" : 'claim=COALESCE(?,claim)'},
         blocked_reason=COALESCE(?,blocked_reason), updated_at=?
       WHERE id=? AND session_id=? AND tenant_id=? AND status IN (${marks(allowed[step])})
       RETURNING id`,
      [
        step,
        ...(requeue ? [] : [claim]),
        detail.blockedReason ?? null,
        now.toISOString(),
        inputId,
        sessionId,
        scope.tenantId,
        ...allowed[step]
      ]
    );
    return result.rows.length === 1;
  }

  async claimNextQueued(
    scope: { tenantId: string },
    sessionId: string,
    claimedByRun: string,
    requestRef: string,
    now: Date
  ): Promise<ClaimQueuedInput | null> {
    const { tenantId } = scope;
    return this.decide(sessionKey(tenantId, sessionId), async () => {
      const owned =
        this.adopt || this.ledger ? null : await this.runs.ownsExecution(tenantId, sessionId);
      if (owned === false) return null;
      if (await this.runs.liveRootExists(tenantId, sessionId)) return null;
      return this.engine.transact(async (tx) => {
        const owns = ownsExecution(this.engine, 'execution_scope');
        const session = (
          await tx.query(
            `UPDATE sessions SET revision=revision WHERE id=? AND tenant_id=?
             RETURNING lifecycle,dispatch_paused,${owns.sql} AS local_execution`,
            [sessionId, tenantId, ...owns.params]
          )
        ).rows[0];
        if (!session || text(session['lifecycle']) !== 'open') return null;
        if (owned === null && !flag(session['local_execution'])) return null;
        await this.holdRunFacts(tx, [runFacts.noLiveRoot(tenantId, sessionId)]);
        if (flag(session['dispatch_paused'])) {
          // A held queue releases a message the user sent now, and only that one.
          const promoted = (
            await tx.query(
              `SELECT 1 AS promoted FROM session_inputs WHERE session_id=? AND tenant_id=?
                AND status='queued' AND queue_position < 0 LIMIT 1`,
              [sessionId, tenantId]
            )
          ).rows[0];
          if (!promoted) return null;
        }
        const blocked = (
          await tx.query(
            `SELECT CASE WHEN ${this.blockingQuestion()} THEN 1 ELSE 0 END AS blocked`,
            [sessionId, tenantId]
          )
        ).rows[0];
        if (flag(blocked?.['blocked'])) return null;
        const outstanding = (
          await tx.query(
            `SELECT 1 AS outstanding FROM session_inputs WHERE session_id=? AND tenant_id=?
              AND kind IN ('advance','queue') AND status IN ('accepted','attached') LIMIT 1`,
            [sessionId, tenantId]
          )
        ).rows[0];
        if (outstanding) return null;
        const pendingAnswered =
          (
            await tx.query(
              `SELECT 1 AS pending FROM session_questions WHERE session_id=? AND tenant_id=?
                AND status='answered' AND follow_up_requested AND answer_effects_pending
                AND follow_up_input_id IS NULL LIMIT 1`,
              [sessionId, tenantId]
            )
          ).rows.length > 0;
        const answer = `(i.actor_type='service' AND i.actor_id='delegation'
          AND i.continuation_run_id IS NOT NULL AND EXISTS (SELECT 1 FROM session_questions q
            WHERE q.session_id=i.session_id AND q.tenant_id=i.tenant_id
              AND q.question_id=i.answer_question_id AND q.status='answered' AND q.follow_up_requested
              AND (q.asked_by_run IS NULL OR q.asked_by_run=i.continuation_run_id)))`;
        const candidate = (
          await tx.query(
            `SELECT ${recordColumns('i.')} FROM session_inputs i
             WHERE i.session_id=? AND i.tenant_id=? AND i.status='queued'
               AND (COALESCE(i.queue_position,0) < 0 OR ${answer} OR ?=0)
             ORDER BY CASE WHEN ${answer} THEN 0 ELSE 1 END,
               CASE WHEN COALESCE(i.queue_position,0) < 0 THEN 0 ELSE 1 END,
               CASE WHEN i.queue_position IS NULL THEN 1 ELSE 0 END, i.queue_position, i.input_seq
             LIMIT 1`,
            [sessionId, tenantId, pendingAnswered ? 1 : 0]
          )
        ).rows[0];
        if (!candidate) return null;
        const queued = mapInput(candidate);
        if (!deliveryRetryReady(queued.blockedReason, queued.updatedAt, now)) return null;
        const claim = { claimedByRun, requestRef, claimedAt: now.toISOString() };
        const changed = await tx.query(
          `UPDATE session_inputs SET status='attached',claim=?,updated_at=?
           WHERE id=? AND session_id=? AND tenant_id=? AND status='queued'
           RETURNING ${RECORD_COLUMNS}`,
          [JSON.stringify(claim), now.toISOString(), queued.id, sessionId, tenantId]
        );
        const row = changed.rows[0];
        return row ? { input: mapInput(row), claim } : null;
      });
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
    if (!this.adopt) return this.runs.ownsExecution(scope.tenantId, sessionId);
    const owns = ownsExecution(this.engine, 'execution_scope');
    const { rows } = await this.engine.query(
      `SELECT id FROM sessions WHERE id=? AND tenant_id=? AND ${owns.sql}`,
      [sessionId, scope.tenantId, ...owns.params]
    );
    return rows.length === 1;
  }

  async requeueIfUnclaimed(
    scope: { tenantId: string },
    sessionId: string,
    inputId: string,
    now: Date,
    failureReason?: string
  ): Promise<boolean> {
    const { tenantId } = scope;
    return this.decide(sessionKey(tenantId, sessionId), async () => {
      const run = await this.runs.inputRun(tenantId, sessionId, inputId);
      if (run) return false;
      return this.engine.transact(async (tx) => {
        await tx.query('UPDATE sessions SET revision=revision WHERE id=? AND tenant_id=?', [
          sessionId,
          tenantId
        ]);
        await this.holdRunFacts(tx, [runFacts.inputRun(tenantId, sessionId, inputId, null)]);
        const previous = (
          await tx.query(
            `UPDATE session_inputs SET status=status WHERE id=? AND session_id=? AND tenant_id=?
             RETURNING blocked_reason`,
            [inputId, sessionId, tenantId]
          )
        ).rows[0];
        const failure = failureReason
          ? deliveryFailureEvidence(
              (previous?.['blocked_reason'] as string | null | undefined) ?? null,
              failureReason
            )
          : undefined;
        const changed = await tx.query(
          `UPDATE session_inputs SET status=?,blocked_reason=COALESCE(?,blocked_reason),claim=NULL,updated_at=?
           WHERE id=? AND session_id=? AND tenant_id=?
             AND kind IN ('advance','queue') AND status IN ('accepted','attached') RETURNING id`,
          [
            failure?.status ?? 'queued',
            failure?.blockedReason ?? null,
            now.toISOString(),
            inputId,
            sessionId,
            tenantId
          ]
        );
        return changed.rows.length === 1;
      });
    });
  }

  async scanSessionsNeedingAdvance(
    limit: number,
    afterSessionId?: string
  ): Promise<readonly { sessionId: string; tenantId: string }[]> {
    // Over-inclusion is only work: the advance step re-derives every fact.
    const live = [...((await this.runs.scanLiveSessionIds?.(afterSessionId ?? '', limit)) ?? [])];
    const owns = ownsExecution(this.engine, 'scan.execution_scope');
    const delegations = await this.hasDelegations();
    const { rows } = await this.engine.query(
      `SELECT scan.id AS session_id, scan.tenant_id FROM sessions scan
       WHERE ${owns.sql} AND scan.id > ? AND (
         (scan.lifecycle='open' AND scan.main_run_id IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM session_events e WHERE e.session_id=scan.id
             AND e.event_id='run:' || scan.main_run_id || ':settled' AND e.type='run.settled'))
         OR EXISTS (SELECT 1 FROM session_controls c WHERE c.session_id=scan.id AND c.tenant_id=scan.tenant_id
           AND c.intent IS NOT NULL AND c.result IS NOT NULL AND c.settled_at IS NULL)
         ${
           delegations
             ? `OR EXISTS (SELECT 1 FROM session_delegations d WHERE d.session_id=scan.id AND d.tenant_id=scan.tenant_id
           AND NOT EXISTS (SELECT 1 FROM session_events e WHERE e.session_id=scan.id
             AND e.type='delegation.updated' AND e.delegation_id=d.id AND e.occurred_at>=d.updated_at))`
             : ''
         }
         ${live.length ? `OR scan.id IN (${marks(live)})` : ''}
         OR EXISTS (SELECT 1 FROM session_inputs i WHERE i.session_id=scan.id AND i.tenant_id=scan.tenant_id
           ${this.ignoreAttachedNotes ? "AND NOT (i.status='attached' AND i.kind='context')" : ''}
           AND (i.status IN ('runtime_received','applied')
             OR (i.status='accepted' AND i.claim IS NULL)
             OR ((NOT scan.dispatch_paused OR i.queue_position < 0)
               AND (i.status IN ('accepted','attached')
                 OR (i.status='queued' AND NOT ${blockingQuestionOf(this.ledger)})))))
       )
       ORDER BY scan.id LIMIT ?`,
      [...owns.params, afterSessionId ?? '', ...live, limit]
    );
    return rows.map((row) => ({
      sessionId: text(row['session_id']),
      tenantId: text(row['tenant_id'])
    }));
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
    const inserted = await this.engine.query(
      `INSERT INTO session_controls (control_token,session_id,tenant_id,actor_type,actor_id,action,
         expected_control_revision,created_at)
       VALUES (?,?,?,?,?,?,?,?) ON CONFLICT (control_token) DO NOTHING RETURNING control_token`,
      [
        input.controlToken,
        input.sessionId,
        input.tenantId,
        input.actorType,
        input.actorId,
        input.action,
        input.expectedControlRevision,
        input.now.toISOString()
      ]
    );
    if (inserted.rows.length === 1) return { outcome: 'recorded' };
    const existing = (
      await this.engine.query(
        `SELECT CAST(result AS TEXT) AS result FROM session_controls WHERE control_token=?
          AND tenant_id=? AND session_id=? AND actor_type=? AND actor_id=? AND action=?`,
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
    const result = json(existing['result']) as { outcome: string; runId: string | null } | null;
    return { outcome: 'duplicate', result: result ?? { outcome: 'unknown', runId: null } };
  }

  async settleControl(
    tenantId: string,
    controlToken: string,
    outcome: 'acknowledged' | 'target_settled' | 'control_revision_conflict' | 'rejected',
    result: { outcome: string; runId: string | null },
    now: Date
  ): Promise<void> {
    await this.engine.query(
      `UPDATE session_controls SET outcome=?,result=?,settled_at=?
       WHERE control_token=? AND tenant_id=?`,
      [outcome, JSON.stringify(result), now.toISOString(), controlToken, tenantId]
    );
  }
}

/** The blocking rule over the scanned session `scan`. */
function blockingQuestionOf(ledger: boolean): string {
  return ledger
    ? blockingQuestionSql('scan.id', 'scan.tenant_id')
    : `EXISTS (SELECT 1 FROM session_questions bq WHERE bq.session_id=scan.id AND bq.tenant_id=scan.tenant_id
        AND (bq.status='asked' OR (bq.status='answered' AND bq.follow_up_requested
          AND bq.answer_effects_pending AND bq.follow_up_input_id IS NULL)))`;
}
