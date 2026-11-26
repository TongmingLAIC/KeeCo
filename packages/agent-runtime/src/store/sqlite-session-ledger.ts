import { companionBindingAllowed } from '@keeco/contracts';
import type { SqliteResult, SqliteStatement, SqliteValue } from '@keeco/storage';
// Structural seam (see store/sqlite.ts): the optional handle accepts any
// SqliteDriverPort-shaped owner, not just the nominal Node transport.
import type { SqliteStoreDatabase } from './sqlite.js';
import { jsonDomainDeepEqual } from '@keeco/contracts/json-domain';
import { discussionReviewGuard } from './discussion-review.js';
import { dispatchedEarlierSql, releasedRunSql, sentNowInputSql } from './queue-position.js';
import type { RunRecord } from '../domain/state.js';
import type { SubmitRunInput } from './port.js';

/** Current authorization facts; transcript text and driver state are not authorization inputs. */
export type SessionRunRevalidation = Pick<
  RunRecord,
  | 'id'
  | 'tenantId'
  | 'workspaceId'
  | 'idempotencyKey'
  | 'binding'
  | 'sessionId'
  | 'sessionStopEpoch'
  | 'runRole'
> & {
  input: Pick<RunRecord['input'], 'principal'> & {
    sessionContext?: Omit<NonNullable<RunRecord['input']['sessionContext']>, 'sections'>;
  };
};

/**
 * T08 neutral port: the session-side facts the RunStore's SQLite submit and
 * revalidate paths need, expressed as statements the store executes on its own
 * owner file so admission reads, guarded claims and the Run insert commit (or
 * roll back) together. The session domain (A03) owns those tables and may
 * supply its own implementation; the queries here only rely on the shared
 * column contract already mirrored from PG (sessions, session_inputs,
 * session_questions, session_memberships, session_aliases, session_delegations).
 *
 * The store additionally supplies the two run-side facts PG reads from
 * agent_runs inside its admission transaction (a live root/continuation Run,
 * and the child parent Run), because those rows belong to this store.
 *
 * ---- Static integration contract (verified column-by-column 2026-10-17) ----
 *
 * Table ownership and migration order on the shared owner file:
 * - sessions, session_inputs, session_memberships, session_aliases,
 *   session_events, session_drafts, session_submissions, session_controls,
 *   session_items, session_projection_offsets, session_goals are A03's, created
 *   by SqliteSessionStore.initialize() under migrate('sessions', 1)
 *   (packages/plugins/src/modules/sessions/service/src/sqlite.ts).
 * - session_questions, session_delegations, session_delegation_resources are
 *   ALSO the sessions domain's — migrate('sessions', 2) is the sole DDL
 *   authority (interfaces.md §10 ruling 2026-10-17; A03's admission-sqlite
 *   writes session_questions.follow_up_input_id, and its pg.ts is the only
 *   cloud writer). The agent-runtime domain does NOT create them (the earlier
 *   dual-DDL arrangement is withdrawn); this store reads them with INTEGER
 *   epoch-ms timestamps and INTEGER booleans (A03's SQL does arithmetic on
 *   `answered_at`, so TEXT ISO there would break its 300000ms window).
 * - Prerequisite: sessions v1+v2 must migrate before any bridged execution
 *   path runs. A missing column is a sessions v3 request through the mailbox,
 *   never an ALTER from this domain.
 *
 * Column usage verified against A03's current SQLite DDL: sessions
 * (id/tenant_id/workspace_id/lifecycle/dispatch_paused/stop_epoch INTEGER NOT
 * NULL DEFAULT 0/main_run_id/policy_revision/next_input_seq/updated_at
 * INTEGER ms), session_memberships (principal_type/principal_id/status/role/
 * history_grant INTEGER/history_from_input_seq), session_inputs (id/status/
 * actor_type/actor_id/content JSON TEXT/authority_ceiling JSON TEXT/input_seq/
 * kind/claim/updated_at INTEGER ms). The claim write below uses A03's claim
 * payload shape ({claimedByRun, requestRef, claimedAt}) and epoch-ms stamps.
 *
 * Fail-closed boundaries: admission and revalidation statements run inside the
 * store's write transaction. If the sessions-domain migration has not run (or
 * a session table is otherwise absent) the SQL errors, the whole transaction
 * rolls back, and submitRun rethrows — no Run, task, or event row survives and
 * nothing is waved through on an assumption. A missing session_questions table
 * cannot silently pass either: the statement list is static (no runtime table
 * probing to diverge on) and the prerequisite ordering above makes the sessions
 * domain's migration an explicit deployment step, not an assumption.
 */
