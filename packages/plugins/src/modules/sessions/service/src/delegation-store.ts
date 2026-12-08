import {
  defineTable,
  ownsExecution,
  type EngineValue,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage/driver';
import { roleAllows, SessionError, type PrincipalType, type SessionMemberRole } from './domain.js';
import {
  DELEGATION_READ_LIMIT_CAP,
  questionOffersOption,
  sameDelegationIntent,
  type CreateDelegationInput,
  type CreateDelegationOutcome,
  type DelegationContext,
  type DelegationKind,
  type DelegationRecoveryCapability,
  type DelegationResultSchema,
  type DelegationSettlement,
  type DelegationState,
  type SessionDelegationRecord,
  type SessionDelegationStore,
  type SessionQuestionRecord
} from './delegation.js';
import type { AppendEventInput, SessionTenantScope } from './ports.js';
import { SqlSessionStore, type SessionProjectGate } from './session-store.js';

export const sessionDelegationsTable = defineTable({
  name: 'session_delegations',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    session_id: { type: 'text' },
    parent_run_id: { type: 'text' },
    child_run_id: { type: 'text', nullable: true },
    kind: { type: 'text' },
    task_prompt: { type: 'text' },
    result_schema: { type: 'json' },
    context: { type: 'json' },
    recovery_capability: { type: 'text', nullable: true },
    depth: { type: 'integer' },
    resource_keys: { type: 'json' },
    wait_for: { type: 'json' },
    state: { type: 'text' },
    result: { type: 'json', nullable: true },
    result_digest: { type: 'text', nullable: true },
    result_valid: { type: 'boolean', nullable: true },
    failure: { type: 'json', nullable: true },
    created_by_type: { type: 'text' },
    created_by_id: { type: 'text' },
    authority_ceiling: { type: 'json' },
    execution_scope: { type: 'text', nullable: true },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' }
  }
});

export const sessionQuestionsTable = defineTable({
  name: 'session_questions',
  columns: {
    tenant_id: { type: 'text' },
    session_id: { type: 'text' },
    question_id: { type: 'text' },
    question: { type: 'text' },
    options: { type: 'json', nullable: true },
    blocking: { type: 'text' },
    asked_by_run: { type: 'text', nullable: true },
    waiting_delegation_ids: { type: 'json' },
    status: { type: 'text' },
    answer: { type: 'json', nullable: true },
    answered_by_type: { type: 'text', nullable: true },
    answered_by_id: { type: 'text', nullable: true },
    answered_at: { type: 'timestamp', nullable: true },
    follow_up_input_id: { type: 'text', nullable: true },
    source_input_seq: { type: 'integer', nullable: true },
    follow_up_requested: { type: 'boolean' },
    answer_effects_pending: { type: 'boolean' },
    answer_recovery_after: { type: 'timestamp', nullable: true },
    source_key: { type: 'text', nullable: true },
    response_mode: { type: 'text' },
    created_at: { type: 'timestamp' }
  }
});

type Row = Record<string, EngineValue>;

const num = (value: EngineValue | undefined): number =>
  value === null || value === undefined ? 0 : Number(value);
const text = (value: EngineValue | undefined): string => String(value ?? '');
const time = (value: EngineValue | undefined): Date => new Date(String(value));
const json = (value: EngineValue | undefined): unknown =>
  value === null || value === undefined || value === '' ? null : JSON.parse(String(value));
const optionalText = (value: EngineValue | undefined): string | null =>
  value === null || value === undefined ? null : text(value);
const list = (value: EngineValue | undefined): string[] => (json(value) as string[] | null) ?? [];

const TERMINAL = `('settled', 'failed', 'canceled')`;

const DELEGATION_COLUMNS = `id, tenant_id, session_id, parent_run_id, child_run_id, kind, task_prompt,
  CAST(result_schema AS TEXT) AS result_schema, CAST(context AS TEXT) AS context,
  recovery_capability, depth, CAST(resource_keys AS TEXT) AS resource_keys,
  CAST(wait_for AS TEXT) AS wait_for, state, CAST(result AS TEXT) AS result,
  result_digest, result_valid, CAST(failure AS TEXT) AS failure, created_by_type, created_by_id,
  CAST(authority_ceiling AS TEXT) AS authority_ceiling, execution_scope, created_at, updated_at`;

