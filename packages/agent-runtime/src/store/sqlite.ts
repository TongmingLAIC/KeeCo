import {
  withConnectionRequestQuery,
  preparedConnectionRequestSnapshot,
  nativeConnectionChoiceSnapshot,
  type ConnectionRequestRow,
  type PreparedConnectionRequestObservation,
  type NativeConnectionChoice,
  admitConnectionResponse,
  connectionResponseStatements,
  type RespondConnectionRequestInput,
  connectionPreparationQuery,
  admitConnectionRequest,
  toConnectionRequest,
  type RecordConnectionRequestInput,
  type RunConnectionRequestRecord,
  type ConnectionPreparationRow
} from '../connection-request.js';
import {
  nativeToolDispatchQuery,
  nativeToolDispatchSnapshot,
  type NativeToolDispatchRow
} from '../native-tool-dispatch.js';
import { applyDomainMigrations } from '@keeco/storage/driver';
import { buildExecutionBinding, isBindingIntact } from '../execution/binding.js';
import {
  RUN_CONNECTION_REQUEST_SCHEMA_SQL,
  RUN_CONNECTION_SCHEMA_SQL,
  RUN_CONNECTION_PROTOCOL_SCHEMA_SQL
} from './run-connection-schema.js';
import {
  nativeRunConnectionAdmission,
  nativeRunConnectionFence,
  runConnectionAdmission,
  runConnectionFence,
  type BindRunConnectionInput,
  type RunConnectionSelection
} from '../run-connection-binding.js';
import { authorizeMeetingResearch } from './meeting-research-authorization.js';
import { releasedRunSql } from './queue-position.js';
import {
  readRemoteRunContinuation,
  sealRemoteRunContinuation,
  type SealRemoteRunContinuationInput
} from '../remote-continuation.js';
import type { SqliteStatement, SqliteValue } from '@keeco/storage';
// Node-free portable port (the Node transport stays the desktop authority):
// structural typing is what lets a mobile/restricted host inject its own
// driver — see the seam types below (M2 injection, A05 request 2026-10-18).
import type { SqliteDriverPort } from '@keeco/storage/driver';
import {
  modelInputTransition,
  claimModelInput,
  modelInputDeadlineMs,
  type ModelInputTransition
} from '../model-input-recovery.js';
import type {
  RunWorkingSnapshot,
  NativeWorkingInputFact,
  WorkingCallFact,
  WorkingRunIdentity
} from '../task-working-state.js';
import { nativeWorkingInputAdoption, workingRunIdentity } from '../task-working-state.js';
import {
  legacyToolEvidence,
  nativeFailureInfo,
  nativeToolEvidence,
  type RunToolEvidence
} from '../tool-evidence.js';
import { runHistorySource, type RunHistorySource } from '../context-evidence.js';
import { GRAPH_DRIVER_VERSION } from '../graph/driver-state.js';
import { graphDeadlineAfterApproval } from '../graph/deadline.js';
import {
  allowedToolEffectsForMode,
  type ExecutionCommand,
  type ExecutionReceipt
} from '@keeco/contracts';
import { PeerTaskLimitsSchema } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import {
  checkAttemptBudget,
  checkCallBudget,
  planChildBudget,
  runDeadlineExceeded,
  runDeadlineAt,
  isTerminalRun
} from '../domain/state.js';
import type {
  AttemptRecord,
  CallRecord,
  CheckpointRecord,
  ChildBudgetReservation,
  ExecutionKind,
  RunFailureCode,
  RunRecord,
  TaskRecord
} from '../domain/state.js';
import {
  createCallApproval,
  decideCallApproval,
  checkApprovalModeChange,
  reconcileCallApproval,
  recheckUnstartedCallApproval,
  shouldRecheckCallApproval,
  MODE_CHANGE_APPROVER,
  type ApprovalModeChange,
  type ApprovalModeChangeResult,
  type ApprovalDecisionInput,
  type ApprovalDecisionResult
} from '../domain/approval.js';
import {
  assertTransition,
  driverCommitBudgetExceeded,
  driverCommitRefusal,
  RunCompositionAdmissionError,
  SessionRunAdmissionError
} from './port.js';
import type {
  ApplyReceiptResult,
  CancelResult,
  CreateCallInput,
  CreateCallResult,
  CommitDriverInput,
  CommitDriverResult,
  DispatchClaim,
  DriverPatch,
  EventsPage,
  ExtendRunBudgetResult,
  RecoveryAction,
  RewindResult,
  RunEventRow,
  RunScope,
  RunStore,
  SubmitOutcome,
  SubmitRunInput
} from './port.js';
import type {
  SessionRunRevalidation,
  SqliteSessionLedgerQueries
} from './sqlite-session-ledger.js';
import { RUN_STORE_SCHEMA_VERSION, runStoreMigrateStatements } from './sqlite-schema.js';

type RunRow = {
  id: string;
  tenant_id: string;
  workspace_id: string;
  authority: string;
  idempotency_key: string;
  idempotency_digest: string;
  binding: string | null;
  composition_publication_id: string | null;
  composition_generation: number | null;
  composition_scope: string | null;
  execution_kind: string | null;
  execution_scope: string | null;
  status: RunRecord['status'];
  input: string;
  approval_policy: string | null;
  output: string | null;
  failure: string | null;
  budget: string;
  usage: string;
  lease_generation: number;
  barrier: string;
  driver_state: string;
  driver_version: number;
  session_id: string | null;
  parent_run_id: string | null;
  run_role: string | null;
  session_stop_epoch: number | null;
  sealed_strategy: string | null;
  created_at: string;
  updated_at: string;
};

type CallRow = {
  id: string;
  run_id: string;
  task_id: string;
  kind: string;
  status: string;
  capability_id: string;
  capability_version: string;
  input: string;
  idempotency_key: string;
  generation: number;
  attempt_count: number;
  side_effect: string;
  deadline_at: string | null;
  result: string | null;
  error: string | null;
  approval: string | null;
  created_at: string;
  updated_at: string;
};

type AttemptRow = {
  id: string;
  call_id: string;
  run_id: string;
  generation: number;
  target_id: string;
  status: string;
  lease_expires_at: string;
  dispatched_at: string;
  settled_at: string | null;
  receipt: string | null;
};

type CheckpointRow = {
  id: string;
  run_id: string;
  generation: number;
  state: string;
  reason: string;
  created_at: string;
};

type EventRow = {
  run_id: string;
  event_seq: number;
  event_id: string;
  type: string;
  occurred_at: string;
  payload: string;
};

const iso = (value: Date): string => value.toISOString();
const json = (value: unknown): string => JSON.stringify(value);
const parse = <T>(text: string | null): T | null =>
  text === null ? null : (JSON.parse(text) as T);

function readSteers(value: unknown): { inputId: string; text: string }[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error('Invalid stored steer list');
  return value.map((entry: unknown) => {
    if (
      !entry ||
      typeof entry !== 'object' ||
      !('inputId' in entry) ||
      typeof entry.inputId !== 'string' ||
      !('text' in entry) ||
      typeof entry.text !== 'string'
    )
      throw new Error('Invalid stored steer');
    return { inputId: entry.inputId, text: entry.text };
  });
}

const num = (value: number | null): number => (value === null ? 0 : Number(value));

/** P09: NULL reads as 'legacy'; any other value passes through verbatim. */
const decodeExecutionKind = (value: string | null): ExecutionKind =>
  value === null || value === 'legacy' ? 'legacy' : value;

const toRun = (row: RunRow): RunRecord => ({
  id: row.id,
  tenantId: row.tenant_id,
  workspaceId: row.workspace_id,
  idempotencyKey: row.idempotency_key,
  idempotencyDigest: row.idempotency_digest,
  binding: parse(row.binding),
  composition:
    row.composition_generation === null
      ? null
      : {
          publicationId: row.composition_publication_id,
          generation: num(row.composition_generation)
        },
  executionKind: decodeExecutionKind(row.execution_kind),
  authority: row.authority,
  status: row.status,
  input: JSON.parse(row.input),
  approvalPolicy: parse(row.approval_policy),
  output: row.output,
  failure: parse(row.failure),
  budget: JSON.parse(row.budget),
  usage: JSON.parse(row.usage),
  leaseGeneration: num(row.lease_generation),
  barrier: JSON.parse(row.barrier),
  driverState: JSON.parse(row.driver_state),
  driverVersion: num(row.driver_version),
  ...(row.session_id !== null
    ? {
        sessionId: row.session_id,
        parentRunId: row.parent_run_id,
        ...(row.run_role === null
          ? {}
          : { runRole: row.run_role as NonNullable<RunRecord['runRole']> }),
        sessionStopEpoch: row.session_stop_epoch === null ? null : num(row.session_stop_epoch),
        sealedStrategy: row.sealed_strategy
      }
    : {}),
  createdAt: new Date(row.created_at),
  updatedAt: new Date(row.updated_at)
});

const toCall = (row: CallRow): CallRecord => ({
  approval: parse(row.approval),
  id: row.id,
  runId: row.run_id,
  taskId: row.task_id,
  kind: row.kind as CallRecord['kind'],
  status: row.status as CallRecord['status'],
  capabilityId: row.capability_id,
  capabilityVersion: row.capability_version,
  input: JSON.parse(row.input),
  idempotencyKey: row.idempotency_key,
  generation: num(row.generation),
  attemptCount: row.attempt_count,
  sideEffect: row.side_effect as CallRecord['sideEffect'],
  deadlineAt: row.deadline_at === null ? null : new Date(row.deadline_at),
  result: parse(row.result),
  error: parse(row.error),
  createdAt: new Date(row.created_at),
  updatedAt: new Date(row.updated_at)
});

const toAttempt = (row: AttemptRow): AttemptRecord => ({
  id: row.id,
  callId: row.call_id,
  runId: row.run_id,
  generation: num(row.generation),
  targetId: row.target_id,
  status: row.status as AttemptRecord['status'],
  leaseExpiresAt: new Date(row.lease_expires_at),
  dispatchedAt: new Date(row.dispatched_at),
  settledAt: row.settled_at === null ? null : new Date(row.settled_at),
  receipt: parse(row.receipt)
});

const toCheckpoint = (row: CheckpointRow): CheckpointRecord => ({
  id: row.id,
  runId: row.run_id,
  generation: num(row.generation),
  state: JSON.parse(row.state),
  reason: row.reason,
  createdAt: new Date(row.created_at)
});

const toEvent = (row: EventRow): RunEventRow => ({
  runId: row.run_id,
  eventSeq: num(row.event_seq),
  eventId: row.event_id,
  type: row.type,
  occurredAt: new Date(row.occurred_at),
  payload: JSON.parse(row.payload)
});

const isCasFailure = (error: unknown): boolean =>
  error instanceof Error && error.message.includes('sqlite_compare_and_swap_failed');

/** Local default scope only: keeco_owns_execution(x) ≡ x IS NULL on this owner. */
const OWNS_EXECUTION = 'execution_scope IS NULL';
/** F02.1/F02.2 durable bridge exclusion — identical to the PG store's SQL. */
const bridgeExclusion = (alias: string): string =>
  `AND (${alias}execution_kind IS NULL OR ${alias}execution_kind = 'legacy')
   AND NOT EXISTS (SELECT 1 FROM agent_session_mappings brm WHERE brm.run_id = ${alias}id)`;

/**
 * Structural owner-database face this store's instances require:
 * query/transaction/coordinate only (verified method-by-method — every other
 * SqliteDatabase member is unused below). The concrete Node transport
 * (`SqliteDatabase`) has private members and is therefore NOMINAL in TS, which
 * blocked structurally equivalent drivers from other hosts; accepting this Pick
 * instead lets a mobile/restricted-device composition root inject any
 * `SqliteDriverPort` implementation (A02's MobileSqliteDriver, the desktop
 * SqliteDatabase — both satisfy it structurally with zero call-site changes).
 */
export type SqliteStoreDatabase = Pick<SqliteDriverPort, 'query' | 'transaction' | 'coordinate'>;

/**
 * The schema-phase face: `SqliteRunStore.open()` migrates the agent-runtime
 * domain before constructing, so the factory additionally requires `migrate`.
 * Hosts that pre-apply schema at their composition root can construct
 * directly with {@link SqliteStoreDatabase} instead.
 */
export type SqliteStoreSchemaDatabase = Pick<
  SqliteDriverPort,
  'query' | 'transaction' | 'coordinate' | 'migrate'
>;

/**
 * SQLite RunStore: the local single-owner ledger for the personal runtime.
 *
 * Concurrency model — PG holds row locks inside callback transactions; the
 * SQLite owner forbids those. Equivalence here rests on two layers:
 *
 * 1. `database.coordinate('agent-run:<id>', …)` serializes every ledger writer
 *    for one run inside the single owner process (the OS file lock excludes
 *    other processes entirely), replacing `loadRunForUpdate`'s row lock.
 * 2. Write transactions still re-verify their base with value-CAS guards
 *    (`… WHERE driver_version = ?` / `AND usage = ?` + `expectRows: 1`), so a
 *    missed await-point interleave rolls the whole batch back instead of
 *    silently overwriting; CAS failures map to the PG refusal outcomes.
 */
export class SqliteRunStore implements RunStore {
  private submissionStarted = false;

  constructor(
    private readonly database: SqliteStoreDatabase,
    private compositionAdmission?:
      | {
          scope: string;
          localPublicationId: null;
          scopeFor?: (tenantId: string, workspaceId: string) => string;
          owner?: never;
        }
      | {
          scope: string;
          localPublicationId: string;
          scopeFor: (tenantId: string, workspaceId: string) => string;
          owner?: { ownerId: string; fence: number; role?: 'api' | 'worker' };
        },
    private readonly sessions?: SqliteSessionLedgerQueries
  ) {
    if (
      compositionAdmission?.localPublicationId !== null &&
      compositionAdmission?.localPublicationId !== undefined &&
      (!compositionAdmission.scope.trim() || !compositionAdmission.scopeFor)
    )
      throw new Error('Published RunStore requires an exact scope resolver');
  }

  /** Create the store after ensuring this owner file carries the schema. */
  static async open(
    database: SqliteStoreSchemaDatabase,
    options: {
      composition?: ConstructorParameters<typeof SqliteRunStore>[1];
      sessions?: SqliteSessionLedgerQueries;
    } = {}
  ): Promise<SqliteRunStore> {
    await database.coordinate('agent-runtime:initialize', async () => {
      await applyDomainMigrations(database, 'agent-runtime', [
        { version: RUN_STORE_SCHEMA_VERSION, statements: runStoreMigrateStatements() },
        { version: 2, statements: [{ sql: RUN_CONNECTION_SCHEMA_SQL, script: true }] },
        { version: 3, statements: [{ sql: RUN_CONNECTION_PROTOCOL_SCHEMA_SQL, script: true }] },
        { version: 4, statements: [{ sql: RUN_CONNECTION_REQUEST_SCHEMA_SQL, script: true }] },
        {
          version: 5,
          statements: [
            {
              sql: 'CREATE INDEX IF NOT EXISTS agent_runs_parent_idx ON agent_runs(parent_run_id) WHERE parent_run_id IS NOT NULL'
            }
          ]
        },
        {
          version: 6,
          statements: [
            {
              sql: "CREATE INDEX IF NOT EXISTS agent_runs_active_status_idx ON agent_runs(execution_scope, created_at, id) WHERE status IN ('pending', 'running', 'canceling')"
            }
          ]
        },
        {
          version: 7,
          statements: [{ sql: 'ALTER TABLE agent_run_tool_approvals ADD COLUMN explanation TEXT' }]
        }
      ]);
    });
    return new SqliteRunStore(database, options.composition, options.sessions);
  }

  /** Bind the prepared API receipt before this store accepts its first Run. */
  bindPublishedApiOwner(owner: { ownerId: string; fence: number; role: 'api' }): void {
    const admission = this.compositionAdmission;
    if (
      this.submissionStarted ||
      !admission ||
      admission.localPublicationId === null ||
      admission.owner ||
      owner.role !== 'api'
    )
      throw new Error('Published API owner cannot be bound to this RunStore');
    this.compositionAdmission = { ...admission, owner };
  }

  private get multiScopeStatic(): boolean {
    return Boolean(
      this.compositionAdmission?.scopeFor && this.compositionAdmission.localPublicationId === null
    );
  }

  private compositionWhere(alias: string): { sql: string; params: SqliteValue[] } {
    if (!this.compositionAdmission) return { sql: '', params: [] };
    const prefix = `${alias}composition_`;
    if (this.multiScopeStatic)
      return {
        sql: `AND ${prefix}generation IS NOT NULL AND ${prefix}publication_id IS NULL AND ${prefix}scope IS NOT NULL`,
        params: []
      };
    return {
      sql: `AND ${prefix}generation IS NOT NULL AND ${prefix}publication_id IS ? AND ${prefix}scope = ?`,
      params: [this.compositionAdmission.localPublicationId, this.compositionAdmission.scope]
    };
  }

  /** In-transaction re-verification of the fenced publication owner. */
  private ownerGuardStatements(allowDraining: boolean): SqliteStatement[] {
    const admission = this.compositionAdmission;
    if (!admission || admission.localPublicationId === null) return [];
    const owner = admission.owner;
    if (!owner) throw new RunCompositionAdmissionError();
    return [
      {
        sql: `SELECT 1 AS ok FROM plugin_composition_owners
          WHERE scope = ? AND publication_id = ? AND owner_id = ? AND fence = ? AND role = ?
            AND state ${allowDraining ? "IN ('active', 'draining')" : "= 'active'"}
            AND lease_expires_at > ?`,
        params: [
          admission.scope,
          admission.localPublicationId,
          owner.ownerId,
          owner.fence,
          owner.role ?? 'worker',
          iso(new Date())
        ],
        expectRows: 1
      }
    ];
  }

  private runLock<T>(runId: string, work: () => Promise<T>): Promise<T> {
    return this.database.coordinate(`agent-run:${runId}`, work);
  }

  private async readRunRow(runId: string): Promise<RunRow | null> {
    const result = await this.database.query('SELECT * FROM agent_runs WHERE id = ?', [runId]);
    return (result.rows[0] as RunRow | undefined) ?? null;
  }