export interface SqliteSessionLedgerQueries {
  /** Read-set for admission, in interpretation order. */
  admissionStatements(input: SubmitRunInput): SqliteStatement[];
  /**
   * Re-derive PG's admission verdict in its exact refusal order. `results`
   * corresponds to {@link admissionStatements}; `runSide` carries the two
   * agent_runs facts the store read alongside.
   */
  interpretAdmission(
    input: SubmitRunInput,
    results: SqliteResult[],
    runSide: { liveRootRun: boolean; parentAlive: boolean }
  ):
    | { reason: 'session_stopped' | 'session_busy' | 'session_input_unavailable' }
    | {
        runRole: 'root' | 'continuation' | 'child';
      };
  /** Guarded claim writes composed into the store's Run-insert transaction. */
  claimStatements(input: SubmitRunInput, runRole: 'root' | 'continuation'): SqliteStatement[];
  /** Read-set for revalidation; the store passes its freshly read Run row. */
  revalidateStatements(run: SessionRunRevalidation): SqliteStatement[];
  companionStatements?(run: SessionRunRevalidation): SqliteStatement[];
  /** Original accepted Session input proof for a local application invocation. */
  nativeSubjectGuards?(run: RunRecord): Promise<SqliteStatement[] | null>;
  /** Re-derive the shared revalidate verdict from that row and the results. */
  interpretRevalidate(
    run: SessionRunRevalidation,
    results: SqliteResult[]
  ): { ok: true } | { ok: false; reason: string; message: string };
}

const json = (value: unknown): string => JSON.stringify(value);

/**
 * Default implementation mirroring the PG store's inline admission SQL and
 * `session-authorization.ts` statement for statement, including
 * `session_has_blocking_question` (0181) inlined as SQL. It assumes the
 * session tables exist on the same SQLite owner file with the PG column
 * contract; a missing implementation must fail closed, never wave runs
 * through on assumptions.
 */
export class PgMirroringSessionLedgerQueries implements SqliteSessionLedgerQueries {
  constructor(private readonly database?: SqliteStoreDatabase) {}