const QUESTION_COLUMNS = `tenant_id, session_id, question_id, source_key, response_mode, question,
  CAST(options AS TEXT) AS options, blocking, asked_by_run, source_input_seq,
  CAST(waiting_delegation_ids AS TEXT) AS waiting_delegation_ids, status,
  CAST(answer AS TEXT) AS answer, answered_by_type, answered_by_id, answered_at, follow_up_input_id,
  follow_up_requested, answer_effects_pending, answer_recovery_after, created_at`;

function mapDelegationRow(row: Row): SessionDelegationRecord {
  return {
    id: text(row['id']),
    sessionId: text(row['session_id']),
    tenantId: text(row['tenant_id']),
    parentRunId: text(row['parent_run_id']),
    childRunId: optionalText(row['child_run_id']),
    kind: text(row['kind']) as DelegationKind,
    taskPrompt: text(row['task_prompt']),
    resultSchema: json(row['result_schema']) as DelegationResultSchema,
    context: json(row['context']) as DelegationContext,
    recoveryCapability: optionalText(row['recovery_capability']) as DelegationRecoveryCapability,
    depth: num(row['depth']),
    resourceKeys: list(row['resource_keys']),
    waitFor: list(row['wait_for']),
    state: text(row['state']) as DelegationState,
    result: json(row['result']),
    resultDigest: optionalText(row['result_digest']),
    resultValid:
      row['result_valid'] === null || row['result_valid'] === undefined
        ? null
        : num(row['result_valid']) === 1,
    failure: (json(row['failure']) as SessionDelegationRecord['failure']) ?? null,
    createdByType: text(row['created_by_type']) as SessionDelegationRecord['createdByType'],
    createdById: text(row['created_by_id']),
    authorityCeiling: json(row['authority_ceiling']),
    executionScope: optionalText(row['execution_scope']),
    createdAt: time(row['created_at']),
    updatedAt: time(row['updated_at'])
  };
}

function mapQuestionRow(row: Row): SessionQuestionRecord {
  return {
    tenantId: text(row['tenant_id']),
    sessionId: text(row['session_id']),
    questionId: text(row['question_id']),
    sourceKey: optionalText(row['source_key']),
    responseMode: (text(row['response_mode']) || 'continue') as 'continue' | 'respond',
    question: text(row['question']),
    options: (json(row['options']) as SessionQuestionRecord['options']) ?? null,
    blocking: text(row['blocking']) as SessionQuestionRecord['blocking'],
    askedByRun: optionalText(row['asked_by_run']),
    sourceInputSeq:
      row['source_input_seq'] === null || row['source_input_seq'] === undefined
        ? null
        : num(row['source_input_seq']),
    waitingDelegationIds: list(row['waiting_delegation_ids']),
    status: text(row['status']) as SessionQuestionRecord['status'],
    answer: json(row['answer']),
    answeredByType: optionalText(
      row['answered_by_type']
    ) as SessionQuestionRecord['answeredByType'],
    answeredById: optionalText(row['answered_by_id']),
    answeredAt: row['answered_at'] == null ? null : time(row['answered_at']),
    followUpInputId: optionalText(row['follow_up_input_id']),
    followUpRequested: num(row['follow_up_requested']) === 1,
    answerEffectsPending: num(row['answer_effects_pending']) === 1,
    answerRecoveryAfter:
      row['answer_recovery_after'] == null ? null : time(row['answer_recovery_after']),
    createdAt: time(row['created_at'])
  };
}

function boundReadLimit(limit: number): number {
  // A negative LIMIT is unbounded on SQLite; a cross-session read stays bounded.
  if (!Number.isInteger(limit) || limit < 1)
    throw new TypeError(`delegation read limit must be a positive integer (got ${String(limit)})`);
  return Math.min(limit, DELEGATION_READ_LIMIT_CAP);
}

/**
 * The session store together with its delegation and question records, over
 * any storage engine.
 *
 * Every multi-step mutation holds the session's `session:<tenant>:<id>` key
 * and first writes the session row, as the session store's own writers do, so
 * claims, settlements, answers and membership changes take turns.
 *
 * `records` carries the delegation and question records; a host whose session
 * engine joins a request's transaction passes one that commits on its own.
 */
export class SqlSessionDelegationStore extends SqlSessionStore implements SessionDelegationStore {
  private readonly records: StorageEngine;

