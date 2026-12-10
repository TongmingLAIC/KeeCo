import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import type { RunRecord } from '@keeco/agent-runtime';
import { PgMirroringSessionLedgerQueries } from '../packages/agent-runtime/src/store/session-ledger.js';

const closes: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closes.splice(0).reverse()) await close();
});
async function world(kind: 'human' | 'goal' | 'question' = 'human', taskMode = 'execute') {
  const root = await mkdtemp(join(tmpdir(), 'keeco-session-subject-'));
  closes.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'owner.sqlite'));
  closes.push(() => db.close());
  // Only the original owner's columns read by this boundary; no model adapter.
  await db.transaction([
    {
      script: true,
      sql: `CREATE TABLE session_inputs(id TEXT PRIMARY KEY,tenant_id TEXT,session_id TEXT,input_seq INTEGER,actor_type TEXT,actor_id TEXT,authority_ceiling TEXT,content TEXT,status TEXT,kind TEXT,claim TEXT,claimed_by_run TEXT GENERATED ALWAYS AS (CASE WHEN json_valid(claim) THEN CAST(json_extract(claim,'$.claimedByRun') AS TEXT) END) VIRTUAL);
      CREATE TABLE session_submissions(tenant_id TEXT,actor_id TEXT,submission_token TEXT,status TEXT,session_id TEXT,input_id TEXT,payload_digest TEXT);
      CREATE TABLE session_goals(id TEXT PRIMARY KEY,tenant_id TEXT,session_id TEXT,authorization TEXT,status TEXT,stop_epoch INTEGER,revision INTEGER,next_wake INTEGER);
      CREATE TABLE session_questions(question_id TEXT,tenant_id TEXT,session_id TEXT,asked_by_run TEXT,source_input_seq INTEGER,status TEXT,follow_up_requested INTEGER,follow_up_input_id TEXT,response_mode TEXT,answer TEXT,answered_by_type TEXT,answered_by_id TEXT);
      CREATE TABLE agent_runs(id TEXT,tenant_id TEXT,session_id TEXT,input TEXT,binding TEXT,status TEXT,parent_run_id TEXT,session_stop_epoch INTEGER);
      CREATE TABLE effects(value TEXT);`
    }
  ]);
  const userId = newEntityId(),
    ownerId = newEntityId(),
    tenantId = newEntityId(),
    sessionId = newEntityId(),
    inputId = newEntityId(),
    goalId = newEntityId(),
    runId = newEntityId(),
    sourceRunId = newEntityId(),
    questionId = newEntityId(),
    reviewerId = newEntityId();
  const principal = {
    tenantId,
    workspaceId: 'personal',
    subject: { kind: 'user', id: userId },
    source: kind === 'human' ? 'trusted-local' : 'automation',
    localOwnerAuthentication: { ownerId, deviceId: newEntityId() }
  };
  const options = { taskMode, approvalMode: 'on_demand' };
  const binding = { principal, closureDigest: 'accepted-binding' };
  const ceiling = {
    tenantId,
    workspaceId: 'personal',
    ...(kind !== 'question'
      ? { localOwnerAuthentication: principal.localOwnerAuthentication }
      : {}),
    executionBinding: binding,
    executionOptions: options,
    ...(kind === 'question'
      ? {
          continuationRunId: sourceRunId,
          questionResponseMode: 'continue',
          onBehalfOf: { userId, source: 'automation' }
        }
      : {}),
    ...(kind === 'goal'
      ? {
          onBehalfOf: { userId, source: 'automation' },
          historyFromInputSeq: 1,
          goalContinuation: { goalId, revision: 0, wake: 1, policyRevision: 0, controlRevision: 0 }
        }
      : {})
  };
  const actorId =
    kind === 'goal' ? 'goal-continuation' : kind === 'question' ? 'delegation' : userId;
  const token =
    kind === 'goal'
      ? `goal:${goalId}:wake:1`
      : kind === 'question'
        ? `answer:${sessionId}:${questionId}`
        : 'original-submission';
  const run = {
    id: runId,
    tenantId,
    workspaceId: 'personal',
    sessionId,
    sessionStopEpoch: 0,
    idempotencyKey: `session-input:${inputId}`,
    binding,
    input: {
      principal,
      sessionContext: {
        sessionId,
        sourceInputSeq: 1,
        answeringInputSeq: 2,
        executionOptions: options,
        ...(kind === 'question'
          ? { continuationRunId: sourceRunId, questionResponseMode: 'continue' }
          : {})
      }
    }
  } as RunRecord;
  await db.transaction([
    {
      sql: 'INSERT INTO session_inputs VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      params: [
        inputId,
        tenantId,
        sessionId,
        2,
        kind === 'human' ? 'human' : 'service',
        actorId,
        JSON.stringify(ceiling),
        JSON.stringify(
          kind === 'goal'
            ? { goalId, wake: 1, text: 'work' }
            : kind === 'question'
              ? {
                  questionId,
                  answer: 'yes',
                  answeredBy: { type: 'human', id: reviewerId },
                  text: 'continue'
                }
              : { text: 'work' }
        ),
        'runtime_received',
        'advance',
        JSON.stringify({ claimedByRun: runId, requestRef: `session-input:${inputId}` })
      ]
    },
    {
      sql: 'INSERT INTO session_submissions VALUES(?,?,?,?,?,?,?)',
      params: [tenantId, actorId, token, 'accepted', sessionId, inputId, 'original-digest']
    },
    {
      sql: 'INSERT INTO session_goals VALUES(?,?,?,?,?,?,?,?)',
      params: [
        goalId,
        tenantId,
        sessionId,
        JSON.stringify({
          principalId: userId,
          localOwnerAuthentication: principal.localOwnerAuthentication,
          creationDigest: 'original-goal',
          sourceInputSeq: 1,
          historyFromInputSeq: 1,
          execution: { executionOptions: options }
        }),
        'active',
        0,
        0,
        Date.now()
      ]
    }
  ]);
  if (kind === 'question') {
    const original = { ...principal, source: 'trusted-local' };
    await db.transaction([
      {
        sql: 'INSERT INTO agent_runs VALUES(?,?,?,?,?,?,?,?)',
        params: [
          sourceRunId,
          tenantId,
          sessionId,
          JSON.stringify({ principal: original }),
          JSON.stringify({ principal: original }),
          'succeeded',
          null,
          0
        ]
      },
      {
        sql: 'INSERT INTO session_questions VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
        params: [
          questionId,
          tenantId,
          sessionId,
          sourceRunId,
          1,
          'answered',
          1,
          inputId,
          'continue',
          JSON.stringify('yes'),
          'human',
          reviewerId
        ]
      }
    ]);
  }
  return { db, run, goalId, inputId, query: new PgMirroringSessionLedgerQueries(db) };
}
it('proves an answered-question continuation under its original owner, not the reviewer', async () => {
  const w = await world('question');
  const guards = await w.query.nativeSubjectGuards(w.run);
  expect(guards?.length).toBeGreaterThan(1);
  await w.db.withCommitGuard(guards!, () => w.db.query("INSERT INTO effects VALUES('continued')"));
  expect((await w.db.query('SELECT * FROM effects')).rows).toEqual([{ value: 'continued' }]);
});
it('allows the question owner to attach the accepted follow-up while a write commits', async () => {
  const w = await world('question');
  await w.db.query('UPDATE session_questions SET follow_up_input_id=NULL');
  const guards = await w.query.nativeSubjectGuards(w.run);
  expect(guards?.length).toBeGreaterThan(1);
  await w.db.withCommitGuard(guards!, () =>
    w.db.transaction([
      { sql: "INSERT INTO effects VALUES('continued')" },
      { sql: 'UPDATE session_questions SET follow_up_input_id=?', params: [w.inputId] }
    ])
  );
});
it.each([
  "UPDATE session_questions SET status='asked'",
  'UPDATE session_questions SET follow_up_requested=0',
  "UPDATE session_questions SET follow_up_input_id='another-input'",
  "UPDATE session_questions SET asked_by_run='another-run'",
  "UPDATE session_questions SET answered_by_id='another-reviewer'",
  'UPDATE session_questions SET answer=\'"no"\'',
  "UPDATE session_questions SET response_mode='respond'",
  "UPDATE session_submissions SET submission_token='unrelated'",
  "UPDATE agent_runs SET status='canceled'",
  'UPDATE agent_runs SET session_stop_epoch=1',
  "UPDATE agent_runs SET input=json_set(input,'$.principal.subject.id','another-user')",
  "UPDATE session_inputs SET authority_ceiling=json_set(authority_ceiling,'$.onBehalfOf.userId','another-user')",
  "UPDATE session_inputs SET authority_ceiling=json_set(authority_ceiling,'$.localOwnerAuthentication',json('{}'))"
])('refuses a changed answered-question proof: %s', async (sql) => {
  const w = await world('question');
  await w.db.query(sql);
  expect(await w.query.nativeSubjectGuards(w.run)).toBeNull();
});
it('rolls back a question continuation write when its original task is canceled before commit', async () => {
  const w = await world('question');
  const guards = await w.query.nativeSubjectGuards(w.run);
  expect(guards?.length).toBeGreaterThan(1);
  await expect(
    w.db.withCommitGuard(guards!, () =>
      w.db.transaction([
        { sql: "INSERT INTO effects VALUES('must rollback')" },
        { sql: "UPDATE agent_runs SET status='canceled'" }
      ])
    )
  ).rejects.toThrow();
  expect((await w.db.query('SELECT * FROM effects')).rows).toEqual([]);
});
it.each(['ask', 'plan', 'execute'])(
  'proves an accepted human %s input without altering its mode',
  async (mode) => {
    const w = await world('human', mode);
    const guards = await w.query.nativeSubjectGuards(w.run);
    expect(guards?.length).toBeGreaterThan(0);
    await w.db.withCommitGuard(guards!, () => w.db.query("INSERT INTO effects VALUES('ok')"));
  }
);
it('retains the original peer grant and revision on an accepted project operation', async () => {
  const w = await world();
  const grant = {
    pairingId: newEntityId(),
    grantId: newEntityId(),
    revision: 2,
    deviceId: newEntityId(),
    sessionId: w.run.sessionId!
  };
  const principal = {
    ...w.run.input.principal!,
    source: 'peer-device' as const,
    peerAccess: grant
  };
  const run: RunRecord = {
    ...w.run,
    input: { ...w.run.input, principal },
    binding: { ...w.run.binding!, principal }
  };
  await w.db.query(
    "UPDATE session_inputs SET authority_ceiling=json_set(authority_ceiling,'$.executionBinding.principal',json(?),'$.peerAccess',json(?))",
    [JSON.stringify(principal), JSON.stringify(grant)]
  );
  const guards = await w.query.nativeSubjectGuards(run);
  expect(guards?.length).toBeGreaterThan(0);
  await w.db.withCommitGuard(guards!, () => w.db.query("INSERT INTO effects VALUES('allowed')"));

  await w.db.query(
    "UPDATE session_inputs SET authority_ceiling=json_set(authority_ceiling,'$.peerAccess.revision',3)"
  );
  expect(await w.query.nativeSubjectGuards(run)).toBeNull();
  await expect(
    w.db.withCommitGuard(guards!, () => w.db.query("INSERT INTO effects VALUES('stale')"))
  ).rejects.toThrow();
  expect((await w.db.query('SELECT * FROM effects')).rows).toEqual([{ value: 'allowed' }]);
});
it('keeps the last admitted goal run valid after wake revision and budget changes without a woken event', async () => {
  const w = await world('goal');
  await w.db.query("UPDATE session_goals SET revision=7,next_wake=NULL,status='budget_exhausted'");
  const guards = await w.query.nativeSubjectGuards(w.run);
  expect(guards?.length).toBeGreaterThan(0);
  await w.db.withCommitGuard(guards!, () => w.db.query("INSERT INTO effects VALUES('last-wake')"));
});
it('does not roll back an admitted write when the last wake exhausts only future continuations', async () => {
  const w = await world('goal');
  const guards = await w.query.nativeSubjectGuards(w.run);
  expect(guards?.length).toBeGreaterThan(0);
  await w.db.withCommitGuard(guards!, () =>
    w.db.transaction([
      { sql: "INSERT INTO effects VALUES('admitted')" },
      {
        sql: "UPDATE session_goals SET status='budget_exhausted',revision=revision+1,next_wake=NULL"
      }
    ])
  );
  expect((await w.db.query('SELECT * FROM effects')).rows).toEqual([{ value: 'admitted' }]);
});
it.each(['receipt', 'input', 'actor', 'owner', 'mode', 'binding', 'claim', 'source'] as const)(
  'refuses a changed human %s proof',
  async (change) => {
    const w = await world();
    if (change === 'receipt') await w.db.query("UPDATE session_submissions SET status='rejected'");
    if (change === 'input') await w.db.query("UPDATE session_inputs SET status='withdrawn'");
    if (change === 'actor') await w.db.query("UPDATE session_inputs SET actor_id='other'");
    if (change === 'owner')
      w.run.input.principal = {
        ...w.run.input.principal!,
        localOwnerAuthentication: {
          ...w.run.input.principal!.localOwnerAuthentication!,
          ownerId: newEntityId()
        }
      };
    if (change === 'mode') w.run.input.sessionContext!.executionOptions!.taskMode = 'ask';
    if (change === 'binding') w.run.binding = { ...w.run.binding!, closureDigest: 'different' };
    if (change === 'claim') await w.db.query("UPDATE session_inputs SET claim='{}'");
    if (change === 'source')
      w.run.input.principal = { ...w.run.input.principal!, source: 'automation' };
    expect(await w.query.nativeSubjectGuards(w.run)).toBeNull();
  }
);
it.each([
  'service',
  'token',
  'goal',
  'authorizer',
  'device',
  'paused',
  'stopped',
  'epoch'
] as const)('refuses changed goal %s authority', async (change) => {
  const w = await world('goal');
  if (change === 'service') await w.db.query("UPDATE session_inputs SET actor_id='other-service'");
  if (change === 'token')
    await w.db.query("UPDATE session_submissions SET submission_token='other'");
  if (change === 'goal') await w.db.query('DELETE FROM session_goals');
  if (change === 'authorizer')
    await w.db.query(
      "UPDATE session_goals SET authorization=json_set(authorization,'$.principalId','other')"
    );
  if (change === 'device')
    await w.db.query(
      "UPDATE session_goals SET authorization=json_set(authorization,'$.localOwnerAuthentication.deviceId','other')"
    );
  if (change === 'paused' || change === 'stopped')
    await w.db.query('UPDATE session_goals SET status=?', [change]);
  if (change === 'epoch') await w.db.query('UPDATE session_goals SET stop_epoch=1');
  expect(await w.query.nativeSubjectGuards(w.run)).toBeNull();
});
it.each(['input', 'receipt', 'goal'] as const)(
  'rolls back resource effects when %s proof changes before commit',
  async (change) => {
    const w = await world('goal');
    const guards = await w.query.nativeSubjectGuards(w.run);
    expect(guards?.length).toBeGreaterThan(0);
    await expect(
      w.db.withCommitGuard(guards!, () =>
        w.db.transaction([
          { sql: "INSERT INTO effects VALUES('must rollback')" },
          {
            sql:
              change === 'input'
                ? "UPDATE session_inputs SET authority_ceiling='{}'"
                : change === 'receipt'
                  ? "UPDATE session_submissions SET payload_digest='changed'"
                  : "UPDATE session_goals SET status='stopped'"
          }
        ])
      )
    ).rejects.toThrow();
    expect((await w.db.query('SELECT * FROM effects')).rows).toEqual([]);
  }
);