  async nativeSubjectGuards(run: RunRecord): Promise<SqliteStatement[] | null> {
    const principal = run.input.principal,
      context = run.input.sessionContext;
    if (
      !this.database ||
      !principal?.localOwnerAuthentication ||
      principal.peerAccess ||
      principal.subject.kind !== 'user' ||
      !run.sessionId ||
      context?.sessionId !== run.sessionId ||
      !context.answeringInputSeq ||
      run.parentRunId ||
      run.binding?.agent ||
      run.binding?.agentDebug
    )
      return null;
    const read = {
      sql: `SELECT i.*,s.submission_token,s.payload_digest FROM session_inputs i
        JOIN session_submissions s ON s.tenant_id=i.tenant_id AND s.session_id=i.session_id
          AND s.input_id=i.id AND s.actor_id=i.actor_id AND s.status='accepted'
        WHERE i.tenant_id=? AND i.session_id=? AND i.input_seq=?
          AND i.status IN ('accepted','queued','attached','runtime_received','applied')
          AND i.kind IN ('advance','queue')`,
      params: [run.tenantId, run.sessionId, context.answeringInputSeq]
    };
    const rows = (await this.database.query(read.sql, read.params)).rows;
    if (rows.length !== 1) return null;
    const row = rows[0]!;
    const object = (value: unknown): Record<string, unknown> | undefined =>
      value !== null && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
    let ceiling: Record<string, unknown>,
      content: Record<string, unknown>,
      claim: Record<string, unknown>;
    try {
      ceiling = object(JSON.parse(String(row.authority_ceiling)))!;
      content = object(JSON.parse(String(row.content)))!;
      claim = object(JSON.parse(String(row.claim)))!;
    } catch {
      return null;
    }
    const acceptedBinding = object(ceiling?.executionBinding);
    if (
      !ceiling ||
      !content ||
      !claim ||
      run.idempotencyKey !== `session-input:${row.id}` ||
      claim.claimedByRun !== run.id ||
      claim.requestRef !== run.idempotencyKey ||
      ceiling.tenantId !== run.tenantId ||
      ceiling.workspaceId !== run.workspaceId ||
      !jsonDomainDeepEqual(acceptedBinding?.principal, principal) ||
      acceptedBinding?.closureDigest !== run.binding?.closureDigest ||
      !jsonDomainDeepEqual(
        ceiling.executionOptions ?? { approvalMode: 'on_demand' },
        context.executionOptions
      )
    )
      return null;
    const guards: SqliteStatement[] = [
      {
        sql: `SELECT 1 FROM (${read.sql}) WHERE id=? AND actor_type=? AND actor_id=?
        AND authority_ceiling=? AND content=? AND claim=? AND submission_token=? AND payload_digest=?`,
        params: [
          ...read.params,
          String(row.id),
          String(row.actor_type),
          String(row.actor_id),
          String(row.authority_ceiling),
          String(row.content),
          String(row.claim),
          String(row.submission_token),
          String(row.payload_digest)
        ],
        expectRows: 1,
        beforeCommit: true
      }
    ];
    if (row.actor_type === 'human') {
      return principal.source === 'trusted-local' &&
        row.actor_id === principal.subject.id &&
        jsonDomainDeepEqual(ceiling.localOwnerAuthentication, principal.localOwnerAuthentication)
        ? guards
        : null;
    }
    if (row.actor_type === 'service' && row.actor_id === 'execution-entry') {
      if (
        principal.source !== 'automation' ||
        !run.binding?.pluginComposition?.length ||
        !jsonDomainDeepEqual(ceiling.entryBinding, acceptedBinding) ||
        !jsonDomainDeepEqual(
          ceiling.localOwnerAuthentication,
          principal.localOwnerAuthentication
        ) ||
        !jsonDomainDeepEqual(ceiling.onBehalfOf, {
          source: 'automation',
          userId: principal.subject.id
        })
      )
        return null;
      // Dispatch can precede projection of the native run ID. The prepared occurrence,
      // its owner, accepted input and alias are already durable at that point.
      const occurrence = {
        sql: `SELECT 1 FROM session_aliases a JOIN automation_runs r
          ON r.tenant_id=a.tenant_id AND r.id=a.source_id
          WHERE a.tenant_id=? AND a.session_id=? AND a.source_kind='agent-execution'
            AND r.owner_user_id=? AND 'automation:' || r.id=?
            AND json_extract(r.facts,'$.prepared.schema')='automation-native/v1'
            AND json_extract(r.facts,'$.prepared.binding.closureDigest')=?
            AND json_extract(r.facts,'$.prepared.submission.prompt')=?
            AND json_extract(r.facts,'$.run.status') IN ('pending','running')`,
        params: [
          run.tenantId,
          run.sessionId,
          principal.subject.id,
          String(row.submission_token),
          run.binding.closureDigest,
          String(content.text)
        ],
        expectRows: 1,
        beforeCommit: true
      } satisfies SqliteStatement;
      return (await this.database.query(occurrence.sql, occurrence.params)).rows.length === 1
        ? [...guards, occurrence]
        : null;
    }
    if (row.actor_type === 'service' && row.actor_id === 'delegation') {
      const represented = object(ceiling.onBehalfOf);
      if (
        principal.source !== 'automation' ||
        represented?.source !== 'automation' ||
        represented.userId !== principal.subject.id ||
        typeof content.questionId !== 'string' ||
        typeof ceiling.continuationRunId !== 'string' ||
        ceiling.continuationRunId !== context.continuationRunId ||
        ceiling.questionResponseMode !== context.questionResponseMode ||
        row.submission_token !== `answer:${run.sessionId}:${content.questionId}` ||
        (ceiling.localOwnerAuthentication !== undefined &&
          !jsonDomainDeepEqual(
            ceiling.localOwnerAuthentication,
            principal.localOwnerAuthentication
          ))
      )
        return null;
      // Answering a question does not grant the answerer's permissions. Prove
      // the original task's subject and the exact durable answer, and retain
      // those predicates through the resource commit. Admission may dispatch
      // before the question owner attaches follow_up_input_id to its receipt.
      // The service ceiling may omit host authentication; the accepted binding
      // above and original task below must both carry the identical host proof.
      const answered = {
        sql: `SELECT q.answer,q.answered_by_type,q.answered_by_id,r.input,r.binding
          FROM session_questions q JOIN agent_runs r ON r.id=?
            AND r.tenant_id=q.tenant_id AND r.session_id=q.session_id
          WHERE q.tenant_id=? AND q.session_id=? AND q.question_id=?
            AND q.status='answered' AND q.follow_up_requested=1
            AND (q.follow_up_input_id IS NULL OR q.follow_up_input_id=?)
            AND COALESCE(q.response_mode,'continue')=?
            AND (q.asked_by_run=r.id OR (q.asked_by_run IS NULL AND EXISTS (
              SELECT 1 FROM session_inputs original WHERE original.tenant_id=q.tenant_id
                AND original.session_id=q.session_id AND original.input_seq=q.source_input_seq
                AND json_extract(original.claim,'$.claimedByRun')=r.id)))
            AND r.status IN ('running','succeeded') AND r.parent_run_id IS NULL
            AND r.session_stop_epoch=?`,
        params: [
          context.continuationRunId,
          run.tenantId,
          run.sessionId,
          content.questionId,
          String(row.id),
          context.questionResponseMode ?? 'continue',
          run.sessionStopEpoch ?? -1
        ]
      };
      const source = (await this.database.query(answered.sql, answered.params)).rows[0];
      if (!source) return null;
      try {
        const sourcePrincipal = JSON.parse(String(source.input)).principal;
        const sourceBinding = JSON.parse(String(source.binding));
        if (
          !jsonDomainDeepEqual(sourcePrincipal, sourceBinding.principal) ||
          !jsonDomainDeepEqual(sourcePrincipal.subject, principal.subject) ||
          !jsonDomainDeepEqual(
            sourcePrincipal.localOwnerAuthentication,
            principal.localOwnerAuthentication
          ) ||
          !jsonDomainDeepEqual(JSON.parse(String(source.answer)), content.answer) ||
          !jsonDomainDeepEqual(content.answeredBy, {
            type: source.answered_by_type,
            id: source.answered_by_id
          })
        )
          return null;
      } catch {
        return null;
      }
      guards.push({
        sql: `SELECT 1 FROM (${answered.sql}) WHERE answer=? AND answered_by_type=?
          AND answered_by_id=? AND input=? AND binding=?`,
        params: [
          ...answered.params,
          String(source.answer),
          String(source.answered_by_type),
          String(source.answered_by_id),
          String(source.input),
          String(source.binding)
        ],
        expectRows: 1,
        beforeCommit: true
      });
      return guards;
    }
    const fence = object(ceiling.goalContinuation),
      represented = object(ceiling.onBehalfOf);
    if (
      row.actor_type !== 'service' ||
      row.actor_id !== 'goal-continuation' ||
      principal.source !== 'automation' ||
      represented?.source !== 'automation' ||
      represented.userId !== principal.subject.id ||
      !fence ||
      typeof fence.goalId !== 'string' ||
      !Number.isSafeInteger(fence.wake) ||
      Number(fence.wake) < 1 ||
      row.submission_token !== `goal:${fence.goalId}:wake:${fence.wake}` ||
      content.goalId !== fence.goalId ||
      content.wake !== fence.wake
    )
      return null;
    const goalRead = {
      sql: `SELECT authorization FROM session_goals WHERE id=? AND tenant_id=? AND session_id=?
        AND status IN ('active','budget_exhausted') AND stop_epoch=?`,
      params: [fence.goalId, run.tenantId, run.sessionId, run.sessionStopEpoch ?? -1]
    };
    const goal = (await this.database.query(goalRead.sql, goalRead.params)).rows[0];
    let authorization: Record<string, unknown> | undefined;
    try {
      authorization = object(JSON.parse(String(goal?.authorization)));
    } catch {
      return null;
    }
    if (
      !authorization ||
      authorization.principalId !== principal.subject.id ||
      authorization.historyFromInputSeq !== ceiling.historyFromInputSeq ||
      !jsonDomainDeepEqual(
        authorization.localOwnerAuthentication,
        principal.localOwnerAuthentication
      )
    )
      return null;
    // The accepted submission is the admission fact. A normal wake changes
    // revision/nextWake and may exhaust future wakes before this Run finishes.
    guards.push({
      sql: `SELECT 1 FROM (${goalRead.sql}) WHERE authorization=?`,
      params: [...goalRead.params, String(goal!.authorization)],
      expectRows: 1,
      beforeCommit: true
    });
    return guards;
  }