  constructor(engine: StorageEngine, projects?: SessionProjectGate, records = engine) {
    super(engine, projects);
    this.records = records;
  }

  private inSession<T>(
    tenantId: string,
    sessionId: string,
    work: (tx: StorageTransaction, session: Row | undefined) => Promise<T>
  ): Promise<T> {
    return this.records.coordinate(`session:${tenantId}:${sessionId}`, () =>
      this.records.transact(async (tx) => {
        const session = (
          await tx.query(
            `UPDATE sessions SET revision=revision WHERE id=? AND tenant_id=?
             RETURNING lifecycle, next_input_seq`,
            [sessionId, tenantId]
          )
        ).rows[0];
        return work(tx, session);
      })
    );
  }

  // ---- Delegations -----------------------------------------------------------------

  async createDelegation(
    scope: SessionTenantScope,
    sessionId: string,
    input: CreateDelegationInput
  ): Promise<CreateDelegationOutcome> {
    return this.inSession(scope.tenantId, sessionId, async (tx) => {
      const existing = (
        await tx.query(`SELECT ${DELEGATION_COLUMNS} FROM session_delegations WHERE id=?`, [
          input.delegationId
        ])
      ).rows[0];
      if (existing) {
        const record = mapDelegationRow(existing);
        if (
          record.tenantId !== scope.tenantId ||
          record.sessionId !== sessionId ||
          !sameDelegationIntent(record, input)
        )
          throw new SessionError('delegation_identity_conflict', '委托凭据已用于其他内容。');
        return { outcome: 'replay' as const };
      }
      if (input.maxChildren !== undefined) {
        const count = (
          await tx.query(
            `SELECT count(*) AS count FROM session_delegations
             WHERE tenant_id=? AND session_id=? AND parent_run_id=?`,
            [scope.tenantId, sessionId, input.parentRunId]
          )
        ).rows[0];
        if (num(count?.['count']) >= input.maxChildren) return { outcome: 'max_children' as const };
      }
      for (const resourceKey of input.resourceKeys) {
        const held = (
          await tx.query(
            `SELECT delegation_id FROM session_delegation_resources
             WHERE tenant_id=? AND session_id=? AND resource_key=? AND released_at IS NULL`,
            [scope.tenantId, sessionId, resourceKey]
          )
        ).rows[0];
        if (held)
          return {
            outcome: 'resource_conflict' as const,
            resourceKey,
            heldBy: text(held['delegation_id'])
          };
      }
      const now = input.now.toISOString();
      await tx.query(
        `INSERT INTO session_delegations
          (id, tenant_id, session_id, parent_run_id, child_run_id, kind, task_prompt,
           result_schema, context, recovery_capability, depth, resource_keys, wait_for,
           state, created_by_type, created_by_id, authority_ceiling, execution_scope,
           created_at, updated_at)
         VALUES (?,?,?,?,NULL,?,?,?,?,?,?,?,?,'pending',?,?,?,?,?,?)`,
        [
          input.delegationId,
          scope.tenantId,
          sessionId,
          input.parentRunId,
          input.kind,
          input.taskPrompt,
          JSON.stringify(input.resultSchema),
          JSON.stringify(input.context),
          input.recoveryCapability,
          input.depth,
          JSON.stringify([...input.resourceKeys]),
          JSON.stringify([...input.waitFor]),
          input.createdByType,
          input.createdById,
          JSON.stringify(input.authorityCeiling ?? null),
          // Omitted means this host executes it.
          input.executionScope ?? this.records.executionScope,
          now,
          now
        ]
      );
      for (const resourceKey of input.resourceKeys)
        await tx.query(
          `INSERT INTO session_delegation_resources (tenant_id, session_id, resource_key, delegation_id)
           VALUES (?,?,?,?)
           ON CONFLICT (tenant_id, session_id, resource_key) DO UPDATE
             SET delegation_id = excluded.delegation_id, released_at = NULL
             WHERE session_delegation_resources.released_at IS NOT NULL`,
          [scope.tenantId, sessionId, resourceKey, input.delegationId]
        );
      return { outcome: 'created' as const };
    });
  }

  async getDelegation(
    scope: SessionTenantScope,
    sessionId: string,
    delegationId: string
  ): Promise<SessionDelegationRecord | null> {
    const row = (
      await this.records.query(
        `SELECT ${DELEGATION_COLUMNS} FROM session_delegations
         WHERE id=? AND tenant_id=? AND session_id=?`,
        [delegationId, scope.tenantId, sessionId]
      )
    ).rows[0];
    return row ? mapDelegationRow(row) : null;
  }

