import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
// Pending A01 export requests (same note as the T08/T09/T11 suites): the
// SQLite stores below ship from their packages' src until the '@keeco/session'
// / index exports land; tests then resolve them through dist like every other
// backend suite.
import { openSqliteSessionStore } from '../packages/plugins/src/modules/sessions/service/src/sqlite.js';
import type { SqlSessionStore } from '../packages/plugins/src/modules/sessions/service/src/session-store.js';
import { SqliteSessionDelegationStore } from '../packages/plugins/src/modules/sessions/service/src/delegation-sqlite.js';
import { SqliteRunStore } from '../packages/agent-runtime/src/store/sqlite.js';
import type { CreateDelegationInput } from '../packages/plugins/src/modules/sessions/service/src/delegation.js';

const T0 = new Date();

/**
 * EC-06a durable substrate: the personal-local owner persists delegations,
 * exclusive resource claims and questions through the SAME store contract as
 * the PG twin — a crashed desktop host must forget none of them. Assertions
 * mirror twin semantics verified against pg.ts/memory.ts line-by-line.
 */
describe('personal-local delegation store (SQLite owner)', () => {
  let directory: string;
  let database: SqliteDatabase;
  let sessions: SqlSessionStore;
  let store: SqliteSessionDelegationStore;
  const scope = { tenantId: 'tenant-a' };

  const seedSession = async (sessionId: string, tenantId = 'tenant-a') =>
    sessions.createSession({
      sessionId,
      tenantId,
      workspaceId: 'ws-1',
      ownerType: 'human',
      ownerId: 'user-owner',
      title: 'delegation suite',
      now: T0
    });

  const delegationInput = (
    overrides: Partial<CreateDelegationInput> = {}
  ): CreateDelegationInput => ({
    delegationId: 'del_1',
    parentRunId: 'run_parent_1',
    kind: 'task',
    taskPrompt: 'summarize the report',
    resultSchema: {
      type: 'object',
      required: ['summary'],
      properties: { summary: { type: 'string' } }
    },
    context: { taskPrompt: 'summarize the report', inputs: { doc: 'a.txt' } },
    recoveryCapability: null,
    depth: 1,
    resourceKeys: [],
    waitFor: [],
    createdByType: 'human',
    createdById: 'user-owner',
    authorityCeiling: null,
    now: T0,
    ...overrides
  });

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-delegation-'));
    database = await SqliteDatabase.open(join(directory, 'owner.db'));
    sessions = await openSqliteSessionStore(database);
    store = new SqliteSessionDelegationStore(database);
    await store.initialize();
    await seedSession('sess_1');
  });

  afterEach(async () => {
    try {
      await database.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps the lists of rows written before the list columns, across reopening', async () => {
    const at = T0.toISOString();
    await database.transaction([
      {
        sql: `INSERT INTO session_delegations (id, tenant_id, session_id, parent_run_id, kind,
          task_prompt, result_schema, context, depth, resource_keys, wait_for, state,
          created_by_type, created_by_id, created_at, updated_at)
          VALUES ('del_legacy', 'tenant-a', 'sess_1', 'run_parent_1', 'task', 'p', '{}', '{}', 1,
            '["doc:a"]', '["del_other"]', 'dispatched', 'human', 'user-owner', ?, ?)`,
        params: [at, at]
      },
      {
        sql: `INSERT INTO session_questions (tenant_id, session_id, question_id, question, blocking,
          waiting_delegation_ids, status, created_at)
          VALUES ('tenant-a', 'sess_1', 'q_legacy', 'which?', 'dependencies', '["del_legacy"]',
            'asked', ?)`,
        params: [at]
      }
    ]);
    const reopened = await SqliteSessionDelegationStore.open(database);
    expect(await reopened.getDelegation(scope, 'sess_1', 'del_legacy')).toMatchObject({
      resourceKeys: ['doc:a'],
      waitFor: ['del_other']
    });
    expect(await reopened.getQuestion(scope, 'sess_1', 'q_legacy')).toMatchObject({
      waitingDelegationIds: ['del_legacy']
    });
    await reopened.settleDelegation(
      scope,
      'sess_1',
      'del_legacy',
      { status: 'canceled', failure: { code: 'user_abandoned', message: 'abandoned' } },
      T0
    );
    expect((await reopened.getQuestion(scope, 'sess_1', 'q_legacy'))?.blocking).toBe('none');
  });

  it('creates, replays and rejects divergent reuse of a delegation credential', async () => {
    const created = await store.createDelegation(scope, 'sess_1', delegationInput());
    expect(created.outcome).toBe('created');
    const record = await store.getDelegation(scope, 'sess_1', 'del_1');
    expect(record).toMatchObject({
      id: 'del_1',
      sessionId: 'sess_1',
      tenantId: 'tenant-a',
      parentRunId: 'run_parent_1',
      childRunId: null,
      kind: 'task',
      depth: 1,
      state: 'pending',
      result: null,
      resultDigest: null,
      resultValid: null,
      failure: null,
      createdByType: 'human',
      createdById: 'user-owner',
      authorityCeiling: null,
      executionScope: null
    });
    expect(record?.waitFor).toEqual([]);
    expect(record?.createdAt.getTime()).toBe(T0.getTime());

    expect((await store.createDelegation(scope, 'sess_1', delegationInput())).outcome).toBe(
      'replay'
    );
    await expect(
      store.createDelegation(scope, 'sess_1', delegationInput({ taskPrompt: 'a different task' }))
    ).rejects.toMatchObject({ code: 'delegation_identity_conflict' });
    // Cross-tenant reuse of the same credential is also a conflict, not a replay.
    await expect(
      store.createDelegation({ tenantId: 'tenant-b' }, 'sess_1', delegationInput())
    ).rejects.toMatchObject({ code: 'delegation_identity_conflict' });
  });

  it('enforces the cumulative parent cap and exclusive, releasable resource claims', async () => {
    expect(
      (
        await store.createDelegation(
          scope,
          'sess_1',
          delegationInput({ delegationId: 'del_cap', maxChildren: 1 })
        )
      ).outcome
    ).toBe('created');
    expect(
      (
        await store.createDelegation(
          scope,
          'sess_1',
          delegationInput({ delegationId: 'del_cap2', maxChildren: 1 })
        )
      ).outcome
    ).toBe('max_children');

    expect(
      (
        await store.createDelegation(
          scope,
          'sess_1',
          delegationInput({ delegationId: 'del_res', resourceKeys: ['doc:a.txt'] })
        )
      ).outcome
    ).toBe('created');
    const conflict = await store.createDelegation(
      scope,
      'sess_1',
      delegationInput({ delegationId: 'del_res2', resourceKeys: ['doc:a.txt'] })
    );
    expect(conflict).toEqual({
      outcome: 'resource_conflict',
      resourceKey: 'doc:a.txt',
      heldBy: 'del_res'
    });
    // Settling releases the claim; the same key is reclaimable afterwards.
    const settled = await store.settleDelegation(
      scope,
      'sess_1',
      'del_res',
      {
        status: 'settled',
        result: { summary: 'done' },
        resultDigest: 'sha256:x',
        resultValid: true,
        outputLength: 4
      },
      new Date(T0.getTime() + 1000)
    );
    expect(settled?.state).toBe('settled');
    expect(settled?.result).toEqual({ summary: 'done' });
    expect(settled?.resultValid).toBe(true);
    expect(
      (
        await store.createDelegation(
          scope,
          'sess_1',
          delegationInput({ delegationId: 'del_res3', resourceKeys: ['doc:a.txt'] })
        )
      ).outcome
    ).toBe('created');
    // Terminal rows return the record (PG parity), never a second settlement.
    const again = await store.settleDelegation(
      scope,
      'sess_1',
      'del_res',
      { status: 'canceled', failure: { code: 'canceled', message: 'late' } },
      new Date(T0.getTime() + 2000)
    );
    expect(again?.state).toBe('settled');
  });

  it('attaches child runs once, dispatches state transitions and keeps terminal states sealed', async () => {
    await store.createDelegation(scope, 'sess_1', delegationInput());
    expect(
      await store.attachChildRun(
        scope,
        'sess_1',
        'del_1',
        'run_child_1',
        new Date(T0.getTime() + 10)
      )
    ).toBe('attached');
    expect(
      await store.attachChildRun(
        scope,
        'sess_1',
        'del_1',
        'run_child_1',
        new Date(T0.getTime() + 20)
      )
    ).toBe('already');
    expect(
      await store.attachChildRun(
        scope,
        'sess_1',
        'del_1',
        'run_child_2',
        new Date(T0.getTime() + 30)
      )
    ).toBe('not_found');
    expect((await store.getDelegation(scope, 'sess_1', 'del_1'))?.state).toBe('dispatched');
    expect(await store.delegationOfChildRun(scope, 'sess_1', 'run_child_1')).toMatchObject({
      id: 'del_1'
    });
    expect(await store.countActiveByParent(scope, 'sess_1', 'run_parent_1')).toBe(1);

    const waiting = await store.setDelegationState(
      scope,
      'sess_1',
      'del_1',
      'waiting_question',
      new Date(T0.getTime() + 40)
    );
    expect(waiting?.state).toBe('waiting_question');
    await store.setDelegationState(
      scope,
      'sess_1',
      'del_1',
      'dispatched',
      new Date(T0.getTime() + 50)
    );
    await store.settleDelegation(
      scope,
      'sess_1',
      'del_1',
      { status: 'failed', failure: { code: 'child_failed', message: 'boom' } },
      new Date(T0.getTime() + 60)
    );
    const sealed = await store.setDelegationState(
      scope,
      'sess_1',
      'del_1',
      'pending',
      new Date(T0.getTime() + 70)
    );
    expect(sealed?.state).toBe('failed');
  });

  it('scans only open sessions whose delegations this node executes', async () => {
    await seedSession('sess_2');
    await seedSession('sess_3');
    await store.createDelegation(scope, 'sess_1', delegationInput({ delegationId: 'del_s1' }));
    await store.createDelegation(
      scope,
      'sess_2',
      delegationInput({ delegationId: 'del_s2', executionScope: 'edge:device-9' })
    );
    await store.createDelegation(scope, 'sess_3', delegationInput({ delegationId: 'del_s3' }));
    // A remote-scoped delegation is the target-side inbox's work, not ours.
    let scan = await store.scanSessionsWithActiveDelegations(10);
    expect(scan.map((row) => row.sessionId)).toEqual(['sess_1', 'sess_3']);
    // Keyset paging resumes after the last scanned session.
    scan = await store.scanSessionsWithActiveDelegations(10, 'sess_1');
    expect(scan.map((row) => row.sessionId)).toEqual(['sess_3']);
    // A terminal session's stragglers keep their durable state, unsampled.
    await sessions.setLifecycle(scope, 'sess_3', 'archived', 0, new Date(T0.getTime() + 80));
    scan = await store.scanSessionsWithActiveDelegations(10);
    expect(scan.map((row) => row.sessionId)).toEqual(['sess_1']);
  });

  it('binds one answer per question and re-checks membership inside the lock', async () => {
    const reviewer = { type: 'human' as const, id: 'user-reviewer' };
    await sessions.addMembership({
      sessionId: 'sess_1',
      tenantId: 'tenant-a',
      principalType: 'human',
      principalId: reviewer.id,
      role: 'reviewer',
      historyGrant: true,
      now: T0
    });
    const created = await store.createQuestion(scope, 'sess_1', {
      questionId: 'q_1',
      question: 'Which format?',
      options: ['md', 'pdf'],
      blocking: 'run',
      askedByRun: 'run_parent_1',
      sourceInputSeq: 1,
      waitingDelegationIds: [],
      now: T0
    });
    expect(created.outcome).toBe('created');
    expect(
      (
        await store.createQuestion(scope, 'sess_1', {
          questionId: 'q_1',
          question: 'Which format?',
          options: ['md', 'pdf'],
          blocking: 'run',
          askedByRun: 'run_parent_1',
          waitingDelegationIds: [],
          now: T0
        })
      ).outcome
    ).toBe('duplicate');
    // sourceKey dedup reaches the same durable row.
    expect(
      (
        await store.createQuestion(scope, 'sess_1', {
          questionId: 'q_other',
          sourceKey: 'ask:run_parent_1:1',
          question: 'Which format?',
          options: null,
          blocking: 'none',
          askedByRun: null,
          waitingDelegationIds: [],
          now: T0
        })
      ).outcome
    ).toBe('created');

    const owner = { type: 'human' as const, id: 'user-owner' };
    expect(
      await store.answerQuestions(
        scope,
        'sess_1',
        [{ questionId: 'q_missing', answer: 'md' }],
        owner,
        T0
      )
    ).toBe('not_found');
    expect(
      await store.answerQuestions(
        scope,
        'sess_1',
        [{ questionId: 'q_1', answer: 'md' }],
        { type: 'human', id: 'user-stranger' },
        T0
      )
    ).toBe('permission_denied');
    // A reviewer may only pick a declared option.
    expect(
      await store.answerQuestions(
        scope,
        'sess_1',
        [{ questionId: 'q_1', answer: 'anything else' }],
        reviewer,
        T0
      )
    ).toBe('permission_denied');
    expect(
      await store.answerQuestions(
        scope,
        'sess_1',
        [{ questionId: 'q_1', answer: 'md' }],
        reviewer,
        T0
      )
    ).toBe('answered');
    const answered = await store.getQuestion(scope, 'sess_1', 'q_1');
    expect(answered).toMatchObject({
      status: 'answered',
      answer: 'md',
      answeredByType: 'human',
      answeredById: 'user-reviewer',
      followUpRequested: true,
      answerEffectsPending: true
    });
    expect(
      await store.answerQuestions(scope, 'sess_1', [{ questionId: 'q_1', answer: 'md' }], owner, T0)
    ).toBe('replay');
    expect(
      await store.answerQuestions(
        scope,
        'sess_1',
        [{ questionId: 'q_1', answer: 'pdf' }],
        owner,
        T0
      )
    ).toBe('answer_conflict');
  });

  it('recovers pending answer effects on the retry window and refuses follow-ups once', async () => {
    const owner = { type: 'human' as const, id: 'user-owner' };
    await store.createQuestion(scope, 'sess_1', {
      questionId: 'q_rec',
      question: 'Proceed?',
      options: null,
      blocking: 'none',
      askedByRun: null,
      waitingDelegationIds: [],
      now: T0
    });
    await store.answerQuestions(
      scope,
      'sess_1',
      [{ questionId: 'q_rec', answer: 'yes' }],
      owner,
      T0
    );
    // Backed-off effects are invisible until the window elapses.
    await store.markQuestionEffects(
      scope,
      'sess_1',
      'q_rec',
      false,
      new Date(T0.getTime() + 30_000)
    );
    expect(await store.scanPendingQuestionEffects(10, new Date(T0.getTime() + 10_000))).toEqual([]);
    expect(
      (await store.scanPendingQuestionEffects(10, new Date(T0.getTime() + 30_000))).map(
        (row) => row.questionId
      )
    ).toEqual(['q_rec']);
    await store.markQuestionEffects(scope, 'sess_1', 'q_rec', true, null);
    expect(await store.scanPendingQuestionEffects(10, new Date(T0.getTime() + 60_000))).toEqual([]);

    // Re-open the pending effect, then refuse the follow-up.
    await database.query(
      `UPDATE session_questions SET answer_effects_pending=1, follow_up_requested=1,
         follow_up_input_id=NULL, answer_recovery_after=NULL
       WHERE tenant_id='tenant-a' AND session_id='sess_1' AND question_id='q_rec'`
    );
    const event = {
      eventId: 'question:q_rec:follow-up-refused',
      type: 'question.follow_up_refused',
      source: { kind: 'question', id: 'q_rec', eventId: 'question:q_rec:follow-up-refused' },
      actor: { type: 'service' as const, id: 'delegation' },
      itemId: 'question:q_rec',
      payload: {
        questionId: 'q_rec',
        reason: 'user_abandoned',
        message: '用户已放弃本次回答的续行。'
      },
      occurredAt: new Date(T0.getTime() + 90_000)
    };
    expect(await store.refuseQuestionFollowUp(scope, 'sess_1', 'q_rec', event)).toBe(true);
    const stored = await database.query(
      `SELECT seq, type FROM session_events
       WHERE session_id='sess_1' AND source_kind='question' AND source_event_id='question:q_rec:follow-up-refused'`
    );
    expect(stored.rows).toHaveLength(1);
    expect(Number(stored.rows[0]!['seq'])).toBe(0);
    expect(
      (await database.query(`SELECT next_event_seq FROM sessions WHERE id='sess_1'`)).rows[0]![
        'next_event_seq'
      ]
    ).toBe(1);
    // Refusing again is a no-op; a delivered answer input also blocks refusal.
    expect(await store.refuseQuestionFollowUp(scope, 'sess_1', 'q_rec', event)).toBe(false);
    await database.query(
      `UPDATE session_questions SET answer_effects_pending=1, follow_up_requested=1,
         follow_up_input_id=NULL
       WHERE tenant_id='tenant-a' AND session_id='sess_1' AND question_id='q_rec'`
    );
    await database.query(
      `INSERT INTO session_inputs
         (id, session_id, tenant_id, input_seq, actor_type, actor_id, kind, content, status, created_at, updated_at)
       VALUES ('in_ans', 'sess_1', 'tenant-a', 1, 'service', 'delegation', 'advance',
               '{"questionId":"q_rec"}', 'accepted', ?, ?)`,
      [T0.toISOString(), T0.toISOString()]
    );
    expect(await store.refuseQuestionFollowUp(scope, 'sess_1', 'q_rec', event)).toBe(false);
  });

  it('releases a shared question only when the last waiting delegation abandons it', async () => {
    await store.createDelegation(
      scope,
      'sess_1',
      delegationInput({ delegationId: 'del_w1', resourceKeys: [] })
    );
    await store.createDelegation(
      scope,
      'sess_1',
      delegationInput({ delegationId: 'del_w2', resourceKeys: [] })
    );
    await store.createQuestion(scope, 'sess_1', {
      questionId: 'q_shared',
      question: 'Which source?',
      options: null,
      blocking: 'dependencies',
      askedByRun: 'run_parent_1',
      waitingDelegationIds: ['del_w1', 'del_w2'],
      now: T0
    });
    await store.settleDelegation(
      scope,
      'sess_1',
      'del_w1',
      {
        status: 'canceled',
        failure: { code: 'user_abandoned', message: '用户放弃了等待中的委托。' }
      },
      new Date(T0.getTime() + 100)
    );
    expect((await store.getQuestion(scope, 'sess_1', 'q_shared'))?.blocking).toBe('dependencies');
    await store.settleDelegation(
      scope,
      'sess_1',
      'del_w2',
      {
        status: 'canceled',
        failure: { code: 'user_abandoned', message: '用户放弃了等待中的委托。' }
      },
      new Date(T0.getTime() + 200)
    );
    expect((await store.getQuestion(scope, 'sess_1', 'q_shared'))?.blocking).toBe('none');
  });
});