  /** Sub-statements share the store's owner file; the database handle is kept
   * for future session-side helpers and never queried directly here. */
  admissionStatements(input: SubmitRunInput): SqliteStatement[] {
    const admission = input.sessionAdmission!;
    const principalType = input.principal
      ? input.principal.subject.kind === 'user'
        ? 'human'
        : 'service'
      : null;
    const review = discussionReviewGuard(
      'sqlite',
      input.tenantId,
      admission.sessionId,
      input.principal,
      input.binding,
      input.idempotencyKey,
      input.sessionContext
    );
    // A message the user sent now leaves a held queue, and so does a child Run
    // that continues it: the lineage starts at the parent, which already exists.
    const child = admission.role === 'child';
    return [
      {
        sql: `SELECT lifecycle, dispatch_paused, stop_epoch, main_run_id, policy_revision,
          ${child ? releasedRunSql('sessions', '?') : sentNowInputSql('sessions', 'i.id = ?')} AS sent_now
          FROM sessions WHERE id = ? AND tenant_id = ? AND workspace_id = ?`,
        params: [
          child ? String(admission.parentRunId ?? '') : admission.inputId,
          admission.sessionId,
          input.tenantId,
          input.workspaceId
        ]
      },
      principalType
        ? {
            sql: `SELECT 1 AS member FROM session_memberships WHERE session_id = ? AND tenant_id = ?
              AND principal_type = ? AND principal_id = ? AND status = 'active'
              AND role IN ('owner','editor')`,
            params: [
              admission.sessionId,
              input.tenantId,
              principalType,
              input.principal!.subject.id
            ]
          }
        : // Placeholder row, never consulted: interpretation rejects a missing
          // principal before reading membership.
          { sql: 'SELECT 0 AS member', params: [] },
      ...(admission.role !== 'child'
        ? [
            // session_has_blocking_question (0181) as plain SQL.
            {
              sql: `SELECT EXISTS (
                SELECT 1 FROM session_questions q
                JOIN sessions s ON s.id = q.session_id AND s.tenant_id = q.tenant_id
                JOIN agent_runs r ON r.id = q.asked_by_run AND r.session_id = s.id AND r.tenant_id = s.tenant_id
                JOIN session_memberships m ON m.session_id = s.id AND m.tenant_id = s.tenant_id
                  AND m.principal_id = json_extract(r.input, '$.principal.subject.id')
                  AND m.principal_type = CASE WHEN json_extract(r.input, '$.principal.subject.kind') = 'user'
                    THEN 'human' ELSE 'service' END
                WHERE s.id = ? AND s.tenant_id = ?
                  AND q.status = 'asked' AND q.blocking = 'run'
                  AND r.run_role IN ('root','continuation') AND r.parent_run_id IS NULL
                  AND r.status IN ('pending','running','succeeded')
                  AND r.session_stop_epoch = s.stop_epoch
                  AND m.status = 'active' AND m.role IN ('owner','editor')
                  AND (m.history_grant OR COALESCE(m.history_from_input_seq, s.next_input_seq) <= q.source_input_seq)
              ) AS blocked`,
              params: [admission.sessionId, input.tenantId]
            },
            {
              sql: `SELECT i.id FROM session_inputs i WHERE i.id = ? AND i.session_id = ? AND i.tenant_id = ?
                AND i.status IN ('accepted','queued','attached')
                AND COALESCE(i.authority_ceiling->'discussionReview'->>'inputId','')=?
                AND (i.actor_type <> 'human' OR EXISTS (
                  SELECT 1 FROM session_memberships m WHERE m.session_id = i.session_id
                    AND m.tenant_id = i.tenant_id AND m.principal_type = 'human'
                    AND m.principal_id = i.actor_id AND m.status = 'active'
                    AND m.role IN ('owner','editor')))`,
              params: [
                admission.inputId,
                admission.sessionId,
                input.tenantId,
                input.sessionContext?.discussionReview?.inputId ?? ''
              ]
            },
            {
              sql: `SELECT 1 AS answered FROM session_inputs i JOIN session_questions q
                ON q.session_id = i.session_id AND q.tenant_id = i.tenant_id
                  AND q.question_id = json_extract(i.content, '$.questionId')
                WHERE i.id = ? AND i.actor_type = 'service' AND i.actor_id = 'delegation'
                  AND q.status = 'answered' AND q.follow_up_requested
                  AND json_extract(i.authority_ceiling, '$.continuationRunId') IS NOT NULL
                  AND (q.asked_by_run IS NULL OR q.asked_by_run = json_extract(i.authority_ceiling, '$.continuationRunId'))`,
              params: [admission.inputId]
            },
            {
              // The answered flag joins in, replacing PG's runtime $4 boolean.
              sql: `SELECT 1 AS earlier FROM session_inputs older
                JOIN session_inputs current ON current.id = ?
                LEFT JOIN (
                  SELECT i.id AS answered_id FROM session_inputs i JOIN session_questions q
                    ON q.session_id = i.session_id AND q.tenant_id = i.tenant_id
                      AND q.question_id = json_extract(i.content, '$.questionId')
                  WHERE i.actor_type = 'service' AND i.actor_id = 'delegation' AND q.status = 'answered'
                    AND q.follow_up_requested
                    AND json_extract(i.authority_ceiling, '$.continuationRunId') IS NOT NULL
                    AND (q.asked_by_run IS NULL OR q.asked_by_run = json_extract(i.authority_ceiling, '$.continuationRunId'))
                ) ans ON ans.answered_id = current.id
                WHERE older.session_id = ? AND older.tenant_id = ?
                  AND older.kind IN ('advance','queue')
                  -- Earlier means dispatched first, in the scheduler's order.
                  AND ${dispatchedEarlierSql('older', 'current')}
                  AND (older.status IN ('accepted','attached')
                    OR (older.status = 'queued' AND ans.answered_id IS NULL
                      -- A message sent now passes earlier queued sends, but never a delegation answer.
                      AND NOT (COALESCE(current.queue_position, 0) < 0 AND COALESCE(older.queue_position, 0) >= 0
                        AND NOT (older.actor_type = 'service' AND older.actor_id = 'delegation'))))
                LIMIT 1`,
              params: [admission.inputId, admission.sessionId, input.tenantId]
            },
            {
              sql: `SELECT 1 AS waiting FROM session_questions WHERE session_id = ? AND tenant_id = ?
                AND status = 'answered' AND follow_up_requested AND answer_effects_pending
                AND follow_up_input_id IS NULL LIMIT 1`,
              params: [admission.sessionId, input.tenantId]
            }
          ]
        : []),
      ...(review ? [review] : [])
    ];
  }