  /** loadRunForUpdate equivalent, including the composition admission check. */
  private async loadRun(runId: string): Promise<RunRow | null> {
    const row = await this.readRunRow(runId);
    this.assertCompositionRow(row);
    return row ?? null;
  }

  private emitStatements(
    runId: string,
    type: string,
    payload: Record<string, unknown>,
    now: Date
  ): SqliteStatement {
    return {
      sql: `INSERT INTO agent_run_events (run_id, event_seq, event_id, type, occurred_at, payload)
        VALUES (?, (SELECT COALESCE(MAX(event_seq), 0) + 1 FROM agent_run_events WHERE run_id = ?),
          ? || ':' || (SELECT COALESCE(MAX(event_seq), 0) + 1 FROM agent_run_events WHERE run_id = ?),
          ?, ?, ?)`,
      params: [runId, runId, runId, runId, type, iso(now), json(payload)]
    };
  }

  async submitRun(input: SubmitRunInput): Promise<SubmitOutcome> {
    this.submissionStarted = true;
    const scope =
      this.compositionAdmission?.scopeFor?.(input.tenantId, input.workspaceId) ??
      this.compositionAdmission?.scope;
    if (
      this.compositionAdmission?.localPublicationId !== null &&
      this.compositionAdmission?.localPublicationId !== undefined &&
      scope !== this.compositionAdmission.scope
    )
      throw new RunCompositionAdmissionError();
    // PG serializes submits on the session row lock plus the composition-scope
    // advisory lock. The owner file has no cross-process writers, so two
    // in-process coordinate keys in a fixed order reproduce both.
    const scoped = <T>(work: () => Promise<T>): Promise<T> =>
      input.sessionAdmission
        ? this.database.coordinate(`session-admission:${input.sessionAdmission.sessionId}`, () =>
            scope === undefined
              ? work()
              : this.database.coordinate(`composition-scope:${scope}`, work)
          )
        : scope === undefined
          ? work()
          : this.database.coordinate(`composition-scope:${scope}`, work);
    return scoped(async () => {
      const admission = input.sessionAdmission;
      if (admission && !this.sessions)
        // Fail-closed: no session ledger queries, no fake accepted Run.
        throw new SessionRunAdmissionError('session_input_unavailable');
      const sessionStatements = admission ? this.sessions!.admissionStatements(input) : [];
      // Snapshot: existing idempotency row, session admission read-set, the two
      // run-side facts PG reads from agent_runs (live root run, child parent),
      // and the composition head — one consistent transaction.
      const snapshot = await this.database.transaction([
        {
          sql: 'SELECT * FROM agent_runs WHERE tenant_id = ? AND workspace_id = ? AND idempotency_key = ?',
          params: [input.tenantId, input.workspaceId, input.idempotencyKey]
        },
        ...sessionStatements,
        ...(admission && admission.role !== 'child'
          ? [
              {
                sql: `SELECT 1 AS live FROM agent_runs WHERE session_id = ? AND tenant_id = ?
                  AND parent_run_id IS NULL AND run_role IN ('root','continuation')
                  AND status IN ('pending','running','canceling') LIMIT 1`,
                params: [admission.sessionId, input.tenantId] as SqliteValue[]
              }
            ]
          : []),
        ...(admission && admission.role === 'child'
          ? [
              {
                sql: `SELECT 1 AS alive FROM agent_runs WHERE id = ? AND session_id = ? AND tenant_id = ?
                  AND status IN ('pending','running') AND session_stop_epoch = ?`,
                params: [
                  admission.parentRunId,
                  admission.sessionId,
                  input.tenantId,
                  admission.stopEpoch
                ] as SqliteValue[]
              }
            ]
          : []),
        ...(this.compositionAdmission
          ? [
              {
                sql: 'SELECT publication_id, generation FROM plugin_composition_heads WHERE scope = ?',
                params: [scope] as SqliteValue[]
              }
            ]
          : [])
      ]);
      const existing = snapshot[0]!.rows[0] as RunRow | undefined;
      if (existing) {
        // A replay returns its original Run even after the pointer moved.
        if (admission && existing.session_id !== admission.sessionId)
          throw new SessionRunAdmissionError('session_input_unavailable');
        return {
          outcome:
            existing.idempotency_digest === input.idempotencyDigest ? 'duplicate' : 'conflict',
          run: toRun(existing)
        } satisfies SubmitOutcome;
      }
      let runRole: 'root' | 'continuation' = 'root';
      if (admission) {
        const verdict = this.sessions!.interpretAdmission(
          input,
          snapshot.slice(1, 1 + sessionStatements.length),
          {
            liveRootRun: Boolean(
              admission.role !== 'child' && snapshot[1 + sessionStatements.length]!.rows.length
            ),
            parentAlive: Boolean(
              admission.role === 'child' && snapshot[1 + sessionStatements.length]!.rows.length
            )
          }
        );
        if ('reason' in verdict) throw new SessionRunAdmissionError(verdict.reason);
        runRole = verdict.runRole === 'child' ? 'root' : verdict.runRole;
      }
      const bindingSourceGuard: SqliteStatement[] = input.bindingSource
        ? [
            {
              sql: 'SELECT id FROM agent_runs WHERE id=? AND tenant_id=? AND workspace_id=? AND binding=?',
              params: [
                input.bindingSource.runId,
                input.tenantId,
                input.workspaceId,
                json(input.bindingSource.binding)
              ],
              expectRows: 1
            }
          ]
        : [];
      const childBudget = input.bindingSource?.childBudget;
      if (
        input.bindingSource &&
        admission &&
        admission.role !== 'child' &&
        input.sessionContext?.continuationRunId === input.bindingSource.runId
      )
        bindingSourceGuard.push({
          sql: `SELECT 1 FROM agent_runs WHERE id=? AND tenant_id=? AND workspace_id=?
          AND session_id=? AND parent_run_id IS NULL AND status IN ('running','succeeded')
          AND session_stop_epoch=?`,
          params: [
            input.bindingSource.runId,
            input.tenantId,
            input.workspaceId,
            admission.sessionId,
            admission.stopEpoch
          ],
          expectRows: 1,
          beforeCommit: true
        });
      if (childBudget) {
        bindingSourceGuard.push(...(await this.retainedChildSessionGuards(input)));
        bindingSourceGuard.push({
          sql: `SELECT 1 FROM agent_runs r,json_each(r.usage,'$.childBudgets') b
            WHERE r.id=? AND r.tenant_id=? AND r.workspace_id=?
              AND json_extract(r.input,'$.sessionContext.sessionId')=?
              AND r.status IN ('pending','running')
              AND json_extract(r.barrier,'$.active')=0 AND b.key=? AND b.value=?
              AND (? IS NULL OR ? > (julianday('now')-2440587.5)*86400000)`,
          params: [
            input.bindingSource!.runId,
            input.tenantId,
            input.workspaceId,
            childBudget.sessionId,
            childBudget.delegationId,
            json(childBudget.reservation),
            childBudget.reservation.deadlineAt,
            childBudget.reservation.deadlineAt
          ],
          expectRows: 1
        });
      }
      const statements: SqliteStatement[] = [
        // submitRun's owner gate is strict 'active' (PG asserts twice).
        ...this.ownerGuardStatements(false),
        ...(this.compositionAdmission && !this.multiScopeStatic
          ? [
              {
                // `IS` is SQLite's NULL-safe equality; an absent or moved head
                // rolls the whole submit back.
                sql: 'SELECT 1 FROM plugin_composition_heads WHERE scope = ? AND publication_id IS ?',
                params: [scope, this.compositionAdmission.localPublicationId] as SqliteValue[],
                expectRows: 1
              }
            ]
          : []),
        ...(admission && admission.role !== 'child'
          ? this.sessions!.claimStatements(input, runRole)
          : []),
        ...bindingSourceGuard,
        {
          sql: `INSERT INTO agent_runs (id, tenant_id, workspace_id, authority, idempotency_key, idempotency_digest,
            status, input, output, failure, budget, usage, lease_generation, barrier, driver_state, driver_version,
            binding, composition_publication_id, composition_generation, composition_scope, execution_kind,
            created_at, updated_at${admission ? ', session_id, run_role, parent_run_id, session_stop_epoch, sealed_strategy' : ''})
          VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, NULL, NULL, ?, ?, 1, ?, ?, 0, ?,
            ${this.compositionAdmission ? '(SELECT publication_id FROM plugin_composition_heads WHERE scope = ?)' : 'NULL'},
            ${this.compositionAdmission ? 'COALESCE((SELECT generation FROM plugin_composition_heads WHERE scope = ?), 0)' : 'NULL'},
            ${this.compositionAdmission ? '?' : 'NULL'}, ?, ?, ?${admission ? ', ?, ?, ?, ?, ?' : ''})
          ON CONFLICT DO NOTHING`,
          params: [
            input.runId,
            input.tenantId,
            input.workspaceId,
            input.authority,
            input.idempotencyKey,
            input.idempotencyDigest,
            // E01 H1: the persisted input carries the submitting principal and
            // the accepted history references alongside prompt/tools — one JSON
            // row, read back by the same authority path on every later load.
            json({
              prompt: input.prompt,
              tools: input.tools,
              principal: input.principal,
              history: input.history,
              ...(input.materialProvenance
                ? { materialProvenance: structuredClone(input.materialProvenance) }
                : {}),
              ...(input.materialParts?.length
                ? { materialParts: structuredClone(input.materialParts) }
                : {}),
              ...(input.sessionContext
                ? { sessionContext: structuredClone(input.sessionContext) }
                : {}),
              ...(input.context ? { context: input.context } : {}),
              ...(input.approvalMode ? { approvalMode: input.approvalMode } : {})
            }),
            json(input.budget),
            json({ callsCreated: 0, attemptsCreated: 0 }),
            json({ active: false, reason: null, targetCheckpointId: null }),
            json(
              input.toolSession ? { version: 'authoring-tools/v1', ...input.toolSession } : null
            ),
            input.binding === null ? null : json(input.binding),
            ...(this.compositionAdmission ? ([scope, scope, scope] as SqliteValue[]) : []),
            input.executionKind ?? 'legacy',
            iso(input.now),
            iso(input.now),
            ...(admission
              ? [
                  admission.sessionId,
                  admission.role === 'child' ? 'child' : runRole,
                  admission.parentRunId ?? null,
                  admission.stopEpoch,
                  'agent'
                ]
              : [])
          ],
          expectRows: 1
        },
        {
          sql: "INSERT INTO agent_run_connection_protocols (run_id,version) VALUES (?,'run-connection/v1')",
          params: [input.runId]
        },
        {
          sql: "INSERT INTO agent_tasks (id, run_id, status, checkpoint_id, created_at, updated_at) VALUES (?, ?, 'pending', NULL, ?, ?)",
          params: [input.taskId, input.runId, iso(input.now), iso(input.now)]
        },
        this.emitStatements(input.runId, 'run.created', { prompt: input.prompt }, input.now),
        ...bindingSourceGuard
      ];
      try {
        await this.database.transaction(statements);
      } catch (error) {
        if (!isCasFailure(error)) throw error;
        // A guard or the idempotency insert lost a race: classify from fresh state.
        const reread = await this.database.query(
          'SELECT * FROM agent_runs WHERE tenant_id = ? AND workspace_id = ? AND idempotency_key = ?',
          [input.tenantId, input.workspaceId, input.idempotencyKey]
        );
        const concurrent = reread.rows[0] as RunRow | undefined;
        if (concurrent)
          return {
            outcome:
              concurrent.idempotency_digest === input.idempotencyDigest ? 'duplicate' : 'conflict',
            run: toRun(concurrent)
          } satisfies SubmitOutcome;
        if (this.compositionAdmission && !this.multiScopeStatic && scope !== undefined) {
          const head = await this.database.query(
            'SELECT publication_id FROM plugin_composition_heads WHERE scope = ?',
            [scope]
          );
          if (
            ((head.rows[0] as { publication_id: string | null } | undefined)?.publication_id ??
              null) !== this.compositionAdmission.localPublicationId
          )
            throw new RunCompositionAdmissionError();
        }
        if (admission) {
          const retry = await this.database.transaction([
            ...this.sessions!.admissionStatements(input),
            ...(admission.role !== 'child'
              ? [
                  {
                    sql: `SELECT 1 AS live FROM agent_runs WHERE session_id = ? AND tenant_id = ?
                      AND parent_run_id IS NULL AND run_role IN ('root','continuation')
                      AND status IN ('pending','running','canceling') LIMIT 1`,
                    params: [admission.sessionId, input.tenantId] as SqliteValue[]
                  }
                ]
              : []),
            ...(admission.role === 'child'
              ? [
                  {
                    sql: `SELECT 1 AS alive FROM agent_runs WHERE id = ? AND session_id = ? AND tenant_id = ?
                      AND status IN ('pending','running') AND session_stop_epoch = ?`,
                    params: [
                      admission.parentRunId,
                      admission.sessionId,
                      input.tenantId,
                      admission.stopEpoch
                    ] as SqliteValue[]
                  }
                ]
              : [])
          ]);
          const verdict = this.sessions!.interpretAdmission(
            input,
            retry.slice(0, sessionStatements.length),
            {
              liveRootRun: Boolean(
                admission.role !== 'child' && retry[sessionStatements.length]!.rows.length
              ),
              parentAlive: Boolean(
                admission.role === 'child' && retry[sessionStatements.length]!.rows.length
              )
            }
          );
          if ('reason' in verdict) throw new SessionRunAdmissionError(verdict.reason);
        }
        throw error;
      }
      const created = await this.readRunRow(input.runId);
      return { outcome: 'created', run: toRun(created!) } satisfies SubmitOutcome;
    });
  }

  async getHistorySource(runId: string): Promise<RunHistorySource | null> {
    const result = await this.database.query(
      'SELECT id, tenant_id, workspace_id, input, binding FROM agent_runs WHERE id = ?',
      [runId]
    );
    const row = result.rows[0] as
      | {
          id: string;
          tenant_id: string;
          workspace_id: string;
          input: string;
          binding: string | null;
        }
      | undefined;
    if (!row) return null;
    const input = JSON.parse(row.input) as Record<string, unknown>;
    const binding = parse<Record<string, unknown>>(row.binding);
    return runHistorySource({
      id: row.id,
      tenantId: row.tenant_id,
      workspaceId: row.workspace_id,
      input: {
        ...('principal' in input ? { principal: input.principal } : {}),
        ...('sessionContext' in input ? { sessionContext: input.sessionContext } : {})
      },
      binding: binding === null ? null : { principal: binding.principal, tools: binding.tools }
    } as Parameters<typeof runHistorySource>[0]);
  }

  private assertCompositionRow(row: RunRow | null | undefined): void {
    const admission = this.compositionAdmission;
    const expectedScope = row && admission?.scopeFor?.(row.tenant_id, row.workspace_id);
    if (
      row &&
      admission &&
      (row.composition_generation === null ||
        row.composition_publication_id !== admission.localPublicationId ||
        row.composition_scope !== (expectedScope ?? admission.scope) ||
        (admission.localPublicationId !== null && expectedScope !== admission.scope))
    )
      throw new RunCompositionAdmissionError();
  }

  async listSessionConnectionRequestRunIds(
    scope: RunScope & { sessionId: string; userId: string }
  ): Promise<string[]> {
    const result = await this.database.query(
      `SELECT DISTINCT r.id FROM agent_runs r JOIN agent_run_connection_requests q ON q.run_id=r.id
       WHERE r.tenant_id=? AND r.workspace_id=? AND r.session_id=? AND r.status='running'
       AND json_extract(r.input,'$.principal.subject.kind')='user'
       AND json_extract(r.input,'$.principal.subject.id')=?
       AND q.status IN ('pending','selected')
       AND NOT EXISTS (SELECT 1 FROM agent_call_correlations c WHERE c.run_id=r.id AND c.call_id=q.call_id)
       ORDER BY r.id`,
      [scope.tenantId, scope.workspaceId, scope.sessionId, scope.userId]
    );
    return result.rows.map((row) => String(row.id));
  }

  async listConnectionRequests(runId: string): Promise<RunConnectionRequestRecord[]> {
    const result = await this.database.query(
      'SELECT * FROM agent_run_connection_requests WHERE run_id=? ORDER BY created_at,id',
      [runId]
    );
    return result.rows.map((row) => toConnectionRequest(row));
  }

  async recordConnectionRequest(
    input: RecordConnectionRequestInput
  ): Promise<RunConnectionRequestRecord | null> {
    return this.writeConnectionRequest(input);
  }
  async respondConnectionRequest(
    input: RespondConnectionRequestInput
  ): Promise<RunConnectionRequestRecord | null> {
    return this.writeConnectionRequest(input.preparation, input);
  }
  private async writeConnectionRequest(
    input: RecordConnectionRequestInput,
    answer?: RespondConnectionRequestInput
  ): Promise<RunConnectionRequestRecord | null> {
    return this.runLock(input.reference.runId, async () => {
      const query = connectionPreparationQuery(input.reference, true);
      const observed = await this.database.query(query.sql, query.params);
      const row = observed.rows[0] as unknown as (RunRow & ConnectionPreparationRow) | undefined;
      if (!row) return null;
      this.assertCompositionRow(row);
      const admitted = admitConnectionRequest(input, toRun(row), row);
      if (!admitted) return null;
      const response = answer ? admitConnectionResponse(answer, admitted.details) : null;
      if (answer && !response) return null;
      const fence = {
        sql: `${query.sql} AND julianday(?)>julianday('now') AND r.binding=? AND r.input=? AND r.budget=?`,
        params: [...query.params, admitted.runDeadline, row.binding, row.input, row.budget],
        expectRows: 1
      };
      try {
        const result = await this.database.transaction([
          ...this.ownerGuardStatements(false),
          {
            sql: 'SELECT 1 FROM agent_runs WHERE id=? AND composition_publication_id IS ? AND composition_scope IS ? AND composition_generation IS ?',
            params: [
              input.reference.runId,
              row.composition_publication_id,
              row.composition_scope,
              row.composition_generation
            ],
            expectRows: 1
          },
          fence,
          ...(answer && response
            ? connectionResponseStatements(answer, response, admitted.requestDigest, true)
            : [
                {
                  sql: `INSERT INTO agent_run_connection_requests (id,run_id,call_id,binding_digest,request_digest,details,expires_at)
              VALUES (?,?,?,?,?,?,?) ON CONFLICT (run_id,call_id) DO NOTHING`,
                  params: [
                    newEntityId(),
                    input.reference.runId,
                    input.reference.callId,
                    input.reference.bindingDigest,
                    admitted.requestDigest,
                    json(admitted.details),
                    admitted.expiresAt
                  ]
                },
                {
                  sql: `UPDATE agent_run_connection_requests SET status='expired',revision=revision+1
              WHERE run_id=? AND call_id=? AND status='pending' AND julianday(expires_at)<=julianday('now')`,
                  params: [input.reference.runId, input.reference.callId]
                },
                {
                  sql: 'SELECT * FROM agent_run_connection_requests WHERE run_id=? AND call_id=? AND binding_digest=? AND request_digest=?',
                  params: [
                    input.reference.runId,
                    input.reference.callId,
                    input.reference.bindingDigest,
                    admitted.requestDigest
                  ],
                  expectRows: 1
                }
              ]),
          fence
        ]);
        return toConnectionRequest(result[result.length - 2]!.rows[0]!);
      } catch (error) {
        if (isCasFailure(error)) return null;
        throw error;
      }
    });
  }