/** Sole DDL authority for the delegation tables is the sessions domain (v2) —
 * interfaces.md §10 ruling: the agent-runtime domain must NOT create
 * same-named tables or indexes and declares sessions v1+v2 as a prerequisite
 * (missing table = fail closed, never a silent pass). */
describe('delegation DDL authority (sessions domain sole owner)', () => {
  let directory: string;
  let database: SqliteDatabase;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-delegation-ddl-'));
  });

  afterEach(async () => {
    try {
      await database.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('creates nothing itself and fails closed until the sessions domain migrates', async () => {
    database = await SqliteDatabase.open(join(directory, 'owner.db'));
    // A04's run-store domain migrates first — it must leave the delegation
    // tables entirely to the sessions domain.
    await SqliteRunStore.open(database);
    const owned = await database.query(
      `SELECT name FROM sqlite_master WHERE type='table' AND name IN
         ('session_delegations', 'session_delegation_resources', 'session_questions')`
    );
    expect(owned.rows).toHaveLength(0);
    // Before the sessions domain migrates, the delegation store refuses to
    // start rather than pretending durability exists.
    const early = new SqliteSessionDelegationStore(database);
    await expect(early.initialize()).rejects.toMatchObject({
      code: 'delegation_store_unavailable'
    });
    await openSqliteSessionStore(database);
    const columns = await database.query(
      `SELECT name FROM pragma_table_info('session_delegations')`
    );
    expect(columns.rows.map((row) => String(row['name']))).toContain('execution_scope');
    const store = new SqliteSessionDelegationStore(database);
    await expect(store.initialize()).resolves.toBeUndefined();
  });

  it('fails closed when no durable delegation tables exist at all', async () => {
    database = await SqliteDatabase.open(join(directory, 'empty.db'));
    const store = new SqliteSessionDelegationStore(database);
    await expect(store.initialize()).rejects.toMatchObject({
      code: 'delegation_store_unavailable'
    });
  });
});