  interpretAdmission(
    input: SubmitRunInput,
    results: SqliteResult[],
    runSide: { liveRootRun: boolean; parentAlive: boolean }
  ):
    | { reason: 'session_stopped' | 'session_busy' | 'session_input_unavailable' }
    | {
        runRole: 'root' | 'continuation' | 'child';
      } {
    const admission = input.sessionAdmission!;
    // PG's refusal order, statement for statement.
    const session = results[0]!.rows[0] as
      | {
          lifecycle: string;
          dispatch_paused: number;
          /** Released from a held queue: this Run's own message, or the one its mainline ancestor claimed. */
          sent_now: number;
          stop_epoch: number | null;
          main_run_id: string | null;
          policy_revision: number | string;
        }
      | undefined;
    if (
      !session ||
      session.lifecycle !== 'open' ||
      (Boolean(session.dispatch_paused) && !session.sent_now) ||
      (session.stop_epoch ?? null) !== admission.stopEpoch
    )
      return { reason: 'session_stopped' };
    if (
      admission.policyRevision !== undefined &&
      Number(session.policy_revision) !== admission.policyRevision
    )
      return { reason: 'session_busy' };
    // Recheck the effective execution principal, including service lanes
    // acting for a human — checking only the input's attribution would let a
    // queued lane bypass a later membership downgrade.
    if (!input.principal) return { reason: 'session_input_unavailable' };
    if (
      !results[1]!.rows.length ||
      (input.sessionContext?.discussionReview &&
        (input.sessionContext.discussionReview.requestId !== admission.inputId ||
          !results.at(-1)?.rows.length))
    )
      return { reason: 'session_input_unavailable' };
    if (admission.role !== 'child') {
      if ((results[2]!.rows[0] as { blocked: number } | undefined)?.blocked)
        return { reason: 'session_busy' };
      if (runSide.liveRootRun) return { reason: 'session_busy' };
      if (!results[3]!.rows.length) return { reason: 'session_input_unavailable' };
      const answered = Boolean(results[4]!.rows.length);
      if (results[5]!.rows.length) return { reason: 'session_busy' };
      if (!answered && results[6]!.rows.length) return { reason: 'session_busy' };
      return { runRole: session.main_run_id ? 'continuation' : 'root' };
    }
    if (!runSide.parentAlive) return { reason: 'session_input_unavailable' };
    return { runRole: 'child' };
  }