  async readPreparedConnectionRequest(
    reference: import('@keeco/contracts').NativeToolPreparationReference
  ): Promise<PreparedConnectionRequestObservation | null> {
    const query = withConnectionRequestQuery(
      connectionPreparationQuery(reference, true),
      reference.callId,
      true
    );
    const result = await this.database.query(query.sql, query.params);
    const row = result.rows[0] as unknown as
      (RunRow & ConnectionRequestRow & ConnectionPreparationRow) | undefined;
    if (!row) return null;
    this.assertCompositionRow(row);
    return preparedConnectionRequestSnapshot(reference, toRun(row), row);
  }
  async readNativeConnectionChoice(
    reference: import('@keeco/contracts').NativeToolDispatchReference
  ): Promise<NativeConnectionChoice | null> {
    const query = withConnectionRequestQuery(
      nativeToolDispatchQuery(reference, true),
      reference.callId,
      true
    );
    const result = await this.database.query(query.sql, query.params);
    const row = result.rows[0] as unknown as
      (RunRow & ConnectionRequestRow & NativeToolDispatchRow) | undefined;
    if (!row) return null;
    this.assertCompositionRow(row);
    const run = toRun(row);
    return nativeConnectionChoiceSnapshot(
      nativeToolDispatchSnapshot(reference, run, row),
      run,
      row
    );
  }

  async readNativeToolDispatch(reference: import('@keeco/contracts').NativeToolDispatchReference) {
    if (reference.kind !== 'native-tool') return null;
    const query = nativeToolDispatchQuery(reference, true);
    const result = await this.database.query(query.sql, query.params);
    if (result.rows.length !== 1) return null;
    const row = result.rows[0] as unknown as RunRow & NativeToolDispatchRow;
    this.assertCompositionRow(row);
    return nativeToolDispatchSnapshot(reference, toRun(row), row);
  }
  async isDispatchCurrent(input: {
    runId: string;
    callId: string;
    attemptId: string;
    generation: number;
    bindingDigest: string;
  }): Promise<boolean> {
    const result = await this.database.query(
      `SELECT 1 FROM agent_runs r JOIN agent_calls c ON c.run_id=r.id
       JOIN agent_attempts a ON a.run_id=r.id AND a.call_id=c.id
       WHERE r.id=? AND c.id=? AND a.id=? AND r.status='running'
         AND r.lease_generation=? AND c.generation=r.lease_generation AND a.generation=r.lease_generation
         AND json_extract(r.barrier,'$.active')=0 AND json_extract(r.binding,'$.closureDigest')=?
         AND c.status='dispatched' AND a.status='in-flight'
         AND julianday(a.lease_expires_at)>julianday('now')
         AND (c.deadline_at IS NULL OR julianday(c.deadline_at)>julianday('now'))`,
      [input.runId, input.callId, input.attemptId, input.generation, input.bindingDigest]
    );
    return result.rows.length === 1;
  }

  async getRunConnection(
    runId: string,
    connectorId: string
  ): Promise<RunConnectionSelection | null> {
    const result = await this.database.query(
      `SELECT p.selection FROM agent_run_connections p JOIN agent_runs r ON r.id=p.run_id
       WHERE p.run_id=? AND p.connector_id=? AND p.binding_digest=json_extract(r.binding,'$.closureDigest')`,
      [runId, connectorId]
    );
    const row = result.rows[0] as { selection: string } | undefined;
    return row ? (JSON.parse(row.selection) as RunConnectionSelection) : null;
  }
  async bindRunConnection(input: BindRunConnectionInput): Promise<RunConnectionSelection | null> {
    return this.runLock(input.runId, async () => {
      let row: RunRow | null;
      let fence: { sql: string; params: SqliteValue[] };
      if (input.native) {
        const query = nativeToolDispatchQuery(input.native, true);
        const observed = await this.database.query(query.sql, query.params);
        const nativeRow = observed.rows[0] as unknown as
          (RunRow & NativeToolDispatchRow) | undefined;
        if (!nativeRow) return null;
        this.assertCompositionRow(nativeRow);
        row = nativeRow;
        const run = toRun(row);
        if (
          !nativeRunConnectionAdmission(
            input,
            run,
            nativeToolDispatchSnapshot(input.native, run, nativeRow)
          )
        )
          return null;
        const live = nativeRunConnectionFence(input, runDeadlineAt(run), true);
        // JS validated this exact intent and immutable binding. Recheck the snapshot
        // inside the SQLite write transaction, including mutations outside coordinate().
        fence = {
          sql: `${live.sql} AND c.intent=? AND r.binding=? AND r.input=?`,
          params: [...live.params, nativeRow.native_intent as string, row.binding, row.input]
        };
      } else {
        row = await this.loadRun(input.runId);
        const run = row ? toRun(row) : null;
        const calls = await this.database.query('SELECT * FROM agent_calls WHERE id=?', [
          input.callId
        ]);
        const attempt = await this.getAttempt(input.attemptId);
        if (
          !runConnectionAdmission(
            input,
            run,
            calls.rows[0] ? toCall(calls.rows[0] as CallRow) : null,
            attempt,
            Date.now()
          )
        )
          return null;
        fence = runConnectionFence(input, runDeadlineAt(run!), true);
      }
      const composition = {
        sql: 'SELECT 1 FROM agent_runs WHERE id=? AND composition_publication_id IS ? AND composition_scope IS ? AND composition_generation IS ?',
        params: [
          input.runId,
          row!.composition_publication_id,
          row!.composition_scope,
          row!.composition_generation
        ],
        expectRows: 1
      };
      try {
        const result = await this.database.transaction([
          ...this.ownerGuardStatements(false),
          composition,
          {
            sql: `SELECT 1 WHERE EXISTS (SELECT 1 FROM agent_run_connection_protocols WHERE run_id=? AND version='run-connection/v1')
              OR EXISTS (SELECT 1 FROM agent_run_connections WHERE run_id=? AND connector_id=? AND binding_digest=?)`,
            params: [input.runId, input.runId, input.connectorId, input.bindingDigest],
            expectRows: 1
          },
          { ...fence, expectRows: 1 },
          {
            sql: `INSERT INTO agent_run_connections (run_id,connector_id,binding_digest,selection)
              VALUES (?,?,?,?) ON CONFLICT (run_id,connector_id) DO NOTHING`,
            params: [input.runId, input.connectorId, input.bindingDigest, json(input.selection)]
          },
          {
            sql: 'SELECT selection FROM agent_run_connections WHERE run_id=? AND connector_id=? AND binding_digest=?',
            params: [input.runId, input.connectorId, input.bindingDigest],
            expectRows: 1
          },
          { ...fence, expectRows: 1 }
        ]);
        return JSON.parse(
          (result[result.length - 2]!.rows[0] as { selection: string }).selection
        ) as RunConnectionSelection;
      } catch (error) {
        if (isCasFailure(error)) return null;
        throw error;
      }
    });
  }

  async getAttempt(attemptId: string): Promise<AttemptRecord | null> {
    const result = await this.database.query('SELECT * FROM agent_attempts WHERE id = ?', [
      attemptId
    ]);
    const row = result.rows[0] as AttemptRow | undefined;
    return row ? toAttempt(row) : null;
  }

  async getRun(runId: string): Promise<RunRecord | null> {
    const row = await this.readRunRow(runId);
    return row ? toRun(row) : null;
  }

  async getRunByIdempotency(scope: RunScope, idempotencyKey: string): Promise<RunRecord | null> {
    const result = await this.database.query(
      'SELECT * FROM agent_runs WHERE tenant_id = ? AND workspace_id = ? AND idempotency_key = ?',
      [scope.tenantId, scope.workspaceId, idempotencyKey]
    );
    const row = result.rows[0] as RunRow | undefined;
    return row ? toRun(row) : null;
  }

  async findAcceptedBinding(
    scope: RunScope,
    binding: import('../execution/binding.js').ExecutionBinding
  ): Promise<{ runId: string } | null> {
    const row = (
      await this.database.query(
        'SELECT id FROM agent_runs WHERE tenant_id=? AND workspace_id=? AND binding=? LIMIT 1',
        [scope.tenantId, scope.workspaceId, json(binding)]
      )
    ).rows[0];
    return row ? { runId: String(row['id']) } : null;
  }

  async findAcceptedChildBinding(
    scope: RunScope,
    binding: import('../execution/binding.js').ExecutionBinding,
    admission: import('./port.js').SessionRunAdmission,
    context: import('../context.js').RunSessionContext
  ): Promise<SubmitRunInput['bindingSource'] | null> {
    if (
      admission.role !== 'child' ||
      !admission.parentRunId ||
      context.parentRunId !== admission.parentRunId ||
      context.sessionId !== admission.sessionId ||
      !isBindingIntact(binding)
    )
      return null;
    const parent = await this.getRun(admission.parentRunId);
    const reservation = parent?.usage.childBudgets?.[admission.inputId];
    if (
      !parent?.binding ||
      !isBindingIntact(parent.binding) ||
      !reservation ||
      parent.tenantId !== scope.tenantId ||
      parent.workspaceId !== scope.workspaceId ||
      parent.input.sessionContext?.sessionId !== admission.sessionId ||
      !['pending', 'running'].includes(parent.status) ||
      parent.barrier.active ||
      (reservation.deadlineAt !== null && reservation.deadlineAt <= Date.now()) ||
      (context.budgetDeadlineAt ?? null) !== reservation.deadlineAt ||
      !(await this.revalidateSessionRun(parent.id)).ok
    )
      return null;
    const expected = buildExecutionBinding({
      ...parent.binding,
      tools: parent.binding.tools.filter((tool) => tool.sessionRole !== 'humanInput'),
      budget: reservation.budget
    });
    if (json(binding) !== json(expected)) return null;
    return {
      runId: parent.id,
      binding: parent.binding,
      childBudget: { sessionId: admission.sessionId, delegationId: admission.inputId, reservation }
    };
  }

  /** Seal the original Session authority's evaluated read set into the child
   * INSERT transaction. No cached authorization survives this transaction. */
  private async retainedChildSessionGuards(input: SubmitRunInput): Promise<SqliteStatement[]> {
    const parent = input.bindingSource && (await this.getRun(input.bindingSource.runId));
    const admission = input.sessionAdmission;
    if (!parent?.sessionId || !this.sessions || !admission || !input.sessionContext)
      throw new SessionRunAdmissionError('session_input_unavailable');
    const guards: SqliteStatement[] = [];
    const observe = async (statement: SqliteStatement) => {
      const result = await this.database.query(statement.sql, statement.params);
      if (!result.rows.length) guards.push({ ...statement, expectRows: 0 });
      else {
        const columns = Object.keys(result.rows[0]!);
        if (columns.some((column) => !/^[a-z_][a-z0-9_]*$/.test(column)))
          throw new Error('session_guard_columns_invalid');
        const aggregate = `SELECT json_group_array(json_object(${columns.map((column) => `'${column}',${column}`).join(',')})) AS snapshot FROM (${statement.sql})`;
        guards.push({
          sql: `SELECT 1 FROM (${aggregate}) WHERE snapshot=?`,
          params: [...(statement.params ?? []), json(result.rows)],
          expectRows: 1
        });
      }
      return result;
    };
    const results = [];
    for (const statement of this.sessions.revalidateStatements(parent))
      results.push(await observe(statement));
    // A local SQL snapshot cannot fence an external peer authorization authority.
    if (results[0]?.rows[0]?.['peer_access'] != null || parent.input.principal?.peerAccess)
      throw new Error('application_execution_subject_unavailable');
    if (!this.sessions.interpretRevalidate(parent, results).ok)
      throw new SessionRunAdmissionError('session_input_unavailable');
    const context = parent.input.sessionContext!;
    if (
      !(await authorizeMeetingResearch(
        async (sql, params) => (await observe({ sql, params })).rows,
        parent.sessionId,
        context.answeringInputSeq ?? context.sourceInputSeq,
        context.executionOptions?.taskMode
      ))
    )
      throw new SessionRunAdmissionError('session_input_unavailable');
    guards.push({
      sql: `SELECT 1 FROM sessions s WHERE s.id=? AND s.tenant_id=? AND s.lifecycle='open'
        AND (NOT s.dispatch_paused OR ${releasedRunSql('s', '?')})
        AND s.stop_epoch=? AND s.policy_revision=?`,
      params: [
        admission.sessionId,
        input.tenantId,
        parent.id,
        admission.stopEpoch,
        input.sessionContext.policyRevision
      ],
      expectRows: 1
    });
    return guards;
  }

  async listRuns(
    scope: RunScope,
    options: { limit: number; afterCreatedAt?: Date; afterRunId?: string; ownerId?: string }
  ): Promise<RunRecord[]> {
    const params: SqliteValue[] = [scope.tenantId, scope.workspaceId];
    let clause = '';
    if (options.afterCreatedAt && options.afterRunId) {
      params.push(iso(options.afterCreatedAt), options.afterRunId);
      clause = 'AND (created_at, id) > (?, ?)';
    }
    if (options.ownerId) {
      params.push(options.ownerId);
      clause += ` AND json_extract(input, '$.principal.subject.kind') = 'user' AND json_extract(input, '$.principal.subject.id') = ?`;
    }
    const result = await this.database.query(
      `SELECT * FROM agent_runs WHERE tenant_id = ? AND workspace_id = ? ${clause}
       ORDER BY created_at, id LIMIT ?`,
      [...params, options.limit]
    );
    return result.rows.map((row) => toRun(row as RunRow));
  }

  async countActiveDebugRuns(scope: RunScope, ownerId: string): Promise<number> {
    const result = await this.database.query(
      `SELECT count(*) AS count FROM agent_runs
       WHERE tenant_id = ? AND workspace_id = ?
         AND json_extract(input, '$.principal.subject.kind') = 'user'
         AND json_extract(input, '$.principal.subject.id') = ?
         AND json_extract(binding, '$.agentDebug') IS NOT NULL
         AND status IN ('pending', 'running', 'canceling')`,
      [scope.tenantId, scope.workspaceId, ownerId]
    );
    return num((result.rows[0] as { count: number }).count);
  }

  async countActiveRunsBySession(tenantId: string, sessionId: string): Promise<number> {
    const result = await this.database.query(
      `SELECT count(*) AS count FROM agent_runs
       WHERE tenant_id = ? AND session_id = ?
         AND status IN ('pending', 'running', 'canceling')`,
      [tenantId, sessionId]
    );
    return num((result.rows[0] as { count: number }).count);
  }