  async listDelegations(
    scope: SessionTenantScope,
    sessionId: string
  ): Promise<SessionDelegationRecord[]> {
    const { rows } = await this.records.query(
      `SELECT ${DELEGATION_COLUMNS} FROM session_delegations WHERE tenant_id=? AND session_id=?
       ORDER BY created_at ASC, id ASC`,
      [scope.tenantId, sessionId]
    );
    return rows.map(mapDelegationRow);
  }

  async listOpenDelegations(
    scope: SessionTenantScope,
    limit: number
  ): Promise<readonly SessionDelegationRecord[]> {
    const { rows } = await this.records.query(
      `SELECT ${DELEGATION_COLUMNS} FROM session_delegations
       WHERE tenant_id=? AND state NOT IN ${TERMINAL}
       ORDER BY updated_at DESC, created_at DESC, id DESC
       LIMIT ?`,
      [scope.tenantId, boundReadLimit(limit)]
    );
    return rows.map(mapDelegationRow);
  }

  async listRecentDelegations(
    scope: SessionTenantScope,
    limit: number
  ): Promise<readonly SessionDelegationRecord[]> {
    const { rows } = await this.records.query(
      `SELECT ${DELEGATION_COLUMNS} FROM session_delegations WHERE tenant_id=?
       ORDER BY updated_at DESC, created_at DESC, id DESC
       LIMIT ?`,
      [scope.tenantId, boundReadLimit(limit)]
    );
    return rows.map(mapDelegationRow);
  }

  async scanSessionsWithActiveDelegations(
    limit: number,
    afterSessionId?: string
  ): Promise<readonly { sessionId: string; tenantId: string }[]> {
    // Only open sessions converge; a terminal session's stragglers stay as history.
    const delegation = ownsExecution(this.records, 'd.execution_scope');
    const session = ownsExecution(this.records, 's.execution_scope');
    const { rows } = await this.records.query(
      `SELECT DISTINCT d.session_id, d.tenant_id
       FROM session_delegations d
       JOIN sessions s ON s.id = d.session_id AND s.tenant_id = d.tenant_id
       WHERE ${delegation.sql} AND ${session.sql} AND s.lifecycle = 'open'
         AND d.state IN ('pending', 'dispatched') AND d.session_id > ?
       ORDER BY d.session_id
       LIMIT ?`,
      [...delegation.params, ...session.params, afterSessionId ?? '', limit]
    );
    return rows.map((row) => ({
      sessionId: text(row['session_id']),
      tenantId: text(row['tenant_id'])
    }));
  }

  async scanSessionsWithOutboundDelegations(
    limit: number,
    afterSessionId?: string
  ): Promise<readonly { sessionId: string; tenantId: string }[]> {
    // A closed parent session's sent orders still owe convergence. A row
    // without a scope is a historical local row, never an outbound one.
    const owned = ownsExecution(this.records, 'd.execution_scope');
    const { rows } = await this.records.query(
      `SELECT DISTINCT d.session_id, d.tenant_id
       FROM session_delegations d
       WHERE d.execution_scope IS NOT NULL AND NOT ${owned.sql}
         AND d.state IN ('pending', 'dispatched') AND d.session_id > ?
       ORDER BY d.session_id
       LIMIT ?`,
      [...owned.params, afterSessionId ?? '', limit]
    );
    return rows.map((row) => ({
      sessionId: text(row['session_id']),
      tenantId: text(row['tenant_id'])
    }));
  }

  async delegationOfChildRun(
    scope: SessionTenantScope,
    sessionId: string,
    childRunId: string
  ): Promise<SessionDelegationRecord | null> {
    const row = (
      await this.records.query(
        `SELECT ${DELEGATION_COLUMNS} FROM session_delegations
         WHERE tenant_id=? AND session_id=? AND child_run_id=?`,
        [scope.tenantId, sessionId, childRunId]
      )
    ).rows[0];
    return row ? mapDelegationRow(row) : null;
  }