  claimStatements(input: SubmitRunInput, _runRole: 'root' | 'continuation'): SqliteStatement[] {
    const admission = input.sessionAdmission!;
    const review = discussionReviewGuard(
      'sqlite',
      input.tenantId,
      admission.sessionId,
      input.principal,
      input.binding,
      input.idempotencyKey,
      input.sessionContext
    );
    return [
      ...(review ? [{ ...review, expectRows: 1 }] : []),
      {
        // Guarded equivalents of PG's lock-then-update: the store's submit
        // transaction already serializes on the session coordinate key, so the
        // guards here are the durable defense (CAS failure rolls back the Run
        // insert with the claim). Timestamps are A03's INTEGER epoch-ms.
        sql: `UPDATE sessions SET main_run_id = ?, updated_at = ?
          WHERE id = ? AND tenant_id = ? AND lifecycle = 'open'
            AND (NOT dispatch_paused OR ${sentNowInputSql('sessions', 'i.id = ?')})
            AND stop_epoch IS ?${admission.policyRevision !== undefined ? ' AND policy_revision = ?' : ''}`,
        params: [
          input.runId,
          input.now.getTime(),
          admission.sessionId,
          input.tenantId,
          admission.inputId,
          admission.stopEpoch,
          ...(admission.policyRevision !== undefined
            ? ([admission.policyRevision] as SqliteValue[])
            : [])
        ],
        expectRows: 1
      },
      {
        // A03's claim payload shape (claimNextQueued): claimedByRun/requestRef/
        // claimedAt; PG's status set accepted|queued|attached -> runtime_received.
        sql: `UPDATE session_inputs SET status = 'runtime_received', claim = ?, updated_at = ?
          WHERE id = ? AND session_id = ? AND tenant_id = ? AND status IN ('accepted','queued','attached')`,
        params: [
          json({
            claimedByRun: input.runId,
            requestRef: `session-input:${admission.inputId}`,
            claimedAt: input.now.toISOString()
          }),
          input.now.getTime(),
          admission.inputId,
          admission.sessionId,
          input.tenantId
        ],
        expectRows: 1
      }
    ];
  }