  async reserveChildBudget(
    tenantId: string,
    parentRunId: string,
    delegationId: string,
    requested: RunRecord['budget'],
    now: Date
  ): Promise<ChildBudgetReservation | null> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const outcome = await this.runLock(
        parentRunId,
        async (): Promise<ChildBudgetReservation | null | undefined> => {
          const row = await this.readRunRow(parentRunId);
          if (!row || row.tenant_id !== tenantId) return null;
          const usage = JSON.parse(row.usage) as RunRecord['usage'];
          const previous = Object.hasOwn(usage.childBudgets ?? {}, delegationId)
            ? usage.childBudgets![delegationId]
            : undefined;
          if (previous) return structuredClone(previous);
          if (row.execution_kind === 'harness') {
            const count = await this.database.query(
              'SELECT count(*) AS count FROM agent_call_correlations WHERE run_id = ?',
              [parentRunId]
            );
            usage.callsCreated = Math.max(
              usage.callsCreated ?? 0,
              num((count.rows[0] as { count: number }).count)
            );
          }
          const reservation = planChildBudget(toRun(row), requested, now);
          if (!reservation) return null;
          const nextUsage = {
            ...usage,
            childCallsReserved: (usage.childCallsReserved ?? 0) + reservation.budget.maxCalls!,
            childBudgets: { ...usage.childBudgets, [delegationId]: reservation }
          };
          try {
            await this.database.transaction([
              {
                sql: 'UPDATE agent_runs SET usage = ? WHERE id = ? AND usage = ?',
                params: [json(nextUsage), parentRunId, row.usage],
                expectRows: 1
              }
            ]);
          } catch (error) {
            if (isCasFailure(error)) return undefined; // retry on a fresh base
            throw error;
          }
          return structuredClone(reservation);
        }
      );
      if (outcome !== undefined) return outcome;
    }
    return null;
  }

  async getTask(taskId: string): Promise<TaskRecord | null> {
    const result = await this.database.query('SELECT * FROM agent_tasks WHERE id = ?', [taskId]);
    const row = result.rows[0] as
      | {
          id: string;
          run_id: string;
          status: TaskRecord['status'];
          checkpoint_id: string | null;
          created_at: string;
          updated_at: string;
        }
      | undefined;
    return row
      ? {
          id: row.id,
          runId: row.run_id,
          status: row.status,
          checkpointId: row.checkpoint_id,
          createdAt: new Date(row.created_at),
          updatedAt: new Date(row.updated_at)
        }
      : null;
  }

  async advanceDriver(
    runId: string,
    expectedVersion: number,
    patch: DriverPatch,
    now: Date
  ): Promise<RunRecord | null> {
    return this.runLock(runId, async () => {
      const row = await this.loadRun(runId);
      if (!row || row.driver_version !== expectedVersion) return null;
      const status = patch.status ?? row.status;
      if (status !== row.status) assertTransition(row.status, status);
      const driverState =
        patch.driverState !== undefined ? patch.driverState : JSON.parse(row.driver_state);
      const output = patch.output !== undefined ? patch.output : row.output;
      const failure = patch.failure !== undefined ? patch.failure : parse(row.failure);
      const barrier = patch.barrier ?? JSON.parse(row.barrier);
      try {
        await this.database.transaction([
          ...this.ownerGuardStatements(false),
          {
            sql: `UPDATE agent_runs SET status = ?, driver_state = ?, output = ?, failure = ?,
              barrier = ?, driver_version = driver_version + 1, updated_at = ?
            WHERE id = ? AND driver_version = ?`,
            params: [
              status,
              json(driverState),
              output,
              json(failure),
              json(barrier),
              iso(now),
              runId,
              expectedVersion
            ],
            expectRows: 1
          },
          ...(patch.event
            ? [this.emitStatements(runId, patch.event.type, patch.event.payload, now)]
            : [])
        ]);
      } catch (error) {
        if (isCasFailure(error)) return null;
        throw error;
      }
      return toRun((await this.readRunRow(runId))!);
    });
  }

  async commitDriver(command: CommitDriverInput): Promise<CommitDriverResult> {
    const input = structuredClone(command);
    return this.runLock(input.runId, async () => {
      const row = await this.loadRun(input.runId);
      const run = row ? toRun(row) : null;
      const refusal = driverCommitRefusal(run, input);
      if (refusal) return { outcome: 'rejected', reason: refusal };
      const current = run!;
      let firstTaskId: string | null = null;
      if (input.calls.length) {
        const duplicates = await this.database.query(
          `SELECT 1 FROM agent_calls WHERE id IN (${input.calls.map(() => '?').join(',')})
           OR (run_id = ? AND idempotency_key IN (${input.calls.map(() => '?').join(',')})) LIMIT 1`,
          [
            ...input.calls.map((call) => call.callId),
            input.runId,
            ...input.calls.map((call) => call.idempotencyKey)
          ]
        );
        if (duplicates.rows.length) return { outcome: 'rejected', reason: 'duplicate' };
      }
      if (input.calls.length) {
        const task = await this.database.query(
          'SELECT id FROM agent_tasks WHERE run_id = ? ORDER BY created_at LIMIT 1',
          [input.runId]
        );
        firstTaskId = (task.rows[0] as { id: string } | undefined)?.id ?? null;
        if (!firstTaskId) throw new Error(`Run ${input.runId} has no task`);
      }
      if (driverCommitBudgetExceeded(current, input))
        return { outcome: 'rejected', reason: 'budget' };
      const { patch, now } = input;
      const nextState = patch.driverState !== undefined ? patch.driverState : current.driverState;
      const statements: SqliteStatement[] = [...this.ownerGuardStatements(false)];
      if (patch.status && isTerminalRun(patch.status)) {
        statements.push(
          {
            sql: "UPDATE agent_calls SET status='canceled', updated_at=? WHERE run_id=? AND status='intended'",
            params: [iso(now), current.id]
          },
          {
            sql: "UPDATE agent_outbox SET claimed=1, claimed_by='run-settled', claimed_at=? WHERE run_id=? AND claimed=0",
            params: [iso(now), current.id]
          }
        );
      }
      const calls: CallRecord[] = [];
      for (const intent of input.calls) {
        const inserted = this.insertCallStatements(
          current,
          { ...intent, runId: current.id, now },
          firstTaskId!
        );
        statements.push(...inserted.statements);
        calls.push(inserted.record);
      }
      let checkpoint: CheckpointRecord | null = null;
      if (input.checkpoint) {
        checkpoint = {
          id: input.checkpoint.id,
          runId: current.id,
          generation: current.leaseGeneration,
          state: nextState,
          reason: input.checkpoint.reason,
          createdAt: now
        };
        statements.push({
          sql: 'INSERT INTO agent_checkpoints (id, run_id, generation, state, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          params: [
            input.checkpoint.id,
            current.id,
            current.leaseGeneration,
            json(nextState),
            input.checkpoint.reason,
            iso(now)
          ]
        });
      }
      const nextUsage = {
        ...current.usage,
        callsCreated: current.usage.callsCreated + calls.length
      };
      statements.push({
        sql: `UPDATE agent_runs SET status = ?, driver_state = ?, output = ?, failure = ?, barrier = ?,
          usage = ?, driver_version = driver_version + 1, updated_at = ?
        WHERE id = ? AND driver_version = ? AND lease_generation = ?`,
        params: [
          patch.status ?? current.status,
          json(nextState),
          patch.output !== undefined ? patch.output : current.output,
          json(patch.failure !== undefined ? patch.failure : current.failure),
          json(patch.barrier ?? current.barrier),
          json(nextUsage),
          iso(now),
          current.id,
          current.driverVersion,
          current.leaseGeneration
        ],
        expectRows: 1
      });
      if (patch.event)
        statements.push(
          this.emitStatements(current.id, patch.event.type, patch.event.payload, now)
        );
      try {
        await this.database.transaction(statements);
      } catch (error) {
        if (isCasFailure(error)) {
          const fresh = await this.loadRun(input.runId);
          const retry = driverCommitRefusal(fresh ? toRun(fresh) : null, input);
          return { outcome: 'rejected', reason: retry ?? 'version-conflict' };
        }
        throw error;
      }
      return {
        outcome: 'committed',
        run: toRun((await this.readRunRow(current.id))!),
        calls,
        checkpoint
      };
    });
  }

  /** Statement-level mirror of the PG insertCall (caller owns the transaction). */
  private insertCallStatements(
    run: RunRecord,
    input: CreateCallInput,
    taskId: string
  ): { statements: SqliteStatement[]; record: CallRecord } {
    const record: CallRecord = {
      id: input.callId,
      runId: input.runId,
      taskId,
      kind: input.kind,
      status: input.preDispatchError ? 'failed' : 'intended',
      capabilityId: input.capabilityId,
      capabilityVersion: input.capabilityVersion,
      input: input.input,
      idempotencyKey: input.idempotencyKey,
      generation: run.leaseGeneration,
      attemptCount: 0,
      sideEffect: input.sideEffect,
      deadlineAt: input.deadlineAt,
      result: null,
      error: input.preDispatchError ?? null,
      approval: null,
      createdAt: input.now,
      updatedAt: input.now
    };
    if (!input.preDispatchError)
      record.approval = createCallApproval(run, record, input.approvalWaiver);
    const statements: SqliteStatement[] = [
      {
        sql: `INSERT INTO agent_calls (id, run_id, task_id, kind, status, capability_id, capability_version,
          input, idempotency_key, generation, attempt_count, side_effect, deadline_at, result, error,
          created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, ?, ?, ?)`,
        params: [
          input.callId,
          input.runId,
          taskId,
          input.kind,
          record.status,
          input.capabilityId,
          input.capabilityVersion,
          json(input.input),
          input.idempotencyKey,
          run.leaseGeneration,
          input.sideEffect,
          input.deadlineAt ? iso(input.deadlineAt) : null,
          input.preDispatchError ? json(input.preDispatchError) : null,
          iso(input.now),
          iso(input.now)
        ],
        expectRows: 1
      }
    ];
    if (input.preDispatchError) {
      statements.push(
        this.emitStatements(
          run.id,
          'call.failed',
          { callId: record.id, code: input.preDispatchError.code },
          input.now
        )
      );
      return { statements, record };
    }
    if (record.approval) {
      statements.push({
        sql: 'UPDATE agent_calls SET approval = ? WHERE id = ?',
        params: [json(record.approval), record.id]
      });
      if (record.approval.status === 'pending')
        statements.push(
          this.emitStatements(
            run.id,
            'call.approval_requested',
            { callId: record.id, requestDigest: record.approval.requestDigest },
            input.now
          )
        );
    }
    statements.push({
      sql: 'INSERT INTO agent_outbox (run_id, call_id, generation, created_at) VALUES (?, ?, ?, ?)',
      params: [input.runId, input.callId, run.leaseGeneration, iso(input.now)]
    });
    return { statements, record };
  }

  async saveCheckpoint(input: {
    id: string;
    runId: string;
    generation: number;
    state: unknown;
    reason: string;
    now: Date;
  }): Promise<CheckpointRecord> {
    await this.database.transaction([
      {
        sql: 'INSERT INTO agent_checkpoints (id, run_id, generation, state, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        params: [
          input.id,
          input.runId,
          input.generation,
          json(input.state),
          input.reason,
          iso(input.now)
        ]
      }
    ]);
    return {
      id: input.id,
      runId: input.runId,
      generation: input.generation,
      state: input.state,
      reason: input.reason,
      createdAt: input.now
    };
  }

  async getCheckpoint(checkpointId: string): Promise<CheckpointRecord | null> {
    const result = await this.database.query('SELECT * FROM agent_checkpoints WHERE id = ?', [
      checkpointId
    ]);
    const row = result.rows[0] as CheckpointRow | undefined;
    return row ? toCheckpoint(row) : null;
  }

  async listCheckpoints(runId: string, limit = 50): Promise<CheckpointRecord[]> {
    const result = await this.database.query(
      'SELECT * FROM agent_checkpoints WHERE run_id = ? ORDER BY created_at, id LIMIT ?',
      [runId, limit]
    );
    return result.rows.map((row) => toCheckpoint(row as CheckpointRow));
  }

  async createCall(input: CreateCallInput): Promise<CreateCallResult> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const outcome = await this.runLock(
        input.runId,
        async (): Promise<CreateCallResult | 'retry'> => {
          const row = await this.loadRun(input.runId);
          if (!row)
            return { outcome: 'rejected', reason: 'run-missing' } satisfies CreateCallResult;
          const runRecord = toRun(row);
          if (row.status !== 'running')
            return { outcome: 'rejected', reason: 'run-not-active' } satisfies CreateCallResult;
          if (runRecord.barrier.active)
            return { outcome: 'rejected', reason: 'barrier-active' } satisfies CreateCallResult;
          const duplicate = await this.database.query(
            'SELECT 1 FROM agent_calls WHERE run_id = ? AND idempotency_key = ?',
            [input.runId, input.idempotencyKey]
          );
          if (duplicate.rows.length)
            return { outcome: 'rejected', reason: 'duplicate' } satisfies CreateCallResult;
          if (!checkCallBudget(runRecord, input.now).ok)
            return { outcome: 'rejected', reason: 'budget' } satisfies CreateCallResult;
          const task = await this.database.query(
            'SELECT id FROM agent_tasks WHERE run_id = ? ORDER BY created_at LIMIT 1',
            [input.runId]
          );
          const taskId = (task.rows[0] as { id: string } | undefined)?.id;
          if (!taskId) throw new Error(`Run ${input.runId} has no task`);
          const inserted = this.insertCallStatements(runRecord, input, taskId);
          try {
            await this.database.transaction([
              ...this.ownerGuardStatements(false),
              {
                sql: 'SELECT 1 FROM agent_calls WHERE run_id = ? AND idempotency_key = ?',
                params: [input.runId, input.idempotencyKey],
                expectRows: 0
              },
              ...inserted.statements,
              {
                // Additive usage: no read-modify-write of the whole JSON value.
                sql: `UPDATE agent_runs SET usage = json_set(usage, '$.callsCreated',
                COALESCE(json_extract(usage, '$.callsCreated'), 0) + 1), updated_at = ?
              WHERE id = ? AND status = 'running' AND driver_version = ?`,
                params: [iso(input.now), input.runId, runRecord.driverVersion],
                expectRows: 1
              }
            ]);
          } catch (error) {
            if (isCasFailure(error)) return 'retry';
            throw error;
          }
          return { outcome: 'created', call: inserted.record } satisfies CreateCallResult;
        }
      );
      if (outcome !== 'retry') return outcome;
    }
    return { outcome: 'rejected', reason: 'run-not-active' } satisfies CreateCallResult;
  }

  async listCalls(
    runId: string,
    statuses?: CallRecord['status'][],
    filter?: { kind: CallRecord['kind']; generation: number; round: number }
  ): Promise<CallRecord[]> {
    const params: SqliteValue[] = [runId];
    let clause = '';
    if (statuses?.length) {
      params.push(...statuses);
      clause += ` AND status IN (${statuses.map(() => '?').join(',')})`;
    }
    if (filter) {
      params.push(filter.kind, filter.generation, String(filter.round));
      clause +=
        " AND kind = ? AND generation = ? AND CAST(json_extract(input, '$.round') AS TEXT) = ?";
    }
    const result = await this.database.query(
      `SELECT * FROM agent_calls WHERE run_id = ? ${clause} ORDER BY created_at, id`,
      params
    );
    return result.rows.map((row) => toCall(row as CallRow));
  }

  private async readNativeInputFacts(runId: string): Promise<NativeWorkingInputFact[] | null> {
    const result = await this.database.query(
      `SELECT input_id, input_seq, content, accepted_at, processed_at, session_event_seq, processed_event_seq
       FROM agent_run_inputs WHERE run_id = ? AND role = 'user' ORDER BY input_seq`,
      [runId]
    );
    return result.rows.map((row) => {
      const fact = row as {
        input_id: string;
        input_seq: number;
        content: string;
        accepted_at: string | null;
        processed_at: string | null;
        session_event_seq: number | null;
        processed_event_seq: number | null;
      };
      return {
        inputId: fact.input_id,
        inputSeq: num(fact.input_seq),
        text: fact.content,
        accepted: fact.accepted_at !== null,
        processed: fact.processed_at !== null,
        sessionEventSeq: fact.session_event_seq === null ? null : num(fact.session_event_seq),
        processedEventSeq: fact.processed_event_seq === null ? null : num(fact.processed_event_seq)
      } satisfies NativeWorkingInputFact;
    });
  }

  private projectIdentity(row: RunRow): WorkingRunIdentity {
    return workingRunIdentity(toRun(row));
  }

  private projectAdoption(row: RunRow): RunWorkingSnapshot['inputAdoption'] {
    const state = JSON.parse(row.driver_state) as Record<string, unknown> | null;
    const valid =
      state !== null &&
      (state.version === undefined ||
        state.version === null ||
        typeof state.version === 'number') &&
      typeof state.iteration === 'number' &&
      Array.isArray(state.transcript) &&
      Array.isArray(state.pendingTools) &&
      (state.phase === 'model' || state.phase === 'tools' || state.phase === 'done') &&
      (state.finalOutput === null || typeof state.finalOutput === 'string');
    return valid
      ? {
          coverage: 'driver-recorded',
          adopted: readSteers(state!.adoptedSteers),
          pending: readSteers(state!.pendingSteers)
        }
      : { coverage: 'unavailable', adopted: [], pending: [] };
  }

  async getWorkingIdentity(runId: string): Promise<WorkingRunIdentity | null> {
    const row = await this.readRunRow(runId);
    return row ? this.projectIdentity(row) : null;
  }

  async getWorkingQuery(runId: string) {
    const row = await this.readRunRow(runId);
    if (!row) return null;
    const input = JSON.parse(row.input) as { prompt?: string };
    const nativeInputs =
      decodeExecutionKind(row.execution_kind) === 'harness'
        ? await this.readNativeInputFacts(runId)
        : null;
    return {
      run: this.projectIdentity(row),
      prompt: input.prompt ?? '',
      inputAdoption:
        nativeInputs === null ? this.projectAdoption(row) : nativeWorkingInputAdoption(nativeInputs)
    };
  }

  async installSessionAuthorityHandoffFence(
    migrations: Pick<SqliteDriverPort, 'migrate'>
  ): Promise<void> {
    await migrations.migrate(
      'run-session-authority-fence',
      1,
      ['INSERT', 'UPDATE'].map((operation) => ({
        sql: `CREATE TRIGGER agent_runs_session_authority_${operation.toLowerCase()} BEFORE ${operation} ON agent_runs
        WHEN NEW.session_id IS NOT NULL AND EXISTS(
          SELECT 1 FROM sync_handoffs h JOIN sync_handoff_local_owners o ON o.transfer_id=h.transfer_id
          WHERE h.resource_kind='session' AND h.resource_id=NEW.session_id AND o.tenant_id=NEW.tenant_id AND o.role='source'
          AND h.phase IN ('freezing','snapshot-ready','target-prepared','source-sealed','target-active','completed'))
        BEGIN SELECT RAISE(ABORT,'session_authority_frozen_or_sealed'); END`
      }))
    );
  }

  /** The original execution owner attests that resource migration cannot leave a live writer behind. */
  async assertSessionAuthorityHandoffReady(tenantId: string, sessionId: string): Promise<void> {
    const rows = (
      await this.database.query('SELECT id FROM agent_runs WHERE tenant_id=? AND session_id=?', [
        tenantId,
        sessionId
      ])
    ).rows;
    for (const row of rows)
      await this.runLock(String(row.id), async () => {
        const run = await this.getRun(String(row.id));
        if (!run || !['canceled', 'failed', 'succeeded'].includes(run.status) || run.barrier.active)
          throw new Error('session_handoff_runs_unsettled');
        const checks = await this.database.transaction([
          {
            sql: "SELECT 1 FROM agent_attempts WHERE run_id=? AND status IN ('in-flight','external-unknown') LIMIT 1",
            params: [run.id]
          },
          {
            sql: "SELECT 1 FROM agent_call_correlations WHERE run_id=? AND (dispatch_state NOT IN ('completed','refused','superseded') OR (kind='tool' AND dispatch_state='completed' AND json_extract(receipt,'$.outcome')='cancelled')) LIMIT 1",
            params: [run.id]
          },
          {
            sql: 'SELECT 1 FROM agent_session_mappings WHERE run_id=? AND released_at IS NULL LIMIT 1',
            params: [run.id]
          },
          {
            sql: "SELECT 1 FROM agent_calls WHERE run_id=? AND status IN ('intended','dispatched','unknown') LIMIT 1",
            params: [run.id]
          }
        ]);
        if (checks.some((result) => result.rows.length))
          throw new Error('session_handoff_reconciliation_required');
      });
  }

  async sealRemoteContinuation(input: SealRemoteRunContinuationInput) {
    return this.runLock(input.runId, async () => {
      const run = await this.getRun(input.runId);
      if (
        !run ||
        run.tenantId !== input.tenantId ||
        run.input.principal?.subject.kind !== 'user' ||
        run.input.principal.subject.id !== input.userId
      )
        throw new Error('run_continuation_not_owned');
      const prior = (
        await this.database.query(
          "SELECT state FROM agent_checkpoints WHERE run_id=? AND reason='sealed-remote-continuation-v1' ORDER BY created_at LIMIT 1",
          [run.id]
        )
      ).rows[0];
      if (prior) {
        const snapshot = readRemoteRunContinuation(JSON.parse(String(prior.state)));
        if (
          snapshot.sourceGrantId !== input.sourceGrantId ||
          snapshot.targetScope !== input.targetScope ||
          snapshot.delegationId !== input.delegationId ||
          snapshot.sourceDeviceId !== input.sourceDeviceId ||
          snapshot.targetDeviceId !== input.targetDeviceId
        )
          throw new Error('run_continuation_already_sealed');
        return snapshot;
      }
      const targetCapabilities = new Set(
        PeerTaskLimitsSchema.shape.capabilities.unwrap().parse(input.targetCapabilities)
      );
      if (
        !run.sessionId ||
        !['canceled', 'failed', 'succeeded'].includes(run.status) ||
        run.barrier.active
      )
        throw new Error('run_continuation_not_stopped');
      const unresolved = await this.database.transaction([
        {
          sql: "SELECT 1 FROM agent_attempts WHERE run_id=? AND status IN ('in-flight','external-unknown') LIMIT 1",
          params: [run.id]
        },
        {
          sql: "SELECT 1 FROM agent_call_correlations WHERE run_id=? AND (dispatch_state NOT IN ('completed','refused','superseded') OR (kind='tool' AND dispatch_state='completed' AND json_extract(receipt,'$.outcome')='cancelled')) LIMIT 1",
          params: [run.id]
        },
        {
          sql: 'SELECT 1 FROM agent_session_mappings WHERE run_id=? AND released_at IS NULL LIMIT 1',
          params: [run.id]
        },
        {
          sql: "SELECT 1 FROM agent_runs WHERE parent_run_id=? AND status IN ('pending','running','canceling') LIMIT 1",
          params: [run.id]
        },
        {
          sql: "SELECT 1 FROM agent_calls WHERE run_id=? AND status IN ('intended','dispatched','unknown') LIMIT 1",
          params: [run.id]
        }
      ]);
      if (unresolved.some((page) => page.rows.length))
        throw new Error('run_continuation_reconciliation_required');
      const working = await this.getWorkingSnapshot(run.id);
      if (
        !working ||
        working.inputAdoption.pending.length ||
        working.calls.some(
          (call) => !['succeeded', 'failed', 'canceled', 'refused'].includes(call.status)
        )
      )
        throw new Error('run_continuation_reconciliation_required');
      if (!Number.isSafeInteger(input.maxCalls) || input.maxCalls < 1)
        throw new Error('run_continuation_budget_invalid');
      const remaining =
        run.budget.maxCalls === null
          ? Infinity
          : run.budget.maxCalls - run.usage.callsCreated - (run.usage.childCallsReserved ?? 0);
      const maxCalls = Math.min(input.maxCalls, remaining);
      const deadlineAt = Math.min(input.deadlineAt, runDeadlineAt(run) ?? Infinity);
      if (maxCalls < 1 || deadlineAt < Date.now() + 1000)
        throw new Error('run_continuation_budget_exhausted');
      const receipts = [];
      for (const call of working.calls) {
        const evidence =
          call.status === 'succeeded' ? await this.readToolEvidence(run.id, call.callId) : null;
        if (call.status === 'succeeded' && !evidence)
          throw new Error('run_continuation_evidence_unavailable');
        receipts.push({
          callId: call.callId,
          tool: call.tool,
          status: call.status as 'succeeded' | 'failed' | 'canceled' | 'refused',
          recordedAt: call.recordedAt,
          evidence
        });
      }
      const snapshot = sealRemoteRunContinuation({
        version: 'sealed-remote-continuation-v1',
        checkpointId: newEntityId(),
        sourceRunId: run.id,
        sourceSessionId: run.sessionId,
        sourceGrantId: input.sourceGrantId,
        sourceDeviceId: input.sourceDeviceId,
        targetDeviceId: input.targetDeviceId,
        targetScope: input.targetScope,
        delegationId: input.delegationId,
        sealedAt: new Date().toISOString(),
        prompt: working.prompt,
        history: input.history,
        ...(input.contentRefs ? { contentRefs: input.contentRefs } : {}),
        receipts,
        adoptedInputs: [...working.inputAdoption.adopted],
        // Preserve the full source binding in its original ledger. Only authority
        // available on this explicitly selected target can continue on this seal.
        capabilities:
          run.binding?.tools
            .map((tool) => tool.capability)
            .filter((capability) => targetCapabilities.has(capability)) ?? [],
        maxCalls,
        maxAttemptsPerCall: run.budget.maxAttemptsPerCall,
        deadlineAt
      });
      await this.database.transaction([
        {
          sql: 'SELECT id FROM agent_runs WHERE id=? AND status=? AND driver_version=?',
          params: [run.id, run.status, run.driverVersion],
          expectRows: 1
        },
        {
          sql: 'INSERT INTO agent_checkpoints(id,run_id,generation,state,reason,created_at) VALUES(?,?,?,?,?,?)',
          params: [
            snapshot.checkpointId,
            run.id,
            run.leaseGeneration,
            JSON.stringify(snapshot),
            snapshot.version,
            snapshot.sealedAt
          ]
        }
      ]);
      return snapshot;
    });
  }

  async getWorkingSnapshot(runId: string): Promise<RunWorkingSnapshot | null> {
    const row = await this.readRunRow(runId);
    if (!row) return null;
    const kind = decodeExecutionKind(row.execution_kind);
    if (kind !== 'legacy' && kind !== 'harness') return null;
    let calls: WorkingCallFact[];
    if (kind === 'harness') {
      const rows = await this.database.query(
        `SELECT call_id, provider_or_tool, dispatch_state, receipt, receipt_recorded_at, intent_recorded_at
         FROM agent_call_correlations WHERE run_id = ? AND kind = 'tool'`,
        [runId]
      );
      calls = rows.rows.map((raw) => {
        const c = raw as {
          call_id: string;
          provider_or_tool: string;
          dispatch_state: string;
          receipt: string | null;
          receipt_recorded_at: string | null;
          intent_recorded_at: string;
        };
        const receipt = parse<{ outcome?: string; result?: { value?: { steps?: unknown } } }>(
          c.receipt
        );
        let status: WorkingCallFact['status'];
        if (c.dispatch_state === 'in-flight') status = 'running';
        else if (c.dispatch_state === 'refused') status = 'refused';
        else if (c.dispatch_state === 'completed')
          status =
            receipt?.outcome === 'succeeded'
              ? 'succeeded'
              : receipt?.outcome === 'failed'
                ? 'failed'
                : receipt?.outcome === 'cancelled'
                  ? 'canceled'
                  : 'unknown';
        else status = 'unknown';
        return {
          callId: c.call_id,
          tool: c.provider_or_tool,
          generation: null,
          status,
          recordedAt: (c.receipt_recorded_at ?? c.intent_recorded_at)!,
          plan:
            c.dispatch_state === 'completed' &&
            receipt?.outcome === 'succeeded' &&
            (c.provider_or_tool === 'agent.plan' || c.provider_or_tool === 'agent.finish')
              ? (receipt!.result?.value?.steps ?? null)
              : null
        } satisfies WorkingCallFact;
      });
    } else {
      const rows = await this.database.query(
        `SELECT id, capability_id, generation, status, updated_at, result FROM agent_calls
         WHERE run_id = ? AND kind = 'tool'`,
        [runId]
      );
      calls = rows.rows.map((raw) => {
        const c = raw as {
          id: string;
          capability_id: string;
          generation: number;
          status: CallRecord['status'];
          updated_at: string;
          result: string | null;
        };
        const result = parse<{ steps?: unknown }>(c.result);
        return {
          callId: c.id,
          tool: c.capability_id,
          generation: num(c.generation),
          status:
            c.status === 'intended' ? 'pending' : c.status === 'dispatched' ? 'running' : c.status,
          recordedAt: c.updated_at,
          plan:
            c.status === 'succeeded' &&
            (c.capability_id === 'agent.plan' || c.capability_id === 'agent.finish')
              ? (result?.steps ?? null)
              : null
        } satisfies WorkingCallFact;
      });
    }
    const nativeInputs = kind === 'harness' ? await this.readNativeInputFacts(runId) : null;
    return {
      run: this.projectIdentity(row),
      prompt: (JSON.parse(row.input) as { prompt?: string }).prompt ?? '',
      inputAdoption:
        nativeInputs === null
          ? this.projectAdoption(row)
          : nativeWorkingInputAdoption(nativeInputs),
      calls: calls.map((fact) => ({ ...fact, recordedAt: new Date(fact.recordedAt).toISOString() }))
    };
  }

  async listNativeDiscoveredTools(runId: string): Promise<string[]> {
    const { rows } = await this.database.query(
      `SELECT json_extract(receipt,'$.result.value.loadedTools') AS names FROM agent_call_correlations
       WHERE run_id=? AND kind='tool' AND provider_or_tool='tools.load'
         AND dispatch_state='completed' AND json_type(intent,'$.notDispatched') IS NULL
         AND json_extract(intent,'$.executionPin.capability')='tools.load'
         AND json_type(intent,'$.executionPin.operation') IS NULL
         AND json_extract(receipt,'$.outcome')='succeeded'
         AND json_extract(receipt,'$.toolResultVersion')='native-tool-result-v1'
         AND json_type(receipt,'$.result.isError')='false'
         AND json_extract(receipt,'$.result.value.toolDiscovery')='catalog-v2'
         AND json_type(receipt,'$.result.value.loadedTools')='array'
       ORDER BY receipt_recorded_at DESC, call_id`,
      [runId]
    );
    return rows.flatMap((row) =>
      (JSON.parse(row.names as string) as unknown[]).filter(
        (name): name is string => typeof name === 'string'
      )
    );
  }

  async listNativeToolResults(runId: string, tools?: readonly string[]) {
    if (tools?.length === 0) return [];
    const filter = tools ? ' AND provider_or_tool IN (' + tools.map(() => '?').join(',') + ')' : '';
    const rows = await this.database.query(
      `SELECT call_id, provider_or_tool, intent, receipt, receipt_recorded_at
        FROM agent_call_correlations WHERE run_id = ? AND kind = 'tool' AND dispatch_state = 'completed'
          AND json_extract(receipt, '$.outcome') = 'succeeded'
          ${filter}
        ORDER BY receipt_recorded_at DESC, call_id`,
      [runId, ...(tools ?? [])]
    );
    return rows.rows.map((raw) => {
      const row = raw as {
        call_id: string;
        provider_or_tool: string;
        intent: string | null;
        receipt: string | null;
        receipt_recorded_at: string;
      };
      const intent = parse<{ arguments?: Record<string, unknown> }>(row.intent);
      const receipt = parse<{ result?: { value?: unknown } }>(row.receipt);
      return {
        callId: row.call_id,
        tool: row.provider_or_tool,
        arguments: intent?.arguments ?? {},
        value: receipt?.result?.value,
        recordedAt: new Date(row.receipt_recorded_at)
      };
    });
  }

  async readToolEvidence(runId: string, callId: string): Promise<RunToolEvidence | null> {
    // Resolve identities before transferring bodies: the PG CTE translated
    // verbatim (jsonb accessors become json_extract). Exact-id candidates are
    // unconstrained until the final join, so a non-tool exact match yields no
    // row, and an exact+prefixed pair is ambiguous.
    const result = await this.database.query(
      `WITH run AS (SELECT id, execution_kind FROM agent_runs WHERE id = ?),
      candidates AS (
        SELECT c.id AS id, 0 AS native FROM agent_calls c JOIN run r ON r.id = c.run_id
        WHERE (r.execution_kind IS NULL OR r.execution_kind = 'legacy')
          AND (c.id = ? OR (json_extract(c.input, '$.toolCallId') = ? AND c.kind = 'tool' AND c.status = 'succeeded'
            AND NOT EXISTS (SELECT 1 FROM agent_calls exact WHERE exact.run_id = ? AND exact.id = ?)))
        UNION ALL
        SELECT c.call_id AS id, 1 AS native FROM agent_call_correlations c JOIN run r ON r.id = c.run_id
        WHERE r.execution_kind = 'harness' AND (c.call_id = ? OR (c.call_id = 'tool:' || ?
          AND NOT EXISTS (SELECT 1 FROM agent_call_correlations exact WHERE exact.run_id = ? AND exact.call_id = ?)))
      ), unique_match AS (SELECT *, count(*) OVER () AS matches FROM candidates)
      SELECT m.native, c.id AS call_id, c.capability_id AS tool, c.input, c.result, m.matches
        FROM unique_match m JOIN agent_calls c ON NOT m.native AND c.id = m.id AND c.run_id = ?
        WHERE m.matches = 1 AND c.kind = 'tool' AND c.status = 'succeeded'
      UNION ALL
      SELECT m.native, c.call_id, c.provider_or_tool, c.intent, c.receipt, m.matches
        FROM unique_match m JOIN agent_call_correlations c ON m.native AND c.call_id = m.id AND c.run_id = ?
        WHERE m.matches = 1 AND c.kind = 'tool' AND c.dispatch_state = 'completed'
          AND json_extract(c.receipt, '$.outcome') = 'succeeded'
      UNION ALL
      SELECT 0, NULL, NULL, NULL, NULL, 2 FROM unique_match WHERE matches > 1 LIMIT 2`,
      [runId, callId, callId, runId, callId, callId, callId, runId, callId, runId, runId]
    );
    if (result.rows.some((row) => Number((row as { matches: number }).matches) > 1))
      throw new Error('tool_result_ambiguous');
    const raw = result.rows[0] as
      | {
          native: number;
          call_id: string;
          tool: string;
          input: string | null;
          result: string | null;
        }
      | undefined;
    if (!raw) return null;
    if (!raw.native)
      return legacyToolEvidence({
        id: raw.call_id,
        capabilityId: raw.tool,
        input: JSON.parse(raw.input!),
        result: parse(raw.result)
      });
    const intent = parse<{ arguments?: Record<string, unknown> }>(raw.input);
    const receipt = parse<{ result?: { value?: unknown } }>(raw.result);
    return nativeToolEvidence({
      callId: raw.call_id,
      tool: raw.tool,
      arguments: intent?.arguments,
      value: receipt?.result?.value
    });
  }

  async readNativeToolFailure(runId: string, callId: string): Promise<RunToolEvidence | null> {
    const result = await this.database.query(
      `SELECT c.call_id, c.provider_or_tool, c.intent, c.receipt FROM agent_call_correlations c
       JOIN agent_runs r ON r.id = c.run_id WHERE r.id = ? AND r.execution_kind = 'harness'
       AND c.kind = 'tool' AND c.dispatch_state = 'completed' AND json_extract(c.receipt, '$.outcome') = 'failed'
       AND (c.call_id = ? OR (c.call_id = 'tool:' || ? AND NOT EXISTS (
         SELECT 1 FROM agent_call_correlations exact WHERE exact.run_id = ? AND exact.call_id = ?)))`,
      [runId, callId, callId, runId, callId]
    );
    if (result.rows.length !== 1) return null;
    const row = result.rows[0] as {
      call_id: string;
      provider_or_tool: string;
      intent: string | null;
      receipt: string | null;
    };
    const failure = parse<{
      result?: { isError?: boolean; content?: unknown; error?: { info?: unknown } };
    }>(row.receipt)?.result;
    if (
      failure?.isError !== true ||
      !Array.isArray(failure.content) ||
      !failure.content.length ||
      failure.content.some(
        (block: unknown) =>
          !block ||
          typeof block !== 'object' ||
          !('type' in block) ||
          (block as { type: string }).type !== 'text' ||
          !('text' in block) ||
          typeof (block as { text: unknown }).text !== 'string'
      )
    )
      return null;
    return {
      ...nativeFailureInfo(failure.error?.info),
      callId: row.call_id,
      tool: row.provider_or_tool,
      arguments:
        parse<{ arguments?: Record<string, unknown> }>(row.intent)?.arguments === undefined
          ? null
          : {
              content: json(parse<{ arguments: Record<string, unknown> }>(row.intent)!.arguments),
              encoding: 'stored-json'
            },
      result: {
        content: (failure.content as { text: string }[]).map((block) => block.text).join(''),
        encoding: 'text'
      }
    };
  }

  async changeApprovalMode(input: ApprovalModeChange): Promise<ApprovalModeChangeResult> {
    return this.runLock(input.runId, async () => {
      const row = await this.loadRun(input.runId);
      const run = row ? toRun(row) : null;
      const result = checkApprovalModeChange(run, input);
      if (result.outcome === 'rejected') return result;
      if (!(await this.revalidateSessionRun(input.runId)).ok)
        return { outcome: 'rejected', reason: 'stale' };
      if (result.outcome === 'duplicate') return result;
      const calls = await this.listCalls(input.runId);
      run!.approvalPolicy = {
        mode: result.mode,
        revision: result.revision,
        updatedAt: input.now.toISOString(),
        updatedBy: input.principal.subject.id
      };
      const statements: SqliteStatement[] = [
        ...this.ownerGuardStatements(false),
        {
          sql: 'UPDATE agent_runs SET approval_policy = ?, driver_version = driver_version + 1, updated_at = ? WHERE id = ? AND driver_version = ?',
          params: [json(run!.approvalPolicy), iso(input.now), input.runId, run!.driverVersion],
          expectRows: 1
        }
      ];
      for (const call of calls) {
        if (!reconcileCallApproval(run!, call, input.now)) continue;
        statements.push(
          {
            sql: 'UPDATE agent_calls SET approval = ?, updated_at = ?, deadline_at = ? WHERE id = ?',
            params: [
              json(call.approval),
              iso(input.now),
              graphDeadlineAfterApproval(run!, call, input.now, calls)
                ? iso(graphDeadlineAfterApproval(run!, call, input.now, calls)!)
                : null,
              call.id
            ]
          },
          this.emitStatements(
            run!.id,
            'call.approval_decided',
            { callId: call.id, ...call.approval! },
            input.now
          )
        );
      }
      const allowedEffects = JSON.stringify(allowedToolEffectsForMode(result.mode));
      statements.push(
        {
          sql: `UPDATE agent_run_tool_approvals SET status = 'approved', decided_at = ?, decided_by = ?
            WHERE run_id = ? AND policy_revision IS NOT NULL AND status = 'pending' AND expires_at > ?
              AND COALESCE(reason,'') NOT IN ('mandatory-confirmation','delegation-required')
              AND COALESCE(policy_side_effect,'external-unknown') IN (SELECT value FROM json_each(?))`,
          params: [
            iso(input.now),
            MODE_CHANGE_APPROVER + input.principal.subject.id,
            input.runId,
            iso(input.now),
            allowedEffects
          ]
        },
        {
          sql: `UPDATE agent_run_tool_approvals SET status = 'pending', decided_at = NULL, decided_by = NULL, policy_revision = ?
            WHERE run_id = ? AND policy_revision IS NOT NULL AND status = 'approved'
              AND (decided_by LIKE 'policy:mode-change:%' OR decided_by LIKE 'policy:recheck:%' OR decided_by LIKE 'policy:tool-review:%') AND expires_at > ?
              AND COALESCE(policy_side_effect,'external-unknown') NOT IN (SELECT value FROM json_each(?))
              AND NOT EXISTS (SELECT 1 FROM agent_call_correlations c
                WHERE c.run_id = ? AND c.call_id = 'tool:' || agent_run_tool_approvals.call_id)`,
          params: [result.revision, input.runId, iso(input.now), allowedEffects, input.runId]
        },
        this.emitStatements(
          run!.id,
          'run.approval_mode_changed',
          { ...run!.approvalPolicy! },
          input.now
        )
      );
      try {
        await this.database.transaction(statements);
      } catch (error) {
        if (isCasFailure(error)) return { outcome: 'rejected', reason: 'stale' };
        throw error;
      }
      return result;
    });
  }

  async decideApprovalWithAuthorization(
    input: ApprovalDecisionInput,
    persist: (
      run: RunRecord,
      call: CallRecord,
      outcome: 'decided' | 'duplicate'
    ) => Promise<import('@keeco/storage/driver').SqliteDriverStatement[]>
  ) {
    return this.decideApproval(input, persist);
  }

  async decideApproval(
    input: ApprovalDecisionInput,
    persistAuthorization?: (
      run: RunRecord,
      call: CallRecord,
      outcome: 'decided' | 'duplicate'
    ) => Promise<import('@keeco/storage/driver').SqliteDriverStatement[]>
  ): Promise<ApprovalDecisionResult> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const outcome = await this.runLock(
        input.runId,
        async (): Promise<ApprovalDecisionResult | 'retry'> => {
          const row = await this.loadRun(input.runId);
          const callResult = await this.database.query(
            'SELECT * FROM agent_calls WHERE id = ? AND run_id = ?',
            [input.callId, input.runId]
          );
          const callRow = callResult.rows[0] as CallRow | undefined;
          const result = decideCallApproval(
            row ? toRun(row) : null,
            callRow ? toCall(callRow) : null,
            input
          );
          const authorization =
            (result.outcome === 'decided' || result.outcome === 'duplicate') && persistAuthorization
              ? await persistAuthorization(toRun(row!), toCall(callRow!), result.outcome)
              : [];
          if (result.outcome !== 'decided') {
            if (authorization.length) await this.database.transaction(authorization);
            return result;
          }
          const calls = await this.listCalls(input.runId);
          try {
            await this.database.transaction([
              ...this.ownerGuardStatements(false),
              ...authorization,
              {
                sql: `UPDATE agent_calls SET approval = ?, updated_at = ?, deadline_at = ?
              WHERE id = ? AND json_extract(approval, '$.status') = 'pending'`,
                params: [
                  json(result.approval),
                  iso(input.now),
                  graphDeadlineAfterApproval(toRun(row!), toCall(callRow!), input.now, calls)
                    ? iso(
                        graphDeadlineAfterApproval(toRun(row!), toCall(callRow!), input.now, calls)!
                      )
                    : null,
                  input.callId
                ],
                expectRows: 1
              },
              this.emitStatements(
                input.runId,
                'call.approval_decided',
                { callId: input.callId, ...result.approval },
                input.now
              )
            ]);
          } catch (error) {
            if (isCasFailure(error)) return 'retry';
            throw error;
          }
          return result;
        }
      );
      if (outcome !== 'retry') return outcome;
    }
    // The guarded update keeps losing: re-classify on fresh state and report it.
    const row = await this.loadRun(input.runId);
    const callResult = await this.database.query(
      'SELECT * FROM agent_calls WHERE id = ? AND run_id = ?',
      [input.callId, input.runId]
    );
    const callRow = callResult.rows[0] as CallRow | undefined;
    return decideCallApproval(row ? toRun(row) : null, callRow ? toCall(callRow) : null, input);
  }

  async claimDispatch(input: {
    workerId: string;
    leaseTtlMs: number;
    now: Date;
    skipUnserviceable?: boolean;
    canServeRun?: (run: RunRecord) => boolean;
    recheckApproval?: (
      run: RunRecord,
      call: CallRecord
    ) => Promise<import('../domain/approval.js').ApprovalWaiver | null>;
    selectTarget?: (info: { call: CallRecord; run: RunRecord }) => {
      id: string;
      kind: 'local-trusted' | 'sandbox' | 'remote-device';
    } | null;
  }): Promise<DispatchClaim | null> {
    // Voided entries (rewound/canceled branch) are consumed and skipped so they
    // never strand later dispatchable work behind them.
    const skipped: number[] = [];
    for (let scanned = 0; scanned < 256; scanned++) {
      const composition = this.compositionWhere('r.');
      const candidate = await this.database.query(
        `SELECT o.id, o.call_id, o.run_id FROM agent_outbox o
         JOIN agent_runs r ON r.id = o.run_id
         LEFT JOIN resource_run_dispatch_fairness fair
           ON fair.actor = COALESCE(json_extract(r.binding, '$.principal.subject.id'),
             json_extract(r.input, '$.principal.subject.id'), r.tenant_id)
         WHERE r.${OWNS_EXECUTION} AND o.claimed = 0 ${skipped.length ? `AND o.id NOT IN (${skipped.map(() => '?').join(',')})` : ''}
           ${composition.sql}
           ${bridgeExclusion('r.')}
         ORDER BY fair.served_at IS NOT NULL, fair.served_at, o.id LIMIT 1`,
        [...skipped, ...composition.params]
      );
      const entry = candidate.rows[0] as
        { id: number; call_id: string; run_id: string } | undefined;
      if (!entry) return null;
      const claimed = await this.runLock(
        entry.run_id,
        async (): Promise<
          { advanced: false; abort?: true } | ({ advanced: true } & DispatchClaim)
        > => {
          // Claim the entry and read call/run in one batch — the CAS on `claimed`
          // means a competing dispatcher's entry is rolled back whole.
          const snapshot = await this.database
            .transaction([
              {
                sql: 'UPDATE agent_outbox SET claimed = 1, claimed_by = ?, claimed_at = ? WHERE id = ? AND claimed = 0',
                params: [input.workerId, iso(input.now), entry.id],
                expectRows: 1
              },
              { sql: 'SELECT * FROM agent_calls WHERE id = ?', params: [entry.call_id] },
              { sql: 'SELECT * FROM agent_runs WHERE id = ?', params: [entry.run_id] }
            ])
            .catch((error: unknown) => {
              if (isCasFailure(error)) return null;
              throw error;
            });
          if (!snapshot) return { advanced: false };
          const callRow = snapshot[1]!.rows[0] as CallRow | undefined;
          const runRow = snapshot[2]!.rows[0] as RunRow | undefined;
          // Missing ledger rows abort dispatch entirely (PG returns null).
          if (!callRow || !runRow) return { advanced: false, abort: true };
          const unclaim = () =>
            this.database.transaction([
              {
                sql: 'UPDATE agent_outbox SET claimed = 0, claimed_by = NULL, claimed_at = NULL WHERE id = ?',
                params: [entry.id]
              }
            ]);
          if (input.canServeRun && !input.canServeRun(toRun(runRow))) {
            await unclaim();
            return { advanced: false };
          }
          if (
            callRow.status !== 'intended' ||
            runRow.status !== 'running' ||
            JSON.parse(runRow.barrier).active ||
            callRow.generation !== runRow.lease_generation
          )
            // Consumed: the voided entry never dispatches again.
            return { advanced: false };
          const runRecord = toRun(runRow);
          const callRecord = toCall(callRow);
          if (
            shouldRecheckCallApproval(callRecord) &&
            input.recheckApproval &&
            recheckUnstartedCallApproval(
              runRecord,
              callRecord,
              await input.recheckApproval(runRecord, callRecord),
              input.now
            )
          ) {
            await this.database.transaction([
              {
                sql: "UPDATE agent_calls SET approval=?,updated_at=? WHERE id=? AND status='intended' AND approval IS ?",
                params: [
                  json(callRecord.approval),
                  iso(input.now),
                  callRecord.id,
                  callRow.approval
                ],
                expectRows: 1
              },
              this.emitStatements(
                runRecord.id,
                callRecord.approval?.status === 'pending'
                  ? 'call.approval_requested'
                  : 'call.approval_decided',
                { callId: callRecord.id, ...callRecord.approval },
                input.now
              )
            ]);
          }
          if (
            callRecord.approval?.status === 'pending' ||
            (callRecord.approval && runDeadlineExceeded(runRecord, input.now))
          ) {
            if (runDeadlineExceeded(runRecord, input.now)) {
              const active = await this.database.query(
                "SELECT 1 FROM agent_attempts WHERE run_id = ? AND status = 'in-flight' LIMIT 1",
                [entry.run_id]
              );
              if (!active.rows.length) {
                await this.database
                  .transaction([
                    {
                      sql: "UPDATE agent_calls SET status = 'canceled', updated_at = ? WHERE run_id = ? AND status = 'intended'",
                      params: [iso(input.now), entry.run_id]
                    },
                    {
                      sql: "UPDATE agent_outbox SET claimed = 1, claimed_by = 'approval-deadline', claimed_at = ? WHERE run_id = ? AND claimed = 0",
                      params: [iso(input.now), entry.run_id]
                    },
                    {
                      sql: "UPDATE agent_runs SET status = 'failed', failure = ?, updated_at = ? WHERE id = ? AND status = 'running'",
                      params: [
                        json({
                          code: 'budget_exhausted',
                          message:
                            'Run deadline expired while awaiting tool approval; declare a larger submission.budget.runDeadlineMs for this lane to continue longer'
                        }),
                        iso(input.now),
                        entry.run_id
                      ],
                      expectRows: 1
                    },
                    this.emitStatements(
                      entry.run_id,
                      'run.failed',
                      { code: 'budget_exhausted' },
                      input.now
                    )
                  ])
                  .catch((error: unknown) => {
                    if (isCasFailure(error)) return;
                    throw error;
                  });
                return { advanced: false };
              }
            }
            await unclaim();
            return { advanced: false };
          }
          // A PRESENT selector returning null means "no admissible target" — that
          // is 'unassigned' and the caller refuses with zero execution.
          const selected = input.selectTarget
            ? input.selectTarget({ call: callRecord, run: runRecord })
            : ({ id: 'local-trusted', kind: 'local-trusted' } as const);
          if (!selected && input.skipUnserviceable) {
            await unclaim();
            return { advanced: false };
          }
          const target = selected ?? null;
          const attemptId = newEntityId();
          const leaseExpiresAt = new Date(input.now.getTime() + input.leaseTtlMs);
          const claimedInput = claimModelInput(callRecord, input.now, attemptId);
          const inputChanged = claimedInput !== callRecord.input;
          const attempt: AttemptRecord = {
            id: attemptId,
            callId: callRow.id,
            runId: entry.run_id,
            generation: runRecord.leaseGeneration,
            targetId: target?.id ?? 'unassigned',
            status: 'in-flight',
            leaseExpiresAt,
            dispatchedAt: input.now,
            settledAt: null,
            receipt: null
          };
          const proceed = await this.database
            .transaction([
              {
                sql: `INSERT INTO resource_run_dispatch_fairness (actor, served_at)
                SELECT COALESCE(json_extract(binding, '$.principal.subject.id'),
                  json_extract(input, '$.principal.subject.id'), tenant_id), ?
                FROM agent_runs WHERE id = ?
                ON CONFLICT(actor) DO UPDATE SET served_at = excluded.served_at`,
                params: [iso(input.now), entry.run_id]
              },
              {
                sql: `INSERT INTO agent_attempts (id, call_id, run_id, generation, target_id, status,
                lease_expires_at, dispatched_at, settled_at, receipt)
              VALUES (?, ?, ?, ?, ?, 'in-flight', ?, ?, NULL, NULL)`,
                params: [
                  attemptId,
                  entry.call_id,
                  entry.run_id,
                  runRecord.leaseGeneration,
                  target?.id ?? 'unassigned',
                  iso(leaseExpiresAt),
                  iso(input.now)
                ]
              },
              {
                sql: `UPDATE agent_calls SET status = 'dispatched', attempt_count = attempt_count + 1,
                updated_at = ?${inputChanged ? ', input = ?' : ''} WHERE id = ? AND status = 'intended'`,
                params: inputChanged
                  ? [iso(input.now), json(claimedInput), entry.call_id]
                  : [iso(input.now), entry.call_id],
                expectRows: 1
              },
              {
                sql: `UPDATE agent_runs SET usage = json_set(usage, '$.attemptsCreated',
                COALESCE(json_extract(usage, '$.attemptsCreated'), 0) + 1), updated_at = ? WHERE id = ?`,
                params: [iso(input.now), entry.run_id]
              }
            ])
            .then(() => true)
            .catch((error: unknown) => {
              if (isCasFailure(error)) return false;
              throw error;
            });
          if (!proceed) return { advanced: false };
          const call: CallRecord = {
            ...callRecord,
            input: claimedInput,
            status: 'dispatched',
            attemptCount: callRecord.attemptCount + 1
          };
          const command: ExecutionCommand = {
            callId: call.id,
            attemptId,
            leaseGeneration: runRecord.leaseGeneration,
            capabilityId: call.capabilityId,
            capabilityVersion: call.capabilityVersion,
            input: call.input,
            idempotencyKey: call.idempotencyKey,
            deadlineMs: modelInputDeadlineMs(call, input.now),
            authorization: {
              tenantId: runRecord.tenantId,
              workspaceId: runRecord.workspaceId,
              subject: `run:${runRecord.id}`,
              grants: [call.capabilityId]
            },
            target: { id: target?.id ?? 'unassigned', kind: target?.kind ?? 'local-trusted' }
          };
          return { advanced: true, command, attempt, call, run: runRecord };
        }
      );
      if (claimed.advanced) return claimed;
      if (claimed.abort) return null;
      // Consumed (voided/refused) or unserviceable entries are skipped for good;
      // unclaimed-but-skippable ones keep their outbox row for the recovery path.
      skipped.push(entry.id);
    }
    return null;
  }

  async transitionModelInput(input: ModelInputTransition): Promise<CallRecord | null> {
    const snapshot = structuredClone(input);
    // The transition is scoped by the attempt's run: derive it first, then hold
    // that run's lock across read-verify-write (PG locks attempt+call+run).
    const locate = await this.database.query('SELECT run_id FROM agent_attempts WHERE id = ?', [
      snapshot.attemptId
    ]);
    const runId = (locate.rows[0] as { run_id: string } | undefined)?.run_id;
    if (!runId) return null;
    return this.runLock(runId, async () => {
      const snapshotRows = await this.database.transaction([
        { sql: 'SELECT * FROM agent_attempts WHERE id = ?', params: [snapshot.attemptId] },
        {
          sql: 'SELECT * FROM agent_calls WHERE id = (SELECT call_id FROM agent_attempts WHERE id = ?)',
          params: [snapshot.attemptId]
        },
        { sql: 'SELECT * FROM agent_runs WHERE id = ?', params: [runId] }
      ]);
      const attemptRow = snapshotRows[0]!.rows[0] as AttemptRow | undefined;
      const callRow = snapshotRows[1]!.rows[0] as CallRow | undefined;
      const runRow = snapshotRows[2]!.rows[0] as RunRow | undefined;
      if (!attemptRow || !callRow || !runRow) return null;
      if (!(await this.revalidateSessionRun(runId)).ok) return null;
      const changed = modelInputTransition(
        toRun(runRow),
        toCall(callRow),
        toAttempt(attemptRow),
        snapshot
      );
      if (!changed) return null;
      try {
        await this.database.transaction([
          ...this.ownerGuardStatements(false),
          {
            sql: 'UPDATE agent_calls SET input = ?, updated_at = ? WHERE id = ? AND input = ? AND status = ?',
            params: [
              json(changed.input),
              iso(snapshot.now),
              callRow.id,
              callRow.input,
              'dispatched'
            ],
            expectRows: 1
          },
          this.emitStatements(
            runRow.id,
            snapshot.action.kind === 'replace'
              ? 'context.input_reassembled'
              : 'context.executor_entered',
            changed.event,
            snapshot.now
          )
        ]);
      } catch (error) {
        if (isCasFailure(error)) return null;
        throw error;
      }
      return { ...toCall(callRow), input: changed.input, updatedAt: snapshot.now };
    });
  }

  async renewDispatchLease(input: {
    attemptId: string;
    generation: number;
    leaseTtlMs: number;
    now: Date;
  }): Promise<boolean> {
    const attempt = await this.database.query('SELECT run_id FROM agent_attempts WHERE id = ?', [
      input.attemptId
    ]);
    const runId = (attempt.rows[0] as { run_id: string } | undefined)?.run_id;
    if (!runId || !(await this.revalidateSessionRun(runId)).ok) return false;
    const leaseExpiresAt = new Date(input.now.getTime() + input.leaseTtlMs);
    // Generation-fenced renewal: an expired lease belongs to the recovery
    // scan — renewal never revives it.
    try {
      await this.database.transaction([
        {
          sql: `UPDATE agent_attempts AS a SET lease_expires_at = ?
          WHERE a.id = ? AND a.status = 'in-flight' AND a.generation = ?
            AND a.lease_expires_at > ?
            AND EXISTS (SELECT 1 FROM agent_calls c WHERE c.id = a.call_id AND c.status = 'dispatched')
            AND EXISTS (SELECT 1 FROM agent_runs r WHERE r.id = a.run_id AND r.status = 'running'
              AND r.lease_generation = ?)`,
          params: [
            iso(leaseExpiresAt),
            input.attemptId,
            input.generation,
            iso(input.now),
            input.generation
          ],
          expectRows: 1
        }
      ]);
      return true;
    } catch (error) {
      if (isCasFailure(error)) return false;
      throw error;
    }
  }

  private sessionPeerAuthorization: ((evidence: unknown) => Promise<boolean>) | undefined;
  private sessionPeerCommitGuard: ((evidence: unknown) => SqliteStatement | null) | undefined;
  bindPeerSessionAuthorization(
    check: (evidence: unknown) => Promise<boolean>,
    commitGuard?: (evidence: unknown) => SqliteStatement | null
  ) {
    this.sessionPeerAuthorization = check;
    this.sessionPeerCommitGuard = commitGuard;
    return () => {
      if (this.sessionPeerAuthorization === check) {
        this.sessionPeerAuthorization = undefined;
        this.sessionPeerCommitGuard = undefined;
      }
    };
  }

  /** SQL guards for an already admitted native local operation. Session predicates stay
   * with their existing ledger owner and are rechecked in each resource write batch. */
  async nativeSessionSubjectGuards(run: RunRecord): Promise<SqliteStatement[] | null> {
    const subject = (await this.sessions?.nativeSubjectGuards?.(run)) ?? null;
    const peer = run.input.principal?.peerAccess;
    if (!peer) return subject;
    // Only a grant authority in this database can protect the resource commit.
    const guard = this.sessionPeerCommitGuard?.(peer);
    return subject?.length && guard ? [...subject, { ...guard, beforeCommit: true }] : null;
  }

  async nativeUseGuards(
    reference: import('@keeco/contracts').NativeToolDispatchReference,
    subjectPolicy?: (run: RunRecord) => Promise<readonly SqliteStatement[] | null>
  ): Promise<SqliteStatement[]> {
    const run = await this.getRun(reference.runId);
    if (
      !run ||
      !(await this.readNativeToolDispatch(reference)) ||
      !(await this.revalidateSessionRun(run.id)).ok
    )
      throw new Error('native_tool_dispatch_stale');
    if (run.input.principal?.peerAccess)
      throw new Error('application_execution_subject_unavailable');
    const needsSubject =
      run.input.sessionContext?.executionOptions?.taskMode ||
      run.input.principal?.source === 'automation';
    const subjectGuards = needsSubject
      ? ((await this.nativeSessionSubjectGuards(run)) ?? (await subjectPolicy?.(run)))
      : undefined;
    if (needsSubject && !subjectGuards?.length)
      throw new Error('application_execution_subject_unavailable');
    const guards: SqliteStatement[] = [
      { ...nativeToolDispatchQuery(reference, true), expectRows: 1 },
      ...(subjectGuards ?? [])
    ];
    const row = await this.readRunRow(run.id);
    if (!row) throw new Error('native_tool_dispatch_stale');
    guards.push({
      sql: 'SELECT id FROM agent_runs WHERE id=? AND approval_policy IS ?',
      params: [run.id, row.approval_policy],
      expectRows: 1
    });
    if (run.sessionId) {
      if (!this.sessions) throw new Error('session_ledger_unavailable');
      const statements = this.sessions.revalidateStatements(run);
      const results = await this.database.transaction(statements);
      if (results[0]?.rows[0]?.['peer_access'] != null)
        throw new Error('application_execution_subject_unavailable');
      for (const statement of statements) {
        const result = await this.database.query(statement.sql, statement.params);
        if (!result.rows.length) {
          guards.push({ ...statement, expectRows: 0 });
          continue;
        }
        const columns = Object.keys(result.rows[0]!);
        if (columns.some((column) => !/^[a-z_][a-z0-9_]*$/.test(column)))
          throw new Error('session_guard_columns_invalid');
        const aggregate = `SELECT json_group_array(json_object(${columns.map((column) => `'${column}',${column}`).join(',')})) AS snapshot FROM (${statement.sql})`;
        const snapshot = (await this.database.query(aggregate, statement.params)).rows[0]![
          'snapshot'
        ];
        guards.push({
          sql: `SELECT 1 FROM (${aggregate}) WHERE snapshot=?`,
          params: [...(statement.params ?? []), snapshot!],
          expectRows: 1
        });
      }
    }
    const deadline = runDeadlineAt(run);
    if (deadline !== null)
      guards.push({
        sql: "SELECT 1 WHERE julianday('now')<julianday(?)",
        params: [new Date(deadline).toISOString()],
        expectRows: 1
      });
    return guards;
  }

  async revalidateSessionRun(
    runId: string,
    expectedSessionId?: string
  ): Promise<{ ok: true } | { ok: false; reason: string; message: string }> {
    // Each check still reads live authority. Avoid transporting and decoding the
    // full transcript/driver state hundreds of times while validating long history.
    const result = await this.database.query(
      `SELECT id, tenant_id, workspace_id, idempotency_key, binding,
        session_id, session_stop_epoch, run_role,
        json_extract(input, '$.principal') AS principal,
        json_remove(json_extract(input, '$.sessionContext'), '$.sections') AS session_context
       FROM agent_runs WHERE id = ?`,
      [runId]
    );
    const row = result.rows[0] as
      | (Pick<
          RunRow,
          | 'id'
          | 'tenant_id'
          | 'workspace_id'
          | 'idempotency_key'
          | 'binding'
          | 'session_id'
          | 'session_stop_epoch'
          | 'run_role'
        > & { principal: string | null; session_context: string | null })
      | undefined;
    if (!row)
      return { ok: false, reason: 'run_missing', message: '会话执行授权已失效，已停止继续派发。' };
    if (expectedSessionId !== undefined && row.session_id !== expectedSessionId)
      return {
        ok: false,
        reason: 'session_binding_mismatch',
        message: '会话执行授权已失效，已停止继续派发。'
      };
    if (row.session_id === null) return { ok: true };
    if (!this.sessions)
      // Fail-closed: session runs need the session ledger queries.
      return {
        ok: false,
        reason: 'session_ledger_unavailable',
        message: '会话执行授权已失效，已停止继续派发。'
      };
    const record: SessionRunRevalidation = {
      id: row.id,
      tenantId: row.tenant_id,
      workspaceId: row.workspace_id,
      idempotencyKey: row.idempotency_key,
      binding: parse(row.binding),
      sessionId: row.session_id,
      sessionStopEpoch: row.session_stop_epoch,
      ...(row.run_role === null
        ? {}
        : { runRole: row.run_role as NonNullable<SessionRunRevalidation['runRole']> }),
      input: {
        ...(row.principal === null ? {} : { principal: JSON.parse(row.principal) }),
        ...(row.session_context === null ? {} : { sessionContext: JSON.parse(row.session_context) })
      }
    };
    const results = await this.database.transaction(this.sessions.revalidateStatements(record));
    const peerEvidence = results[0]?.rows[0]?.['peer_access'];
    if (peerEvidence != null && !this.sessionPeerAuthorization)
      return {
        ok: false,
        reason: 'peer_session_authorization_unavailable',
        message: '暂时无法核验远端会话授权，请恢复连接后重试。'
      };
    if (
      peerEvidence != null &&
      !(await this.sessionPeerAuthorization!(JSON.parse(String(peerEvidence))))
    )
      return {
        ok: false,
        reason: 'peer_session_authorization_revoked',
        message: '远端会话授权已失效，已停止继续派发。'
      };
    const verdict = this.sessions.interpretRevalidate(record, results);
    if (!verdict.ok) return verdict;
    const context = record.input.sessionContext!;
    if (
      !(await authorizeMeetingResearch(
        async (sql, values) => (await this.database.query(sql, values)).rows,
        row.session_id,
        context.answeringInputSeq ?? context.sourceInputSeq,
        context.executionOptions?.taskMode
      ))
    )
      return {
        ok: false,
        reason: 'meeting_research_source_changed',
        message: '会议依据或会后跟进授权已变化。'
      };
    return verdict;
  }

  async releaseDispatchLease(input: {
    attemptId: string;
    generation: number;
    now: Date;
  }): Promise<boolean> {
    try {
      await this.database.transaction([
        {
          sql: `UPDATE agent_attempts AS a SET lease_expires_at = MIN(a.lease_expires_at, ?)
          WHERE a.id = ? AND a.status = 'in-flight' AND a.generation = ?
            AND EXISTS (SELECT 1 FROM agent_calls c WHERE c.id = a.call_id AND c.status = 'dispatched')
            AND EXISTS (SELECT 1 FROM agent_runs r WHERE r.id = a.run_id AND r.lease_generation = ?)`,
          params: [iso(input.now), input.attemptId, input.generation, input.generation],
          expectRows: 1
        }
      ]);
      return true;
    } catch (error) {
      if (isCasFailure(error)) return false;
      throw error;
    }
  }

  async applyReceipt(input: {
    attemptId: string;
    receipt: ExecutionReceipt;
    authorization?: { subject: string };
    now: Date;
  }): Promise<ApplyReceiptResult> {
    return this.runLock(await this.attemptRunId(input.attemptId), async () => {
      const snapshot = await this.database.transaction([
        { sql: 'SELECT * FROM agent_attempts WHERE id = ?', params: [input.attemptId] },
        {
          sql: 'SELECT * FROM agent_calls WHERE id = (SELECT call_id FROM agent_attempts WHERE id = ?)',
          params: [input.attemptId]
        },
        {
          sql: 'SELECT * FROM agent_runs WHERE id = (SELECT run_id FROM agent_attempts WHERE id = ?)',
          params: [input.attemptId]
        }
      ]);
      const attemptRow = snapshot[0]!.rows[0] as AttemptRow | undefined;
      if (!attemptRow) throw new Error('Attempt not found');
      const callRow = snapshot[1]!.rows[0] as CallRow | undefined;
      const runRow = snapshot[2]!.rows[0] as RunRow | undefined;
      if (attemptRow.status !== 'in-flight') {
        // E01 R: an identical redelivery is a duplicate; a LATER real outcome is
        // archived as fact (event only).
        if (input.receipt.outcome === attemptRow.status)
          return {
            result: 'duplicate',
            attempt: toAttempt(attemptRow)
          } satisfies ApplyReceiptResult;
        await this.database.transaction([
          this.emitStatements(
            attemptRow.run_id,
            'attempt.late_receipt_archived',
            {
              attemptId: attemptRow.id,
              callId: attemptRow.call_id,
              settledOutcome: attemptRow.status,
              lateOutcome: input.receipt.outcome
            },
            input.now
          )
        ]);
        if (!callRow) throw new Error('Ledger references missing records');
        return {
          result: 'archived',
          attempt: toAttempt(attemptRow),
          reason: 'attempt-settled',
          call: toCall(callRow)
        } satisfies ApplyReceiptResult;
      }
      if (!callRow || !runRow) throw new Error('Ledger references missing records');
      const statements: SqliteStatement[] = [
        ...this.ownerGuardStatements(false),
        {
          sql: "UPDATE agent_attempts SET status = ?, settled_at = ?, receipt = ? WHERE id = ? AND status = 'in-flight'",
          params: [input.receipt.outcome, iso(input.now), json(input.receipt), input.attemptId],
          expectRows: 1
        }
      ];
      const settled: AttemptRecord = {
        ...toAttempt(attemptRow),
        status: input.receipt.outcome,
        settledAt: input.now,
        receipt: input.receipt
      };
      if (
        attemptRow.generation !== runRow.lease_generation ||
        callRow.generation !== runRow.lease_generation ||
        callRow.status !== 'dispatched'
      ) {
        statements.push(
          this.emitStatements(
            attemptRow.run_id,
            'attempt.receipt-archived',
            { attemptId: attemptRow.id, callId: callRow.id, outcome: input.receipt.outcome },
            input.now
          )
        );
        await this.database.transaction(statements);
        return {
          result: 'archived',
          attempt: settled,
          reason: callRow.status !== 'dispatched' ? 'call-inactive' : 'stale-generation',
          call: toCall(callRow)
        } satisfies ApplyReceiptResult;
      }
      // A failed/canceled model dispatch can still own real streamed text.
      let callResult: Record<string, unknown> | null =
        callRow.kind === 'model'
          ? ((input.receipt.output as Record<string, unknown> | undefined) ?? null)
          : null;
      let callError: { code: string; message: string } | null = null;
      let callStatus: CallRecord['status'];
      switch (input.receipt.outcome) {
        case 'succeeded':
          callStatus = 'succeeded';
          callResult = (input.receipt.output as Record<string, unknown>) ?? {};
          break;
        case 'failed':
          callStatus = 'failed';
          callError = input.receipt.error ?? { code: 'unknown', message: 'Failed' };
          break;
        case 'timed-out':
          callStatus = 'failed';
          callError = { code: 'timed_out', message: 'Attempt timed out' };
          break;
        case 'canceled':
          callStatus = 'canceled';
          break;
        case 'external-unknown':
          // E01 R: settles the call UNKNOWN — never a fabricated 'failed'.
          callStatus = 'unknown';
          callError = input.receipt.error ?? {
            code: 'external_unknown',
            message: 'No terminal evidence for the external effect'
          };
          break;
      }
      const inFlightNow = await this.database.query(
        "SELECT 1 FROM agent_attempts WHERE run_id = ? AND status = 'in-flight' AND id <> ? LIMIT 1",
        [attemptRow.run_id, input.attemptId]
      );
      const remainingInFlight = inFlightNow.rows.length > 0;
      statements.push(
        {
          sql: 'UPDATE agent_calls SET status = ?, result = ?, error = ?, updated_at = ? WHERE id = ?',
          params: [callStatus, json(callResult), json(callError), iso(input.now), callRow.id]
        },
        this.emitStatements(
          attemptRow.run_id,
          'call.settled',
          { callId: callRow.id, outcome: input.receipt.outcome },
          input.now
        )
      );
      const finalizeCancel = runRow.status === 'canceling' && !remainingInFlight;
      if (finalizeCancel)
        statements.push(
          {
            sql: "UPDATE agent_runs SET status = 'canceled', updated_at = ? WHERE id = ? AND status = 'canceling'",
            params: [iso(input.now), attemptRow.run_id]
          },
          this.emitStatements(attemptRow.run_id, 'run.canceled', { via: 'receipt' }, input.now)
        );
      try {
        await this.database.transaction(statements);
      } catch (error) {
        if (isCasFailure(error))
          return { result: 'duplicate', attempt: settled } satisfies ApplyReceiptResult;
        throw error;
      }
      const callUpdated: CallRecord = {
        ...toCall(callRow),
        status: callStatus,
        result: callResult,
        error: callError,
        updatedAt: input.now
      };
      return finalizeCancel
        ? ({
            result: 'settled',
            call: callUpdated,
            run: toRun({ ...runRow!, status: 'canceled' }),
            runFinalized: true
          } satisfies ApplyReceiptResult)
        : ({
            result: 'settled',
            call: callUpdated,
            run: toRun(runRow!),
            runFinalized: false
          } satisfies ApplyReceiptResult);
    });
  }

  private async attemptRunId(attemptId: string): Promise<string> {
    const result = await this.database.query('SELECT run_id FROM agent_attempts WHERE id = ?', [
      attemptId
    ]);
    const runId = (result.rows[0] as { run_id: string } | undefined)?.run_id;
    return runId ?? attemptId;
  }

  async cancelRun(runId: string, now: Date, expectedVersion?: number): Promise<CancelResult> {
    return this.runLock(runId, async () => {
      const row = await this.loadRun(runId);
      if (!row) return { outcome: 'rejected', reason: 'run-missing' } satisfies CancelResult;
      if (expectedVersion !== undefined && row.driver_version !== expectedVersion)
        return { outcome: 'rejected', reason: 'version-conflict' } satisfies CancelResult;
      if (isTerminalRun(row.status))
        return { outcome: 'rejected', reason: 'terminal' } satisfies CancelResult;
      // Undispatched intents are dropped outright; dispatched calls stay open so
      // their receipts can record what the executor actually did before converging.
      const inFlight = await this.database.query(
        "SELECT 1 FROM agent_attempts WHERE run_id = ? AND status = 'in-flight' LIMIT 1",
        [runId]
      );
      const alreadyCanceling = row.status === 'canceling';
      const target = inFlight.rows.length ? 'canceling' : 'canceled';
      if (!alreadyCanceling) assertTransition(row.status, 'canceling');
      if (target === 'canceled') assertTransition('canceling', 'canceled');
      try {
        await this.database.transaction([
          ...this.ownerGuardStatements(false),
          {
            sql: "UPDATE agent_calls SET status = 'canceled', updated_at = ? WHERE run_id = ? AND status = 'intended'",
            params: [iso(now), runId]
          },
          {
            sql: "UPDATE agent_outbox SET claimed = 1, claimed_by = 'cancel', claimed_at = ? WHERE run_id = ? AND claimed = 0",
            params: [iso(now), runId]
          },
          {
            sql: 'UPDATE agent_runs SET status = ?, driver_version = driver_version + 1, updated_at = ? WHERE id = ? AND status = ? AND driver_version = ?',
            params: [target, iso(now), runId, row.status, row.driver_version],
            expectRows: 1
          },
          ...(!alreadyCanceling || target === 'canceled'
            ? [
                this.emitStatements(
                  runId,
                  target === 'canceling' ? 'run.cancel_requested' : 'run.canceled',
                  {},
                  now
                )
              ]
            : [])
        ]);
      } catch (error) {
        if (isCasFailure(error))
          return { outcome: 'rejected', reason: 'version-conflict' } satisfies CancelResult;
        throw error;
      }
      const updated = await this.readRunRow(runId);
      return { outcome: target, run: toRun(updated!) } satisfies CancelResult;
    });
  }

  async extendRunBudget(
    runId: string,
    minRunDeadlineMs: number,
    now: Date
  ): Promise<ExtendRunBudgetResult> {
    if (!Number.isFinite(minRunDeadlineMs) || minRunDeadlineMs <= 0) {
      throw new TypeError('extendRunBudget: minRunDeadlineMs must be a positive finite number');
    }
    return this.runLock(runId, async () => {
      const row = await this.loadRun(runId);
      if (!row)
        return { outcome: 'rejected', reason: 'run-missing' } satisfies ExtendRunBudgetResult;
      if (isTerminalRun(row.status))
        return { outcome: 'rejected', reason: 'terminal' } satisfies ExtendRunBudgetResult;
      const budget = JSON.parse(row.budget) as RunRecord['budget'];
      const current = budget.runDeadlineMs ?? null;
      // Monotonic ensure: unbounded stays unbounded, a larger enforced value
      // stays, and only a raise writes. The raise mutates the ENFORCED
      // budget column — never input, so the submit idempotency digest and
      // R01's duplicate/conflict split are untouched (the audited-override
      // discipline approval_mode changes established: driver_version CAS +
      // event in the same transaction).
      if (current === null || current >= minRunDeadlineMs) {
        return { outcome: 'extended', runDeadlineMs: current } satisfies ExtendRunBudgetResult;
      }
      const next = { ...budget, runDeadlineMs: minRunDeadlineMs };
      try {
        await this.database.transaction([
          ...this.ownerGuardStatements(false),
          {
            sql: 'UPDATE agent_runs SET budget = ?, driver_version = driver_version + 1, updated_at = ? WHERE id = ? AND driver_version = ?',
            params: [json(next), iso(now), runId, row.driver_version],
            expectRows: 1
          },
          this.emitStatements(
            runId,
            'run.budget_extended',
            { from: current, to: minRunDeadlineMs },
            now
          )
        ]);
      } catch (error) {
        // Same discipline as cancelRun: a lost version race is not a verdict
        // about the run, and the caller's monotonic ensure is safe to re-drive.
        if (isCasFailure(error))
          return {
            outcome: 'rejected',
            reason: 'version-conflict'
          } satisfies ExtendRunBudgetResult;
        throw error;
      }
      return {
        outcome: 'extended',
        runDeadlineMs: minRunDeadlineMs
      } satisfies ExtendRunBudgetResult;
    });
  }

  async refuseQueuedRun(
    runId: string,
    now: Date,
    failure: { code: RunFailureCode; message: string }
  ): Promise<{ refused: boolean }> {
    return this.runLock(runId, async () => {
      const row = await this.loadRun(runId);
      if (!row || row.status !== 'pending') return { refused: false };
      assertTransition('pending', 'failed');
      try {
        await this.database.transaction([
          ...this.ownerGuardStatements(false),
          {
            sql: "UPDATE agent_runs SET status = 'failed', failure = ?, driver_version = driver_version + 1, updated_at = ? WHERE id = ? AND status = 'pending'",
            params: [json(failure), iso(now), runId],
            expectRows: 1
          },
          this.emitStatements(runId, 'run.refused', { code: failure.code }, now)
        ]);
      } catch (error) {
        if (isCasFailure(error)) return { refused: false };
        throw error;
      }
      return { refused: true };
    });
  }

  async rewindRun(runId: string, checkpointId: string, now: Date): Promise<RewindResult> {
    return this.runLock(runId, async () => {
      const row = await this.loadRun(runId);
      if (!row) return { outcome: 'rejected', reason: 'run-missing' } satisfies RewindResult;
      if (isTerminalRun(row.status))
        return { outcome: 'rejected', reason: 'terminal' } satisfies RewindResult;
      if (JSON.parse(row.barrier).active)
        return { outcome: 'rejected', reason: 'barrier-active' } satisfies RewindResult;
      const checkpointRows = await this.database.query(
        'SELECT * FROM agent_checkpoints WHERE id = ?',
        [checkpointId]
      );
      const checkpointRow = checkpointRows.rows[0] as CheckpointRow | undefined;
      if (!checkpointRow)
        return { outcome: 'rejected', reason: 'checkpoint-missing' } satisfies RewindResult;
      if (checkpointRow.run_id !== runId)
        return { outcome: 'rejected', reason: 'checkpoint-foreign' } satisfies RewindResult;
      const nextGeneration = row.lease_generation + 1;
      // Old in-flight attempts stay open: their late receipts must be archived
      // as facts, not silently discarded as duplicates.
      try {
        await this.database.transaction([
          ...this.ownerGuardStatements(false),
          {
            sql: "UPDATE agent_calls SET status = 'canceled', updated_at = ? WHERE run_id = ? AND status IN ('intended', 'dispatched')",
            params: [iso(now), runId]
          },
          {
            sql: "UPDATE agent_outbox SET claimed = 1, claimed_by = 'rewind', claimed_at = ? WHERE run_id = ? AND claimed = 0",
            params: [iso(now), runId]
          },
          {
            sql: `UPDATE agent_runs SET lease_generation = ?, driver_state = ?, driver_version = driver_version + 1,
              barrier = ?, updated_at = ? WHERE id = ? AND lease_generation = ? AND status = ? AND driver_version = ?`,
            params: [
              nextGeneration,
              checkpointRow.state,
              json({ active: false, reason: 'rewound', targetCheckpointId: checkpointId }),
              iso(now),
              runId,
              row.lease_generation,
              row.status,
              row.driver_version
            ],
            expectRows: 1
          },
          this.emitStatements(
            runId,
            'run.rewound',
            { checkpointId, generation: nextGeneration },
            now
          )
        ]);
      } catch (error) {
        if (isCasFailure(error)) {
          const fresh = await this.loadRun(runId);
          if (fresh && isTerminalRun(fresh.status))
            return { outcome: 'rejected', reason: 'terminal' } satisfies RewindResult;
          throw error;
        }
        throw error;
      }
      const updated = await this.readRunRow(runId);
      return {
        outcome: 'rewound',
        run: toRun(updated!),
        checkpoint: toCheckpoint(checkpointRow)
      } satisfies RewindResult;
    });
  }

  async listActiveRunIds(limit: number): Promise<string[]> {
    // PG parity: scans tolerate a draining composition owner (assert with
    // lock=false, allowDraining=true in pg.ts) while mutators stay strict.
    if (this.ownerGuardStatements(true).length)
      await this.database.transaction(this.ownerGuardStatements(true));
    const composition = this.compositionWhere('');
    const result = await this.database.query(
      `SELECT id FROM agent_runs WHERE ${OWNS_EXECUTION} AND status IN ('pending', 'running', 'canceling')
         ${composition.sql}
         ${bridgeExclusion('')}
       ORDER BY created_at, id LIMIT ?`,
      [...composition.params, limit]
    );
    return result.rows.map((row) => (row as { id: string }).id);
  }

  async recoverExpired(input: {
    now: Date;
    limit: number;
    canServeRun?: (run: RunRecord) => boolean;
    recheckApproval?: (
      run: RunRecord,
      call: CallRecord
    ) => Promise<import('../domain/approval.js').ApprovalWaiver | null>;
  }): Promise<RecoveryAction[]> {
    const composition = this.compositionWhere('r.');
    const candidates = await this.database.query(
      `SELECT a.id, a.run_id FROM agent_attempts a
       JOIN agent_runs r ON r.id = a.run_id
       WHERE r.${OWNS_EXECUTION} AND a.status = 'in-flight' AND a.lease_expires_at <= ?
         ${composition.sql}
         ${bridgeExclusion('r.')}
       ORDER BY a.dispatched_at LIMIT ?`,
      [iso(input.now), ...composition.params, input.limit]
    );
    const actions: RecoveryAction[] = [];
    for (const raw of candidates.rows as { id: string; run_id: string }[]) {
      const action = await this.runLock(raw.run_id, async (): Promise<RecoveryAction> => {
        const snapshot = await this.database.transaction([
          { sql: 'SELECT * FROM agent_attempts WHERE id = ?', params: [raw.id] },
          {
            sql: 'SELECT * FROM agent_calls WHERE id = (SELECT call_id FROM agent_attempts WHERE id = ?)',
            params: [raw.id]
          },
          {
            sql: 'SELECT * FROM agent_runs WHERE id = (SELECT run_id FROM agent_attempts WHERE id = ?)',
            params: [raw.id]
          },
          {
            sql: "SELECT 1 FROM agent_attempts WHERE run_id = (SELECT run_id FROM agent_attempts WHERE id = ?) AND status = 'in-flight' AND id <> ?",
            params: [raw.id, raw.id]
          }
        ]);
        const attemptRow = snapshot[0]!.rows[0] as AttemptRow | undefined;
        const callRow = snapshot[1]!.rows[0] as CallRow | undefined;
        const runRow = snapshot[2]!.rows[0] as RunRow | undefined;
        const otherInFlight = snapshot[3]!.rows.length > 0;
        if (
          !attemptRow ||
          attemptRow.status !== 'in-flight' ||
          attemptRow.lease_expires_at > iso(input.now) ||
          !callRow ||
          !runRow
        )
          return { action: 'skipped', runId: raw.run_id } satisfies RecoveryAction;
        if (input.canServeRun && !input.canServeRun(toRun(runRow)))
          return { action: 'skipped', runId: attemptRow.run_id } satisfies RecoveryAction;
        const runRecord = toRun(runRow);
        const stale: SqliteStatement = {
          sql: "UPDATE agent_attempts SET status = 'stale', settled_at = ? WHERE id = ? AND status = 'in-flight' AND lease_expires_at <= ?",
          params: [iso(input.now), attemptRow.id, iso(input.now)],
          expectRows: 1
        };
        const statements: SqliteStatement[] = [...this.ownerGuardStatements(true), stale];
        const emit = (type: string, payload: Record<string, unknown>) =>
          this.emitStatements(attemptRow.run_id, type, payload, input.now);
        if (callRow.status !== 'dispatched') {
          if (runRow.status === 'canceling' && !otherInFlight) {
            statements.push(
              {
                sql: "UPDATE agent_runs SET status = 'canceled', updated_at = ? WHERE id = ? AND status = 'canceling'",
                params: [iso(input.now), attemptRow.run_id]
              },
              emit('run.canceled', { via: 'lease-expiry' })
            );
          }
          try {
            await this.database.transaction(statements);
          } catch (error) {
            if (isCasFailure(error)) return { action: 'skipped', runId: attemptRow.run_id };
            throw error;
          }
          return { action: 'skipped', runId: attemptRow.run_id } satisfies RecoveryAction;
        }
        // A durable rejection proves this attempt could not cross admission.
        if (parse<CallRecord['approval']>(callRow.approval)?.status === 'rejected') {
          const error = { code: 'tool_approval_rejected', message: 'Tool call was rejected' };
          const targetStatus = runRow.status === 'canceling' ? 'canceled' : 'failed';
          statements.push(
            {
              sql: 'UPDATE agent_calls SET status = ?, error = ?, updated_at = ? WHERE id = ?',
              params: [targetStatus, json(error), iso(input.now), callRow.id]
            },
            emit('call.failed', { callId: callRow.id, code: error.code })
          );
          if (runRow.status === 'canceling' && !otherInFlight) {
            statements.push(
              {
                sql: "UPDATE agent_runs SET status = 'canceled', updated_at = ? WHERE id = ? AND status = 'canceling'",
                params: [iso(input.now), attemptRow.run_id]
              },
              emit('run.canceled', { via: 'rejected-approval-recovery' })
            );
            await this.database.transaction(statements).catch((error: unknown) => {
              if (!isCasFailure(error)) throw error;
            });
            return { action: 'run-canceled', runId: attemptRow.run_id } satisfies RecoveryAction;
          }
          await this.database.transaction(statements).catch((error: unknown) => {
            if (!isCasFailure(error)) throw error;
          });
          return {
            action: 'call-failed',
            runId: attemptRow.run_id,
            callId: callRow.id,
            code: error.code
          } satisfies RecoveryAction;
        }
        const deadlineExceeded = runDeadlineExceeded(runRecord, input.now);
        const decision =
          deadlineExceeded && callRow.side_effect === 'none'
            ? 'fail-run'
            : callRow.side_effect === 'external-unknown'
              ? 'unknown'
              : 'retry';
        if (decision === 'unknown') {
          statements.push(
            {
              sql: "UPDATE agent_calls SET status = 'unknown', updated_at = ? WHERE id = ?",
              params: [iso(input.now), callRow.id]
            },
            emit('call.side-effect-unknown', { callId: callRow.id })
          );
          if (
            runRow.status === 'running' &&
            (JSON.parse(runRow.driver_state) as { version?: string } | null)?.version ===
              GRAPH_DRIVER_VERSION
          ) {
            await this.database.transaction(statements).catch((error: unknown) => {
              if (!isCasFailure(error)) throw error;
            });
            return {
              action: 'call-failed',
              runId: attemptRow.run_id,
              callId: callRow.id,
              code: 'unknown_side_effect'
            } satisfies RecoveryAction;
          }
          assertTransition(runRow.status, 'failed');
          const failure = {
            code: 'unknown_side_effect' as RunFailureCode,
            message: `Call ${callRow.id} expired with unknown external side effect`
          };
          statements.push(
            {
              sql: "UPDATE agent_runs SET status = 'failed', failure = ?, updated_at = ? WHERE id = ? AND status = ?",
              params: [json(failure), iso(input.now), attemptRow.run_id, runRow.status]
            },
            emit('run.failed', { code: failure.code })
          );
          await this.database.transaction(statements).catch((error: unknown) => {
            if (!isCasFailure(error)) throw error;
          });
          return {
            action: 'run-failed',
            runId: attemptRow.run_id,
            ...failure
          } satisfies RecoveryAction;
        }
        if (runRow.status === 'canceling') {
          // A canceling run never re-queues work: the expired attempt's call
          // converges to canceled once nothing is in flight.
          statements.push({
            sql: "UPDATE agent_calls SET status = 'canceled', updated_at = ? WHERE id = ?",
            params: [iso(input.now), callRow.id]
          });
          if (!otherInFlight) {
            statements.push(
              {
                sql: "UPDATE agent_runs SET status = 'canceled', updated_at = ? WHERE id = ? AND status = 'canceling'",
                params: [iso(input.now), attemptRow.run_id]
              },
              emit('run.canceled', { via: 'lease-expiry' })
            );
            await this.database.transaction(statements).catch((error: unknown) => {
              if (!isCasFailure(error)) throw error;
            });
            return { action: 'run-canceled', runId: attemptRow.run_id } satisfies RecoveryAction;
          }
          await this.database.transaction(statements).catch((error: unknown) => {
            if (!isCasFailure(error)) throw error;
          });
          return { action: 'skipped', runId: attemptRow.run_id } satisfies RecoveryAction;
        }
        if (decision === 'fail-run') {
          const callError = { code: 'deadline_exceeded', message: 'Run deadline exceeded' };
          const failure = {
            code: 'budget_exhausted' as RunFailureCode,
            message:
              'Run deadline exceeded; declare a larger submission.budget.runDeadlineMs for this lane to continue longer'
          };
          assertTransition(runRow.status, 'failed');
          statements.push(
            {
              sql: "UPDATE agent_calls SET status = 'failed', error = ?, updated_at = ? WHERE id = ?",
              params: [json(callError), iso(input.now), callRow.id]
            },
            {
              sql: "UPDATE agent_runs SET status = 'failed', failure = ?, updated_at = ? WHERE id = ? AND status = ?",
              params: [json(failure), iso(input.now), attemptRow.run_id, runRow.status]
            },
            emit('run.failed', { code: failure.code })
          );
          await this.database.transaction(statements).catch((error: unknown) => {
            if (!isCasFailure(error)) throw error;
          });
          return {
            action: 'run-failed',
            runId: attemptRow.run_id,
            ...failure
          } satisfies RecoveryAction;
        }
        if (!checkAttemptBudget(runRecord, toCall(callRow), input.now).ok) {
          const callError = { code: 'attempt_budget', message: 'Attempt budget exhausted' };
          statements.push(
            {
              sql: "UPDATE agent_calls SET status = 'failed', error = ?, updated_at = ? WHERE id = ?",
              params: [json(callError), iso(input.now), callRow.id]
            },
            emit('call.settled', { callId: callRow.id, outcome: 'failed' })
          );
          await this.database.transaction(statements).catch((error: unknown) => {
            if (!isCasFailure(error)) throw error;
          });
          return {
            action: 'call-failed',
            runId: attemptRow.run_id,
            callId: callRow.id,
            code: 'attempt_budget'
          } satisfies RecoveryAction;
        }
        statements.push(
          {
            sql: "UPDATE agent_calls SET status = 'intended', updated_at = ? WHERE id = ?",
            params: [iso(input.now), callRow.id]
          },
          {
            sql: 'INSERT INTO agent_outbox (run_id, call_id, generation, created_at) VALUES (?, ?, ?, ?)',
            params: [attemptRow.run_id, callRow.id, runRow.lease_generation, iso(input.now)]
          },
          emit('call.re-dispatched', { callId: callRow.id })
        );
        await this.database.transaction(statements).catch((error: unknown) => {
          if (!isCasFailure(error)) throw error;
        });
        return {
          action: 're-dispatched',
          runId: attemptRow.run_id,
          callId: callRow.id
        } satisfies RecoveryAction;
      });
      actions.push(action);
    }
    return actions;
  }

  async appendEvent(
    runId: string,
    event: { type: string; payload: Record<string, unknown> },
    now: Date
  ): Promise<RunEventRow> {
    await this.database.transaction([this.emitStatements(runId, event.type, event.payload, now)]);
    const head = await this.database.query(
      'SELECT * FROM agent_run_events WHERE run_id = ? ORDER BY event_seq DESC LIMIT 1',
      [runId]
    );
    return toEvent(head.rows[0] as EventRow);
  }

  async listEvents(runId: string, afterSequence: number, limit: number): Promise<EventsPage> {
    const result = await this.database.query(
      'SELECT * FROM agent_run_events WHERE run_id = ? AND event_seq > ? ORDER BY event_seq LIMIT ?',
      [runId, afterSequence, limit]
    );
    const headResult = await this.database.query(
      'SELECT MAX(event_seq) AS head FROM agent_run_events WHERE run_id = ?',
      [runId]
    );
    const head = num((headResult.rows[0] as { head: number | null }).head ?? 0);
    const events = result.rows.map((row) => toEvent(row as EventRow));
    return {
      events,
      cursor: events.length ? events[events.length - 1]!.eventSeq : afterSequence,
      head,
      gap: false,
      snapshotRequired: afterSequence > head
    };
  }
}