  async countActiveByParent(
    scope: SessionTenantScope,
    sessionId: string,
    parentRunId: string
  ): Promise<number> {
    const row = (
      await this.records.query(
        `SELECT count(*) AS count FROM session_delegations
         WHERE tenant_id=? AND session_id=? AND parent_run_id=?`,
        [scope.tenantId, sessionId, parentRunId]
      )
    ).rows[0];
    return num(row?.['count']);
  }

  async attachChildRun(
    scope: SessionTenantScope,
    sessionId: string,
    delegationId: string,
    childRunId: string,
    now: Date
  ): Promise<'attached' | 'already' | 'not_found'> {
    const updated = await this.records.query(
      `UPDATE session_delegations SET child_run_id=?, state='dispatched', updated_at=?
       WHERE id=? AND tenant_id=? AND session_id=?
         AND state NOT IN ${TERMINAL} AND child_run_id IS NULL`,
      [childRunId, now.toISOString(), delegationId, scope.tenantId, sessionId]
    );
    if (updated.changes === 1) return 'attached';
    const current = await this.getDelegation(scope, sessionId, delegationId);
    return current?.childRunId === childRunId ? 'already' : 'not_found';
  }

  async setDelegationState(
    scope: SessionTenantScope,
    sessionId: string,
    delegationId: string,
    state: DelegationState,
    now: Date
  ): Promise<SessionDelegationRecord | null> {
    const updated = (
      await this.records.query(
        `UPDATE session_delegations SET state=?, updated_at=?
         WHERE id=? AND tenant_id=? AND session_id=? AND state NOT IN ${TERMINAL}
         RETURNING ${DELEGATION_COLUMNS}`,
        [state, now.toISOString(), delegationId, scope.tenantId, sessionId]
      )
    ).rows[0];
    return updated ? mapDelegationRow(updated) : this.getDelegation(scope, sessionId, delegationId);
  }

  async settleDelegation(
    scope: SessionTenantScope,
    sessionId: string,
    delegationId: string,
    settlement: DelegationSettlement,
    now: Date
  ): Promise<SessionDelegationRecord | null> {
    const at = now.toISOString();
    return this.inSession(scope.tenantId, sessionId, async (tx) => {
      const settled = settlement.status === 'settled';
      const updated = (
        await tx.query(
          `UPDATE session_delegations
           SET state=?, result=?, result_digest=?, result_valid=?, failure=?, updated_at=?
           WHERE id=? AND tenant_id=? AND session_id=? AND state NOT IN ${TERMINAL}
           RETURNING ${DELEGATION_COLUMNS}`,
          [
            settlement.status,
            settled ? JSON.stringify(settlement.result) : null,
            settled ? settlement.resultDigest : null,
            settled ? (settlement.resultValid ? 1 : 0) : null,
            settled ? null : JSON.stringify(settlement.failure),
            at,
            delegationId,
            scope.tenantId,
            sessionId
          ]
        )
      ).rows[0];
      // An already-terminal row returns its record, so a concurrent second
      // settlement still converges its idempotent event; only a missing row is null.
      if (!updated) {
        const current = (
          await tx.query(
            `SELECT ${DELEGATION_COLUMNS} FROM session_delegations
             WHERE id=? AND tenant_id=? AND session_id=?`,
            [delegationId, scope.tenantId, sessionId]
          )
        ).rows[0];
        return current ? mapDelegationRow(current) : null;
      }
      // Abandoning the final waiter releases its question without fabricating
      // an answer; a question a live sibling still waits on stays blocking.
      if (settlement.status === 'canceled' && settlement.failure.code === 'user_abandoned') {
        const asked = (
          await tx.query(
            `SELECT question_id, CAST(waiting_delegation_ids AS TEXT) AS waiting_delegation_ids
             FROM session_questions WHERE tenant_id=? AND session_id=? AND status='asked'`,
            [scope.tenantId, sessionId]
          )
        ).rows;
        const live = new Set(
          (
            await tx.query(
              `SELECT id FROM session_delegations
               WHERE tenant_id=? AND session_id=? AND state NOT IN ${TERMINAL}`,
              [scope.tenantId, sessionId]
            )
          ).rows.map((row) => text(row['id']))
        );
        for (const question of asked) {
          const waiting = list(question['waiting_delegation_ids']);
          if (waiting.includes(delegationId) && !waiting.some((id) => live.has(id)))
            await tx.query(
              `UPDATE session_questions SET blocking='none'
               WHERE tenant_id=? AND session_id=? AND question_id=? AND status='asked'`,
              [scope.tenantId, sessionId, text(question['question_id'])]
            );
        }
      }
      // Terminal delegations hold no resource claims.
      await tx.query(
        `UPDATE session_delegation_resources SET released_at=?
         WHERE tenant_id=? AND session_id=? AND delegation_id=? AND released_at IS NULL`,
        [at, scope.tenantId, sessionId, delegationId]
      );
      return mapDelegationRow(updated);
    });
  }