  revalidateStatements(run: SessionRunRevalidation): SqliteStatement[] {
    // The store hands over its freshly read Run record, so every statement is
    // fully parameterized — no read-then-parameterize gap.
    const principal = run.input.principal;
    const context = run.input.sessionContext;
    const review = discussionReviewGuard(
      'sqlite',
      run.tenantId,
      run.sessionId!,
      principal,
      run.binding,
      run.idempotencyKey,
      context
    );
    return [
      {
        sql: `SELECT EXISTS(SELECT 1 FROM session_aliases a WHERE a.session_id = ?
          AND a.source_kind = 'personal-companion') AS h2h,
          (SELECT json_extract(i.authority_ceiling, '$.peerAccess') FROM session_inputs i
           WHERE i.session_id=? AND i.input_seq=?) AS peer_access`,
        params: [run.sessionId!, run.sessionId!, context?.sourceInputSeq ?? -1]
      },
      {
        sql: `SELECT 1 AS member FROM sessions s JOIN session_memberships m
            ON m.session_id = s.id AND m.tenant_id = s.tenant_id
          WHERE s.id = ? AND s.tenant_id = ? AND s.lifecycle = 'open'
            AND (NOT s.dispatch_paused OR ${releasedRunSql('s', '?')})
            AND s.stop_epoch IS ?
            AND m.principal_type = ? AND m.principal_id = ? AND m.status = 'active'
            AND m.role IN ('owner','editor')
            AND (m.history_grant OR COALESCE(m.history_from_input_seq, s.next_input_seq) <= ?)`,
        params: [
          run.sessionId!,
          run.tenantId,
          run.id,
          run.sessionStopEpoch ?? null,
          principal?.subject.kind === 'user' ? 'human' : 'service',
          principal?.subject.id ?? '',
          context?.sourceInputSeq ?? -1
        ]
      },
      {
        sql: `SELECT 1 AS delegation FROM session_delegations d WHERE d.session_id = ? AND d.tenant_id = ?
          AND (d.child_run_id = ? OR (? = 'delegation:' || d.id AND d.child_run_id IS NULL))
          AND d.state IN ('pending','dispatched','waiting_question','awaiting_resolution')`,
        params: [run.sessionId!, run.tenantId, run.id, run.idempotencyKey]
      },
      ...(review ? [review] : [])
    ];
  }

