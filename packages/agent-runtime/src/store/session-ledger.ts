import {
  sqliteEngine,
  type EngineValue,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage/driver';
import { jsonDomainDeepEqual } from '@keeco/contracts/json-domain';
import { discussionReviewGuard } from './discussion-review.js';
import {
  authorizeMeetingInput,
  authorizeMeetingResearch,
  MEETING_INPUT_COLUMNS,
  type MeetingSubjectSpace
} from './meeting-research-authorization.js';
import { releasedRunSql } from './queue-position.js';
import type { RunRecord } from '../domain/state.js';

type Executor = Pick<StorageTransaction, 'query'>;
type Row = Record<string, EngineValue>;

/** Current authorization facts; transcript text and driver state are not authorization inputs. */
export type SessionRunRevalidation = Pick<
  RunRecord,
  | 'id'
  | 'tenantId'
  | 'workspaceId'
  | 'idempotencyKey'
  | 'sessionId'
  | 'sessionStopEpoch'
  | 'runRole'
> & {
  binding: Pick<NonNullable<RunRecord['binding']>, 'agent'> | null;
  input: Pick<RunRecord['input'], 'principal' | 'enterpriseMembership'> & {
    sessionContext?: Omit<NonNullable<RunRecord['input']['sessionContext']>, 'sections'>;
  };
};

export type SessionVerdict = { ok: true } | { ok: false; reason: string; message: string };
type SessionAuthority = {
  verdict: SessionVerdict;
  peer: { evidence: unknown; sessionId: string } | null;
};

/**
 * A predicate a host's commit fence re-runs in the transaction that commits a
 * resource write; `beforeCommit` repeats it immediately before COMMIT.
 */
export interface CommitGuardStatement {
  sql: string;
  params?: EngineValue[];
  expectRows?: number;
  beforeCommit?: true;
}

/** What differs between the hosts that keep Session tables beside the run ledger. */
export interface SessionLedgerHost {
  /** The id space of `session_meetings.owner_id`. */
  readonly meetingSubjects: MeetingSubjectSpace;
  /** The JSON dialect of the Session unit's discussion-review predicate. */
  readonly discussionDialect: 'pg' | 'sqlite';
  /** Whether the account directory shares this database, so enterprise membership is checked. */
  readonly enterpriseDirectory: boolean;
  /** The automation unit's predicate that an accepted execution entry is its live prepared occurrence. */
  readonly automationOccurrence?: (occurrence: {
    tenantId: string;
    sessionId: string;
    ownerUserId: string;
    submissionToken: string;
    closureDigest: string;
    prompt: string;
  }) => CommitGuardStatement;
}

const DENIED = '会话执行授权已失效，已停止继续派发。';

const denied = (reason: string): SessionVerdict => ({ ok: false, reason, message: DENIED });

const parseJson = (value: EngineValue | undefined): unknown =>
  value == null ? null : JSON.parse(String(value));

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** The guard that the value of `column` is still exactly `value`, NULL included. */
const sameValue = (column: string, value: EngineValue | undefined) =>
  value == null
    ? { sql: `${column} IS NULL`, params: [] as EngineValue[] }
    : { sql: `${column} = ?`, params: [value] };

// Only the authorization facts leave the database: a binding carries its whole tool closure.
const AUTH_CONTEXT = [
  'sessionId',
  'sourceInputSeq',
  'answeringInputSeq',
  'executionOptions',
  'discussionReview',
  'policyRevision',
  'digest'
] as const satisfies readonly (keyof NonNullable<
  SessionRunRevalidation['input']['sessionContext']
>)[];
const REVALIDATION_COLUMNS = `id, tenant_id, workspace_id, idempotency_key, session_id, session_stop_epoch, run_role,
  CAST(binding -> 'agent' AS TEXT) AS agent, CAST(input -> 'principal' AS TEXT) AS principal,
  CAST(input -> 'enterpriseMembership' AS TEXT) AS enterprise_membership,
  ${AUTH_CONTEXT.map((key) => `CAST(input -> 'sessionContext' -> '${key}' AS TEXT) AS "${key}"`).join(', ')}`;
const READ_AUTHORITY = `SELECT ${REVALIDATION_COLUMNS} FROM agent_runs WHERE id = ?`;

function revalidationRecord(row: Row): SessionRunRevalidation {
  const principal = parseJson(row['principal']) as RunRecord['input']['principal'];
  const enterpriseMembership = parseJson(
    row['enterprise_membership']
  ) as RunRecord['input']['enterpriseMembership'];
  const context =
    row['sessionId'] == null
      ? undefined
      : (Object.fromEntries(
          AUTH_CONTEXT.filter((key) => row[key] != null).map((key) => [key, parseJson(row[key])])
        ) as NonNullable<SessionRunRevalidation['input']['sessionContext']>);
  const agent = parseJson(row['agent']) as NonNullable<RunRecord['binding']>['agent'];
  return {
    id: String(row['id']),
    tenantId: String(row['tenant_id']),
    workspaceId: String(row['workspace_id']),
    idempotencyKey: String(row['idempotency_key']),
    binding: agent ? { agent } : null,
    ...(row['session_id'] == null ? {} : { sessionId: String(row['session_id']) }),
    sessionStopEpoch: row['session_stop_epoch'] == null ? null : Number(row['session_stop_epoch']),
    ...(row['run_role'] == null
      ? {}
      : { runRole: String(row['run_role']) as NonNullable<RunRecord['runRole']> }),
    input: {
      ...(principal ? { principal } : {}),
      ...(enterpriseMembership ? { enterpriseMembership } : {}),
      ...(context ? { sessionContext: context } : {})
    }
  };
}

/** The resource's tenant identifies the enterprise. A user's other memberships are unrelated. */
export async function sessionEnterpriseMember(
  on: Executor,
  tenantId: string,
  principal: NonNullable<RunRecord['input']['principal']>,
  legacyRunId?: string
): Promise<{ accountId: string; linkedAt: string } | undefined> {
  const accountId = principal.accountAuthentication?.accountId ?? null;
  const { rows } = await on.query(
    `SELECT m.account_id, m.linked_at_epoch FROM identity_account_memberships m
       JOIN identity_users u ON u.id = m.user_id AND u.tenant_id = m.tenant_id AND u.status = 'active'
       JOIN identity_accounts a ON a.id = m.account_id AND a.status = 'active'
       JOIN identity_tenants t ON t.id = m.tenant_id AND t.status = 'active'
      WHERE m.tenant_id = ? AND m.user_id = ? AND m.status = 'linked' AND m.linked_at_epoch IS NOT NULL
        AND (CAST(? AS TEXT) IS NULL OR (m.account_id = ? AND NOT t.sso_required))
        AND (CAST(? AS TEXT) IS NULL OR m.linked_at <= (SELECT created_at FROM agent_runs WHERE id = ?))`,
    [tenantId, principal.subject.id, accountId, accountId, legacyRunId ?? null, legacyRunId ?? null]
  );
  const member = rows[0];
  return member
    ? { accountId: String(member['account_id']), linkedAt: String(member['linked_at_epoch']) }
    : undefined;
}

/** Whether the tenant is an enterprise, whose users act only through a live membership. */
export async function enterpriseTenant(on: Executor, tenantId: string): Promise<boolean> {
  const { rows } = await on.query(
    "SELECT id FROM identity_tenants WHERE id = ? AND kind IN ('organization', 'team')",
    [tenantId]
  );
  return rows.length > 0;
}

/** The statements that decide a Session Run's live authority, with what each must still return. */
interface Revalidation {
  /** The source input's ceiling, whose peer authorization only the host can judge. */
  ceiling: { sql: string; params: EngineValue[] };
  membership: { sql: string; params: EngineValue[] };
  delegation: { sql: string; params: EngineValue[] };
  review: { sql: string; params: EngineValue[] } | undefined;
}

// SQL NULL is absent. A JSON null is explicit evidence and must fail peer validation.
function sessionAuthority(sessionId: string, evidence: EngineValue | undefined): SessionAuthority {
  return {
    verdict: { ok: true },
    peer: evidence == null ? null : { evidence: parseJson(evidence), sessionId }
  };
}

async function readPeerAuthority(
  on: Executor,
  sessionId: string,
  tenantId: string,
  inputSeq: number
): Promise<SessionAuthority> {
  const peer = (
    await on.query(
      `SELECT CAST(authority_ceiling -> 'peerAccess' AS TEXT) AS peer_access FROM session_inputs
        WHERE session_id = ? AND tenant_id = ? AND input_seq = ?`,
      [sessionId, tenantId, inputSeq],
      'session.peerSource'
    )
  ).rows.find((source) => source['peer_access'] != null);
  return sessionAuthority(sessionId, peer?.['peer_access']);
}

// The answering input identifies the meeting. Peer access belongs to the original
// source, which a continuation or delegation may have left several inputs behind.
export async function authorizeSessionMembership(
  on: Executor,
  membership: Revalidation['membership'],
  input: {
    subjects: MeetingSubjectSpace;
    sessionId: string;
    answeringInputSeq: number;
    taskMode: string | undefined;
    peerSource?: { tenantId: string; inputSeq: number };
  }
): Promise<SessionAuthority> {
  const { sessionId, answeringInputSeq, peerSource } = input;
  const sameInput = peerSource && peerSource.inputSeq === answeringInputSeq;
  const origin = sameInput ? undefined : peerSource;
  const peerColumn = sameInput
    ? ", CASE WHEN answer.tenant_id = ? THEN CAST(answer.authority_ceiling -> 'peerAccess' AS TEXT) END AS peer_access"
    : origin
      ? ", CAST(origin.authority_ceiling -> 'peerAccess' AS TEXT) AS peer_access"
      : '';
  const row = (
    await on.query(
      `SELECT ${MEETING_INPUT_COLUMNS}${peerColumn}
         FROM (${membership.sql}) live_member
         LEFT JOIN session_inputs answer ON answer.session_id = ? AND answer.input_seq = ?
         ${origin ? 'LEFT JOIN session_inputs origin ON origin.session_id = ? AND origin.tenant_id = ? AND origin.input_seq = ?' : ''}`,
      [
        ...(sameInput ? [peerSource.tenantId] : []),
        ...membership.params,
        sessionId,
        answeringInputSeq,
        ...(origin ? [sessionId, origin.tenantId, origin.inputSeq] : [])
      ],
      peerSource ? 'session.membershipAndInputs' : 'ledger.membershipAndInput'
    )
  ).rows[0];
  if (!row) return { verdict: denied('session_authorization_revoked'), peer: null };
  if (
    !(await authorizeMeetingInput(
      async (sql, params) => (await on.query(sql, params, 'session.meetingResearch')).rows,
      input.subjects,
      sessionId,
      row,
      input.taskMode
    ))
  )
    return { verdict: denied('meeting_research_source_changed'), peer: null };
  // A verified meeting stamp required further reads. Judge the peer only after those checks.
  if (peerSource && row['research_stamp'] != null)
    return readPeerAuthority(on, sessionId, peerSource.tenantId, peerSource.inputSeq);
  return sessionAuthority(sessionId, row['peer_access']);
}

/**
 * The Session side of the run ledger, written once for every host that keeps
 * Session tables in the run store's database. Reads run on the executor the
 * caller passes: the engine, or the transaction that commits on them.
 */
export class SessionLedger {
  constructor(
    protected readonly engine: StorageEngine | undefined,
    readonly host: SessionLedgerHost
  ) {}

  private statements(run: SessionRunRevalidation): Revalidation {
    const principal = run.input.principal;
    const context = run.input.sessionContext;
    const review = discussionReviewGuard(
      this.host.discussionDialect,
      run.tenantId,
      run.sessionId!,
      principal,
      run.binding,
      run.idempotencyKey,
      context
    );
    return {
      ceiling: {
        sql: 'SELECT id, authority_ceiling FROM session_inputs WHERE session_id = ? AND input_seq = ?',
        params: [run.sessionId!, context?.sourceInputSeq ?? -1]
      },
      membership: {
        sql: `SELECT 1 AS member FROM sessions s JOIN session_memberships m
            ON m.session_id = s.id AND m.tenant_id = s.tenant_id
          WHERE s.id = ? AND s.tenant_id = ? AND s.lifecycle = 'open'
            -- A message the user sent now stays authorized while its queue is held,
            -- and so does a child Run descending from it.
            AND (NOT s.dispatch_paused OR ${releasedRunSql('s', '?')})
            AND s.stop_epoch = ?
            AND m.principal_type = ? AND m.principal_id = ? AND m.status = 'active'
            AND m.role IN ('owner', 'editor')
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
      delegation: {
        sql: `SELECT 1 AS delegation FROM session_delegations d WHERE d.session_id = ? AND d.tenant_id = ?
          AND (d.child_run_id = ? OR (? = 'delegation:' || d.id AND d.child_run_id IS NULL))
          AND d.state IN ('pending', 'dispatched', 'waiting_question', 'awaiting_resolution')`,
        params: [run.sessionId!, run.tenantId, run.id, run.idempotencyKey]
      },
      review: review && { sql: review.sql, params: [...review.params] as EngineValue[] }
    };
  }

  // A hint contains only the previous lookup keys, never a verdict or query results.
  // A changed binding, a meeting or a peer check can require different reads.
  private membershipHint:
    { runId: string; sql: string; params: readonly EngineValue[] } | undefined;

  async revalidateBatch(
    engine: StorageEngine,
    runId: string,
    expectedSessionId?: string
  ): Promise<SessionVerdict | undefined> {
    const hint = this.membershipHint;
    if (!hint || hint.runId !== runId) return;
    const reads = [
      { sql: READ_AUTHORITY, params: [runId] },
      { sql: hint.sql, params: hint.params }
    ];
    const results = await engine.transaction(reads);
    const changed = Symbol();
    let index = 0;
    // Use the ordinary decision code only with the exact reads it would issue.
    // Anything else restarts in an interactive transaction, including peer judges.
    const batch: Executor = {
      query: async (sql, params = []) => {
        const read = reads[index];
        if (
          !read ||
          sql !== read.sql ||
          params.length !== read.params.length ||
          !params.every((value, i) => value === read.params[i])
        )
          throw changed;
        return results[index++]!;
      }
    };
    try {
      const result = await this.revalidate(batch, runId, expectedSessionId);
      if (!result.peer && index === reads.length) return result.verdict;
    } catch (error) {
      if (error !== changed) throw error;
    }
    if (this.membershipHint === hint) this.membershipHint = undefined;
  }

  /** The Run's live Session authority as `on` reads it; the Run row is read there too. */
  async revalidate(
    on: Executor,
    runId: string,
    expectedSessionId?: string
  ): Promise<SessionAuthority> {
    const row = (await on.query(READ_AUTHORITY, [runId], 'session.revalidateRun')).rows[0];
    if (!row) return { verdict: denied('run_missing'), peer: null };
    if (expectedSessionId !== undefined && row['session_id'] !== expectedSessionId)
      return { verdict: denied('session_binding_mismatch'), peer: null };
    // Runs outside a Session keep their binding policy.
    if (row['session_id'] == null) return { verdict: { ok: true }, peer: null };
    if (this.host.enterpriseDirectory || this.membershipHint?.runId === runId)
      return this.revalidateRecord(on, revalidationRecord(row));
    let hint: typeof this.membershipHint;
    const observed = await this.revalidateRecord(
      {
        query: (sql, params = [], label) => {
          if (label === 'session.membershipAndInputs') hint = { runId, sql, params };
          return on.query(sql, params, label);
        }
      },
      revalidationRecord(row)
    );
    if (hint && observed.verdict.ok && !observed.peer) this.membershipHint = hint;
    return observed;
  }

  /** The decision of `revalidate` for a Run record the caller read on `on`. */
  async revalidateRecord(on: Executor, run: SessionRunRevalidation): Promise<SessionAuthority> {
    const refuse = (reason: string) => ({ verdict: denied(reason), peer: null });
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
      return refuse('session_authorization_missing');
    const sealed = run.input.enterpriseMembership;
    if (principal.subject.kind === 'user' && (sealed || this.host.enterpriseDirectory)) {
      const enterprise =
        this.host.enterpriseDirectory && (await enterpriseTenant(on, run.tenantId));
      if (enterprise || sealed) {
        const member =
          enterprise &&
          (await sessionEnterpriseMember(on, run.tenantId, principal, sealed ? undefined : run.id));
        if (
          !member ||
          (sealed && (sealed.accountId !== member.accountId || sealed.linkedAt !== member.linkedAt))
        )
          return refuse('enterprise_membership_revoked');
      }
    }
    const statements = this.statements(run);
    if (!statements.review && run.runRole !== 'child')
      return authorizeSessionMembership(on, statements.membership, {
        subjects: this.host.meetingSubjects,
        sessionId: run.sessionId!,
        answeringInputSeq: context.answeringInputSeq ?? context.sourceInputSeq,
        taskMode: context.executionOptions?.taskMode,
        peerSource: { tenantId: run.tenantId, inputSeq: context.sourceInputSeq }
      });
    const passes = async (statement: Revalidation['membership'], label: string) =>
      (await on.query(statement.sql, statement.params, label)).rows.length > 0;
    if (!(await passes(statements.membership, 'session.membership')))
      return refuse('session_authorization_revoked');
    if (statements.review && !(await passes(statements.review, 'session.discussionReview')))
      return refuse('discussion_reference_changed');
    if (
      !(await authorizeMeetingResearch(
        async (sql, values) => (await on.query(sql, values, 'session.meetingResearch')).rows,
        this.host.meetingSubjects,
        run.sessionId!,
        context.answeringInputSeq ?? context.sourceInputSeq,
        context.executionOptions?.taskMode
      ))
    )
      return refuse('meeting_research_source_changed');
    if (run.runRole === 'child' && !(await passes(statements.delegation, 'session.delegation')))
      return refuse('delegation_authorization_revoked');
    return readPeerAuthority(on, run.sessionId!, run.tenantId, context.sourceInputSeq);
  }

  /**
   * What the Run's Session authority reads, as commit guards that hold each
   * result as it stands now. Null when the source input carries a peer
   * authorization, which no local statement can fence.
   */
  async revalidationGuards(
    on: Executor,
    run: SessionRunRevalidation
  ): Promise<CommitGuardStatement[] | null> {
    const statements = this.statements(run);
    const sources = (await on.query(statements.ceiling.sql, statements.ceiling.params)).rows;
    if (
      sources.some(
        (source) => object(parseJson(source['authority_ceiling']))?.['peerAccess'] != null
      )
    )
      return null;
    const ceiling = sameValue('authority_ceiling', sources[0]?.['authority_ceiling']);
    const guards: CommitGuardStatement[] = [
      sources.length
        ? {
            sql: `SELECT id FROM session_inputs WHERE id = ? AND session_id = ? AND input_seq = ? AND ${ceiling.sql}`,
            params: [sources[0]!['id']!, ...statements.ceiling.params, ...ceiling.params],
            expectRows: 1
          }
        : { ...statements.ceiling, expectRows: 0 }
    ];
    for (const statement of [statements.membership, statements.delegation, statements.review])
      if (statement)
        guards.push({
          ...statement,
          expectRows: (await on.query(statement.sql, statement.params)).rows.length
        });
    return guards;
  }

  /**
   * The accepted Session input that admitted a local native operation, and
   * the facts its subject relied on, as commit guards for the resource write.
   * Null when the Run's subject is not proven by its own accepted input.
   */
  async nativeSubjectGuards(
    run: RunRecord,
    residentCall = false
  ): Promise<CommitGuardStatement[] | null> {
    const on = this.engine;
    const principal = run.input.principal;
    const context = run.input.sessionContext;
    if (
      !on ||
      !principal?.localOwnerAuthentication ||
      principal.subject.kind !== 'user' ||
      !run.sessionId ||
      context?.sessionId !== run.sessionId ||
      !context.answeringInputSeq ||
      run.parentRunId ||
      (run.binding?.agent &&
        !(
          residentCall &&
          run.binding.agent.capabilityPolicy === 'session' &&
          principal.source === 'trusted-local'
        )) ||
      run.binding?.agentDebug
    )
      return null;
    const rows = (
      await on.query(
        `SELECT i.id, i.actor_type, i.actor_id, i.authority_ceiling, i.content, i.claim,
           s.submission_token, s.payload_digest
         FROM session_inputs i JOIN session_submissions s ON s.tenant_id = i.tenant_id
           AND s.session_id = i.session_id AND s.input_id = i.id AND s.actor_id = i.actor_id
           AND s.status = 'accepted'
         WHERE i.tenant_id = ? AND i.session_id = ? AND i.input_seq = ?
           AND i.status IN ('accepted', 'queued', 'attached', 'runtime_received', 'applied')
           AND i.kind IN ('advance', 'queue')`,
        [run.tenantId, run.sessionId, context.answeringInputSeq]
      )
    ).rows;
    if (rows.length !== 1) return null;
    const row = rows[0]!;
    let ceiling: Record<string, unknown> | undefined,
      content: Record<string, unknown> | undefined,
      claim: Record<string, unknown> | undefined;
    try {
      ceiling = object(parseJson(row['authority_ceiling']));
      content = object(parseJson(row['content']));
      claim = object(parseJson(row['claim']));
    } catch {
      return null;
    }
    const acceptedBinding = object(ceiling?.['executionBinding']);
    if (
      !ceiling ||
      !content ||
      !claim ||
      run.idempotencyKey !== `session-input:${String(row['id'])}` ||
      claim['claimedByRun'] !== run.id ||
      claim['requestRef'] !== run.idempotencyKey ||
      ceiling['tenantId'] !== run.tenantId ||
      ceiling['workspaceId'] !== run.workspaceId ||
      !jsonDomainDeepEqual(acceptedBinding?.['principal'], principal) ||
      acceptedBinding?.['closureDigest'] !== run.binding?.closureDigest ||
      !jsonDomainDeepEqual(
        ceiling['executionOptions'] ?? { approvalMode: 'on_demand' },
        context.executionOptions
      )
    )
      return null;
    const guards: CommitGuardStatement[] = [
      {
        sql: `SELECT id FROM session_inputs WHERE id = ? AND tenant_id = ? AND session_id = ? AND input_seq = ?
          AND status IN ('accepted', 'queued', 'attached', 'runtime_received', 'applied')
          AND kind IN ('advance', 'queue') AND actor_type = ? AND actor_id = ?
          AND authority_ceiling = ? AND content = ? AND claim = ?`,
        params: [
          row['id']!,
          run.tenantId,
          run.sessionId,
          context.answeringInputSeq,
          row['actor_type']!,
          row['actor_id']!,
          row['authority_ceiling']!,
          row['content']!,
          row['claim']!
        ],
        expectRows: 1,
        beforeCommit: true
      },
      {
        sql: `SELECT input_id FROM session_submissions WHERE tenant_id = ? AND session_id = ?
          AND input_id = ? AND actor_id = ? AND status = 'accepted'
          AND submission_token = ? AND payload_digest = ?`,
        params: [
          run.tenantId,
          run.sessionId,
          row['id']!,
          row['actor_id']!,
          row['submission_token']!,
          row['payload_digest']!
        ],
        expectRows: 1,
        beforeCommit: true
      }
    ];
    if (row['actor_type'] === 'human') {
      const peer = principal.peerAccess;
      return principal.source === (peer ? 'peer-device' : 'trusted-local') &&
        row['actor_id'] === principal.subject.id &&
        (!peer || peer.sessionId === run.sessionId) &&
        jsonDomainDeepEqual(ceiling['peerAccess'], peer) &&
        jsonDomainDeepEqual(ceiling['localOwnerAuthentication'], principal.localOwnerAuthentication)
        ? guards
        : null;
    }
    if (principal.peerAccess) return null;
    if (row['actor_type'] === 'service' && row['actor_id'] === 'execution-entry') {
      if (
        principal.source !== 'automation' ||
        !run.binding?.pluginComposition?.length ||
        !jsonDomainDeepEqual(ceiling['entryBinding'], acceptedBinding) ||
        !jsonDomainDeepEqual(
          ceiling['localOwnerAuthentication'],
          principal.localOwnerAuthentication
        ) ||
        !jsonDomainDeepEqual(ceiling['onBehalfOf'], {
          source: 'automation',
          userId: principal.subject.id
        }) ||
        !this.host.automationOccurrence
      )
        return null;
      // Dispatch can precede projection of the native run ID. The prepared occurrence,
      // its owner, accepted input and alias are already durable at that point.
      const occurrence = {
        ...this.host.automationOccurrence({
          tenantId: run.tenantId,
          sessionId: run.sessionId,
          ownerUserId: principal.subject.id,
          submissionToken: String(row['submission_token']),
          closureDigest: run.binding.closureDigest,
          prompt: String(content['text'])
        }),
        expectRows: 1,
        beforeCommit: true as const
      };
      return (await on.query(occurrence.sql, occurrence.params)).rows.length === 1
        ? [...guards, occurrence]
        : null;
    }
    if (row['actor_type'] === 'service' && row['actor_id'] === 'delegation') {
      const represented = object(ceiling['onBehalfOf']);
      if (
        principal.source !== 'automation' ||
        represented?.['source'] !== 'automation' ||
        represented['userId'] !== principal.subject.id ||
        typeof content['questionId'] !== 'string' ||
        typeof ceiling['continuationRunId'] !== 'string' ||
        ceiling['continuationRunId'] !== context.continuationRunId ||
        ceiling['questionResponseMode'] !== context.questionResponseMode ||
        row['submission_token'] !== `answer:${run.sessionId}:${content['questionId']}` ||
        (ceiling['localOwnerAuthentication'] !== undefined &&
          !jsonDomainDeepEqual(
            ceiling['localOwnerAuthentication'],
            principal.localOwnerAuthentication
          ))
      )
        return null;
      // Answering a question does not grant the answerer's permissions. Prove
      // the original task's subject and the exact durable answer, and retain
      // those facts through the resource commit. Admission may dispatch before
      // the question owner attaches follow_up_input_id to its receipt. The
      // service ceiling may omit host authentication; the accepted binding
      // above and the original task below must both carry the identical proof.
      const sourceRunId = context.continuationRunId!;
      const question = (
        await on.query(
          `SELECT question_id, answer, answered_by_type, answered_by_id, asked_by_run,
             source_input_seq, follow_up_input_id
           FROM session_questions WHERE tenant_id = ? AND session_id = ? AND question_id = ?
             AND status = 'answered' AND follow_up_requested
             AND (follow_up_input_id IS NULL OR follow_up_input_id = ?)
             AND COALESCE(response_mode, 'continue') = ?`,
          [
            run.tenantId,
            run.sessionId,
            content['questionId'],
            String(row['id']),
            context.questionResponseMode ?? 'continue'
          ]
        )
      ).rows[0];
      const source = (
        await on.query(
          `SELECT id, input, binding FROM agent_runs WHERE id = ? AND tenant_id = ? AND session_id = ?
             AND status IN ('running', 'succeeded') AND parent_run_id IS NULL AND session_stop_epoch = ?`,
          [sourceRunId, run.tenantId, run.sessionId, run.sessionStopEpoch ?? -1]
        )
      ).rows[0];
      if (!question || !source) return null;
      const askedBy = question['asked_by_run'];
      if (askedBy != null && askedBy !== sourceRunId) return null;
      const original =
        askedBy == null
          ? {
              sql: `SELECT id FROM session_inputs WHERE tenant_id = ? AND session_id = ?
                AND input_seq = ? AND claimed_by_run = ?`,
              params: [run.tenantId, run.sessionId, question['source_input_seq']!, sourceRunId]
            }
          : null;
      if (original && !(await on.query(original.sql, original.params)).rows.length) return null;
      try {
        const sourcePrincipal = (parseJson(source['input']) as RunRecord['input']).principal;
        const sourceBinding = parseJson(source['binding']) as RunRecord['binding'];
        if (
          !jsonDomainDeepEqual(sourcePrincipal, sourceBinding?.principal) ||
          !jsonDomainDeepEqual(sourcePrincipal?.subject, principal.subject) ||
          !jsonDomainDeepEqual(
            sourcePrincipal?.localOwnerAuthentication,
            principal.localOwnerAuthentication
          ) ||
          !jsonDomainDeepEqual(parseJson(question['answer']), content['answer']) ||
          !jsonDomainDeepEqual(content['answeredBy'], {
            type: question['answered_by_type'],
            id: question['answered_by_id']
          })
        )
          return null;
      } catch {
        return null;
      }
      const asked =
        askedBy == null
          ? { sql: '(asked_by_run IS NULL OR asked_by_run = ?)', params: [sourceRunId] }
          : { sql: 'asked_by_run = ?', params: [sourceRunId] };
      guards.push(
        {
          sql: `SELECT question_id FROM session_questions WHERE tenant_id = ? AND session_id = ?
            AND question_id = ? AND status = 'answered' AND follow_up_requested
            AND COALESCE(response_mode, 'continue') = ? AND answer = ?
            AND answered_by_type = ? AND answered_by_id = ?
            AND (follow_up_input_id IS NULL OR follow_up_input_id = ?) AND ${asked.sql}`,
          params: [
            run.tenantId,
            run.sessionId,
            content['questionId'],
            context.questionResponseMode ?? 'continue',
            question['answer']!,
            question['answered_by_type']!,
            question['answered_by_id']!,
            String(row['id']),
            ...asked.params
          ],
          expectRows: 1,
          beforeCommit: true
        },
        {
          sql: `SELECT id FROM agent_runs WHERE id = ? AND tenant_id = ? AND session_id = ?
            AND status IN ('running', 'succeeded') AND parent_run_id IS NULL
            AND session_stop_epoch = ? AND input = ? AND binding = ?`,
          params: [
            sourceRunId,
            run.tenantId,
            run.sessionId,
            run.sessionStopEpoch ?? -1,
            source['input']!,
            source['binding']!
          ],
          expectRows: 1,
          beforeCommit: true
        },
        ...(original ? [{ ...original, expectRows: 1, beforeCommit: true as const }] : [])
      );
      return guards;
    }
    const fence = object(ceiling['goalContinuation']),
      represented = object(ceiling['onBehalfOf']);
    if (
      row['actor_type'] !== 'service' ||
      row['actor_id'] !== 'goal-continuation' ||
      principal.source !== 'automation' ||
      represented?.['source'] !== 'automation' ||
      represented['userId'] !== principal.subject.id ||
      !fence ||
      typeof fence['goalId'] !== 'string' ||
      !Number.isSafeInteger(fence['wake']) ||
      Number(fence['wake']) < 1 ||
      row['submission_token'] !== `goal:${fence['goalId']}:wake:${fence['wake']}` ||
      content['goalId'] !== fence['goalId'] ||
      content['wake'] !== fence['wake']
    )
      return null;
    const goalRead = {
      sql: `SELECT authorization FROM session_goals WHERE id = ? AND tenant_id = ? AND session_id = ?
        AND status IN ('active', 'budget_exhausted') AND stop_epoch = ?`,
      params: [fence['goalId'], run.tenantId, run.sessionId, run.sessionStopEpoch ?? -1]
    };
    const goal = (await on.query(goalRead.sql, goalRead.params)).rows[0];
    let authorization: Record<string, unknown> | undefined;
    try {
      authorization = object(parseJson(goal?.['authorization']));
    } catch {
      return null;
    }
    if (
      !authorization ||
      authorization['principalId'] !== principal.subject.id ||
      authorization['historyFromInputSeq'] !== ceiling['historyFromInputSeq'] ||
      !jsonDomainDeepEqual(
        authorization['localOwnerAuthentication'],
        principal.localOwnerAuthentication
      )
    )
      return null;
    // The accepted submission is the admission fact. A normal wake changes
    // revision/nextWake and may exhaust future wakes before this Run finishes.
    guards.push({
      sql: `${goalRead.sql} AND authorization = ?`,
      params: [...goalRead.params, goal!['authorization']!],
      expectRows: 1,
      beforeCommit: true
    });
    return guards;
  }
}

/** The Session ledger of a personal host's SQLite owner file. */
export class PgMirroringSessionLedgerQueries extends SessionLedger {
  constructor(database?: Parameters<typeof sqliteEngine>[0]) {
    super(database && sqliteEngine(database), {
      meetingSubjects: 'owner',
      discussionDialect: 'sqlite',
      enterpriseDirectory: false,
      automationOccurrence: (occurrence) => ({
        sql: `SELECT 1 FROM session_aliases a JOIN automation_runs r
          ON r.tenant_id = a.tenant_id AND r.id = a.source_id
          WHERE a.tenant_id = ? AND a.session_id = ? AND a.source_kind = 'agent-execution'
            AND r.owner_user_id = ? AND 'automation:' || r.id = ?
            AND json_extract(r.prepared, '$.schema') = 'automation-native/v1'
            AND json_extract(r.prepared, '$.binding.closureDigest') = ?
            AND json_extract(r.prepared, '$.submission.prompt') = ?
            AND r.status IN ('pending', 'running')`,
        params: [
          occurrence.tenantId,
          occurrence.sessionId,
          occurrence.ownerUserId,
          occurrence.submissionToken,
          occurrence.closureDigest,
          occurrence.prompt
        ]
      })
    });
  }
}