  async countActiveResourceClaims(scope: SessionTenantScope, resourceKey: string): Promise<number> {
    // Settlement releases a claim in its own transaction, so an unreleased
    // claim belongs to a delegation that is not terminal.
    const row = (
      await this.records.query(
        `SELECT count(*) AS count FROM session_delegation_resources
         WHERE tenant_id=? AND resource_key=? AND released_at IS NULL`,
        [scope.tenantId, resourceKey]
      )
    ).rows[0];
    return num(row?.['count']);
  }

  // ---- Questions --------------------------------------------------------------------

  async createQuestion(
    scope: SessionTenantScope,
    sessionId: string,
    input: {
      questionId: string;
      sourceKey?: string;
      responseMode?: 'continue' | 'respond';
      question: string;
      options: SessionQuestionRecord['options'];
      blocking: SessionQuestionRecord['blocking'];
      askedByRun: string | null;
      sourceInputSeq?: number | null;
      waitingDelegationIds: readonly string[];
      now: Date;
    }
  ): Promise<
    | { outcome: 'created'; record: SessionQuestionRecord }
    | { outcome: 'duplicate'; record: SessionQuestionRecord }
  > {
    return this.inSession(scope.tenantId, sessionId, async (tx) => {
      const created = (
        await tx.query(
          `INSERT INTO session_questions
            (tenant_id, session_id, question_id, question, options, blocking, asked_by_run,
             waiting_delegation_ids, status, created_at, source_input_seq, source_key,
             response_mode)
           VALUES (?,?,?,?,?,?,?,?,'asked',?,?,?,?)
           ON CONFLICT DO NOTHING
           RETURNING ${QUESTION_COLUMNS}`,
          [
            scope.tenantId,
            sessionId,
            input.questionId,
            input.question,
            input.options === null ? null : JSON.stringify([...input.options]),
            input.blocking,
            input.askedByRun,
            JSON.stringify([...input.waitingDelegationIds]),
            input.now.toISOString(),
            input.sourceInputSeq ?? null,
            input.sourceKey ?? null,
            input.responseMode ?? 'continue'
          ]
        )
      ).rows[0];
      if (created) return { outcome: 'created' as const, record: mapQuestionRow(created) };
      const existing =
        (
          await tx.query(
            `SELECT ${QUESTION_COLUMNS} FROM session_questions
             WHERE tenant_id=? AND session_id=? AND question_id=?`,
            [scope.tenantId, sessionId, input.questionId]
          )
        ).rows[0] ??
        (input.sourceKey
          ? (
              await tx.query(
                `SELECT ${QUESTION_COLUMNS} FROM session_questions
                 WHERE tenant_id=? AND session_id=? AND source_key=?`,
                [scope.tenantId, sessionId, input.sourceKey]
              )
            ).rows[0]
          : undefined);
      if (!existing)
        throw new SessionError('question_not_found', `question ${input.questionId} disappeared`);
      return { outcome: 'duplicate' as const, record: mapQuestionRow(existing) };
    });
  }

  async getQuestion(
    scope: SessionTenantScope,
    sessionId: string,
    questionId: string
  ): Promise<SessionQuestionRecord | null> {
    const row = (
      await this.records.query(
        `SELECT ${QUESTION_COLUMNS} FROM session_questions
         WHERE tenant_id=? AND session_id=? AND question_id=?`,
        [scope.tenantId, sessionId, questionId]
      )
    ).rows[0];
    return row ? mapQuestionRow(row) : null;
  }

  async listQuestions(
    scope: SessionTenantScope,
    sessionId: string,
    options?: { status?: 'asked' | 'answered' }
  ): Promise<SessionQuestionRecord[]> {
    const status = options?.status ?? null;
    const { rows } = await this.records.query(
      `SELECT ${QUESTION_COLUMNS} FROM session_questions
       WHERE tenant_id=? AND session_id=? AND (CAST(? AS TEXT) IS NULL OR status=?)
       ORDER BY created_at ASC, question_id ASC`,
      [scope.tenantId, sessionId, status, status]
    );
    return rows.map(mapQuestionRow);
  }