  companionStatements(run: SessionRunRevalidation): SqliteStatement[] {
    return [
      {
        sql: `SELECT i.authority_ceiling,c.settings,COALESCE(c.execution_revision,c.revision) AS revision,a.source_id AS owner_id,
 (SELECT h.owner_id FROM host_owner_legacy_accounts l JOIN host_owners h ON h.owner_id=l.owner_id
  JOIN sessions s ON s.id=a.session_id AND s.tenant_id=h.tenant_id AND s.owner_id=h.owner_user_id
  WHERE l.account_id=json_extract(i.authority_ceiling,'$.companionPolicy.accountId') AND h.owner_id=a.source_id) AS legacy_owner_id
 FROM session_aliases a JOIN session_inputs i ON i.session_id=a.session_id AND i.input_seq=?
 LEFT JOIN companion_settings c ON c.owner_id=a.source_id
 WHERE a.session_id=? AND a.source_kind='personal-companion'`,
        params: [
          run.input.sessionContext?.answeringInputSeq ??
            run.input.sessionContext?.sourceInputSeq ??
            -1,
          run.sessionId!
        ]
      }
    ];
  }
  interpretRevalidate(
    run: SessionRunRevalidation,
    results: SqliteResult[]
  ): { ok: true } | { ok: false; reason: string; message: string } {
    const denied = (reason: string) => ({
      ok: false as const,
      reason,
      message: '会话执行授权已失效，已停止继续派发。'
    });
    // Shared by both execution paths; Session permission is not a model grant.
    if ((results[0]!.rows[0] as { h2h: number } | undefined)?.h2h) {
      if (
        !companionBindingAllowed(
          run.binding,
          results[run.input.sessionContext?.discussionReview ? 4 : 3]?.rows[0]
        )
      )
        return denied('companion_policy_changed');
    }
    const principal = run.input.principal;
    const context = run.input.sessionContext;
    if (
      !principal ||
      principal.tenantId !== run.tenantId ||
      principal.workspaceId !== run.workspaceId ||
      !context ||
      context.sessionId !== run.sessionId ||
      !Number.isSafeInteger(context.sourceInputSeq) ||
      context.sourceInputSeq < 0
    )
      return denied('session_authorization_missing');
    if (!results[1]!.rows.length) return denied('session_authorization_revoked');
    if (context.discussionReview && !results[3]?.rows.length)
      return denied('discussion_reference_changed');
    if (run.runRole === 'child' && !results[2]!.rows.length)
      return denied('delegation_authorization_revoked');
    return { ok: true };
  }
}