  async answerQuestion(
    scope: SessionTenantScope,
    sessionId: string,
    questionId: string,
    answer: unknown,
    actor: { type: PrincipalType; id: string },
    now: Date,
    followUpRequested = true
  ): Promise<'answered' | 'replay' | 'answer_conflict' | 'not_found' | 'permission_denied'> {
    return this.answerQuestions(
      scope,
      sessionId,
      [{ questionId, answer }],
      actor,
      now,
      followUpRequested
    );
  }

  async answerQuestions(
    scope: SessionTenantScope,
    sessionId: string,
    answers: readonly { questionId: string; answer: unknown }[],
    actor: { type: PrincipalType; id: string },
    now: Date,
    followUpRequested = true
  ): Promise<'answered' | 'replay' | 'answer_conflict' | 'not_found' | 'permission_denied'> {
    // Holding the session row decides membership and lifecycle live: a stale
    // HTTP permission check cannot authorize the write.
    return this.inSession(scope.tenantId, sessionId, async (tx, session) => {
      if (!session) return 'not_found' as const;
      const membership = (
        await tx.query(
          `SELECT role, history_grant, history_from_input_seq FROM session_memberships
           WHERE session_id=? AND tenant_id=? AND principal_type=? AND principal_id=? AND status='active'`,
          [sessionId, scope.tenantId, actor.type, actor.id]
        )
      ).rows[0];
      const role = membership ? (text(membership['role']) as SessionMemberRole) : null;
      const historyGrant = num(membership?.['history_grant']) === 1;
      const historyFrom = membership?.['history_from_input_seq'];
      const visibleFrom = historyFrom == null ? num(session['next_input_seq']) : num(historyFrom);
      const updates: { questionId: string; answer: unknown }[] = [];
      for (const { questionId, answer } of answers) {
        const row = (
          await tx.query(
            `UPDATE session_questions SET status=status
             WHERE tenant_id=? AND session_id=? AND question_id=?
             RETURNING ${QUESTION_COLUMNS}`,
            [scope.tenantId, sessionId, questionId]
          )
        ).rows[0];
        if (!row) return 'not_found' as const;
        const question = mapQuestionRow(row);
        if (
          !role ||
          !roleAllows(role, 'interaction.respond') ||
          (!roleAllows(role, 'input.submit') && !questionOffersOption(question.options, answer)) ||
          (role !== 'owner' &&
            !historyGrant &&
            (question.sourceInputSeq == null || question.sourceInputSeq < visibleFrom)) ||
          (question.status === 'asked' && text(session['lifecycle']) !== 'open')
        )
          return 'permission_denied' as const;
        if (question.status === 'answered') {
          const same =
            JSON.stringify(question.answer) === JSON.stringify(answer) ||
            (question.answer === null && answer === null);
          if (!same) return 'answer_conflict' as const;
          continue;
        }
        updates.push({ questionId, answer });
      }
      const at = now.toISOString();
      for (const { questionId, answer } of updates)
        await tx.query(
          `UPDATE session_questions
           SET status='answered', answer=?, answered_by_type=?, answered_by_id=?, answered_at=?,
               follow_up_requested=?, answer_effects_pending=TRUE, answer_recovery_after=?
           WHERE tenant_id=? AND session_id=? AND question_id=?`,
          [
            JSON.stringify(answer),
            actor.type,
            actor.id,
            at,
            followUpRequested ? 1 : 0,
            at,
            scope.tenantId,
            sessionId,
            questionId
          ]
        );
      return updates.length ? ('answered' as const) : ('replay' as const);
    });
  }

  async setFollowUpInput(
    scope: SessionTenantScope,
    sessionId: string,
    questionId: string,
    inputId: string
  ): Promise<void> {
    await this.records.query(
      `UPDATE session_questions SET follow_up_input_id=?
       WHERE tenant_id=? AND session_id=? AND question_id=? AND follow_up_input_id IS NULL`,
      [inputId, scope.tenantId, sessionId, questionId]
    );
  }

  async scanPendingQuestionEffects(
    limit: number,
    now: Date
  ): Promise<readonly { sessionId: string; tenantId: string; questionId: string }[]> {
    const owned = ownsExecution(this.records, 's.execution_scope');
    const { rows } = await this.records.query(
      `SELECT q.session_id, q.tenant_id, q.question_id FROM session_questions q
       WHERE q.status='answered' AND q.answer_effects_pending=TRUE
         AND EXISTS (SELECT 1 FROM sessions s WHERE s.id=q.session_id AND ${owned.sql})
         AND (q.answer_recovery_after IS NULL OR q.answer_recovery_after<=?)
       ORDER BY (q.answer_recovery_after IS NULL) DESC, q.answer_recovery_after ASC,
                q.answered_at ASC, q.session_id ASC, q.question_id ASC
       LIMIT ?`,
      [...owned.params, now.toISOString(), limit]
    );
    return rows.map((row) => ({
      sessionId: text(row['session_id']),
      tenantId: text(row['tenant_id']),
      questionId: text(row['question_id'])
    }));
  }

  async refuseQuestionFollowUp(
    scope: SessionTenantScope,
    sessionId: string,
    questionId: string,
    event: AppendEventInput
  ): Promise<boolean> {
    return this.inSession(scope.tenantId, sessionId, async (tx, session) => {
      if (!session) return false;
      const pending = (
        await tx.query(
          `UPDATE session_questions SET status=status
           WHERE session_id=? AND tenant_id=? AND question_id=? AND status='answered'
             AND follow_up_requested=TRUE AND answer_effects_pending=TRUE
             AND follow_up_input_id IS NULL
           RETURNING question_id`,
          [sessionId, scope.tenantId, questionId]
        )
      ).rows[0];
      if (!pending) return false;
      // Inputs are appended under the session row this transaction holds.
      const inputs = await tx.query(
        `SELECT CAST(content AS TEXT) AS content FROM session_inputs
         WHERE session_id=? AND tenant_id=? AND actor_type='service' AND actor_id='delegation'`,
        [sessionId, scope.tenantId]
      );
      if (
        inputs.rows.some((row) => {
          const answered = (json(row['content']) as { questionId?: unknown } | null)?.questionId;
          return (
            (typeof answered === 'string' || typeof answered === 'number') &&
            String(answered) === questionId
          );
        })
      )
        return false;
      await tx.query(
        `UPDATE session_questions
         SET follow_up_requested=FALSE, answer_effects_pending=FALSE, answer_recovery_after=NULL
         WHERE tenant_id=? AND session_id=? AND question_id=?`,
        [scope.tenantId, sessionId, questionId]
      );
      const stored = await tx.query(
        'SELECT 1 FROM session_events WHERE session_id=? AND source_kind=? AND source_event_id=?',
        [sessionId, event.source.kind, event.source.eventId]
      );
      if (stored.rows[0]) return true;
      const allocated = (
        await tx.query(
          `UPDATE sessions SET next_event_seq=next_event_seq+1, updated_at=?
           WHERE id=? AND tenant_id=? RETURNING next_event_seq-1 AS seq`,
          [await tx.now(), sessionId, scope.tenantId]
        )
      ).rows[0]!;
      await tx.query(
        `INSERT INTO session_events
          (session_id, seq, event_id, schema_version, source_kind, source_id, source_event_id,
           actor_type, actor_id, type, item_id, audience, payload, occurred_at)
         VALUES (?,?,?,1,?,?,?,?,?,?,?,?,?,?)`,
        [
          sessionId,
          num(allocated['seq']),
          event.eventId,
          event.source.kind,
          event.source.id,
          event.source.eventId,
          event.actor.type,
          event.actor.id,
          event.type,
          event.itemId ?? null,
          event.audience ?? 'members',
          JSON.stringify(event.payload ?? null),
          event.occurredAt.toISOString()
        ]
      );
      return true;
    });
  }

  async markQuestionEffects(
    scope: SessionTenantScope,
    sessionId: string,
    questionId: string,
    complete: boolean,
    retryAfter: Date | null
  ): Promise<void> {
    await this.records.query(
      `UPDATE session_questions SET answer_effects_pending=?, answer_recovery_after=?
       WHERE tenant_id=? AND session_id=? AND question_id=? AND status='answered'
         AND answer_effects_pending=TRUE`,
      [complete ? 0 : 1, retryAfter?.toISOString() ?? null, scope.tenantId, sessionId, questionId]
    );
  }
}
