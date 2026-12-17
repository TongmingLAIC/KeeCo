import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SqliteRunStore } from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import { LocalRunLedger } from '@keeco/plugin-platform';
import { openSqliteSessionStore } from '@keeco/session';
import { sqliteEngine } from '@keeco/storage/driver';
import { SqliteDatabase } from '@keeco/storage/local';

async function open(t) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-storage-meter-'));
  let db;
  t.after(async () => {
    try {
      await db?.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  // The test runner can inherit process-only flags the worker does not accept.
  t.mock.property(process, 'execArgv', []);
  db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  return db;
}

async function meterFixture(t) {
  const db = await open(t);
  await db.query('CREATE TABLE agent_runs (id TEXT PRIMARY KEY, payload BLOB)');
  return db;
}

test('measures caller payloads once without exposing SQL, values or unrelated reads', async (t) => {
  const db = await meterFixture(t);
  const engine = sqliteEngine(db);
  const events = [];
  const unsubscribe = db.observeOperations((metric) => events.push(metric));
  const row = ['私密', Uint8Array.of(1, 2)];
  await engine.transaction([
    { sql: 'INSERT INTO agent_runs VALUES (?, ?)', params: row },
    { sql: 'SELECT * FROM agent_runs' }
  ]);
  await Promise.all([
    db.withOperationLabel('items', () =>
      engine.query('SELECT * FROM agent_runs WHERE id = ?', [row[0]])
    ),
    engine.query('SELECT ? AS secret', [row[0]], 'ledger.readRun')
  ]);
  unsubscribe();
  await db.query('SELECT 1');
  assert.deepEqual(
    events.map(({ source, operation, label, statements, readBytes, writeBytes }) => [
      source,
      operation,
      label,
      statements,
      readBytes,
      writeBytes
    ]),
    [
      ['host', 'transaction', 'mixed', 2, 8, 8],
      ['items', 'query', 'run.get', 1, 8, 0],
      ['host', 'query', 'ledger.readRun', 1, 6, 0]
    ]
  );
  assert.ok(events.every((event) => !event.failed && event.elapsedMs >= 0));
  assert.doesNotMatch(JSON.stringify(events), /私密|secret|SELECT|INSERT/);
});

test('observes transaction phases without changing rollback, errors or commit', async (t) => {
  const db = await meterFixture(t);
  const engine = sqliteEngine(db);
  const events = [];
  db.observeOperations(() => {
    throw new Error('broken collector');
  });
  db.observeOperations((metric) => events.push(metric));
  const rejection = new Error('rollback');
  await assert.rejects(
    engine.transact(async (tx) => {
      await tx.query('INSERT INTO agent_runs VALUES (?, NULL)', ['x'], 'ledger.beginModel');
      throw rejection;
    }),
    (error) => error === rejection
  );
  await engine.transact(async (tx) => {
    assert.deepEqual((await tx.query('SELECT * FROM agent_runs')).rows, []);
  });
  await assert.rejects(engine.query('SELECT * FROM missing'));
  assert.deepEqual(
    events.map((event) => event.operation),
    ['begin', 'run', 'rollback', 'begin', 'run', 'commit', 'query']
  );
  assert.equal(events[1].label, 'ledger.beginModel');
  assert.equal(events[1].writeBytes, 1);
  for (const event of events.slice(0, -1)) {
    assert(event.workerMs >= 0 && event.gateMs >= 0 && event.prepareMs >= 0);
    assert(event.workerMs + event.gateMs + event.prepareMs <= event.elapsedMs);
  }
  assert.equal(events.at(-1).failed, true);
});

test('native evidence batches preserve run scope, exact id precedence, order and duplicates', async (t) => {
  const db = await open(t);
  const runs = await SqliteRunStore.open(db);
  const runId = newEntityId();
  await runs.submitRun({
    runId,
    taskId: newEntityId(),
    tenantId: newEntityId(),
    workspaceId: newEntityId(),
    idempotencyKey: runId,
    idempotencyDigest: runId,
    authority: 'local',
    executionKind: 'harness',
    now: new Date(),
    prompt: 'index',
    tools: [],
    history: null,
    binding: null,
    principal: null,
    budget: { maxCalls: 5, maxAttemptsPerCall: 1, runDeadlineMs: 60000 }
  });
  const add = (id, outcome) =>
    db.query(
      `INSERT INTO agent_call_correlations
       (run_id,call_id,attempt_id,provider_or_tool,kind,dispatch_state,intent_recorded_at,intent,receipt)
       VALUES (?,?,?,'agent.result','tool','completed',?,?,?)`,
      [
        runId,
        id,
        newEntityId(),
        new Date().toISOString(),
        JSON.stringify({ arguments: { part: 'index' } }),
        JSON.stringify({ outcome, result: { value: { id } } })
      ]
    );
  await add('tool:a', 'succeeded');
  await add('tool:b', 'succeeded');
  const ids = ['b', 'tool:a', 'b'];
  const expected = await Promise.all(ids.map((id) => runs.readToolEvidence(runId, id)));
  assert.ok(expected.every(Boolean));
  assert.deepEqual(await runs.readNativeToolEvidenceBatch(runId, ids), expected);
  assert.equal(await runs.readNativeToolEvidenceBatch(newEntityId(), ids), null);
  await add('b', 'failed');
  assert.equal(await runs.readToolEvidence(runId, 'b'), null);
  assert.equal(await runs.readNativeToolEvidenceBatch(runId, ids), null);
});

test('run reads retain the execution seal, inherited deadline and live membership without loading the tool closure or transcript', async (t) => {
  const db = await open(t);
  const sessions = await openSqliteSessionStore(db);
  const runs = await SqliteRunStore.open(db);
  const now = new Date();
  const ledger = new LocalRunLedger(sqliteEngine(db), { now: () => now });
  const scope = { tenantId: newEntityId(), workspaceId: newEntityId() };
  const runId = newEntityId(),
    sessionId = newEntityId(),
    ownerId = newEntityId();
  const session = await sessions.createSession({
    ...scope,
    sessionId,
    ownerId,
    ownerType: 'human',
    title: 'isolated',
    now
  });
  const closureDigest = 'sha256:' + 'a'.repeat(64);
  const large = 'x'.repeat(128 * 1024);
  await runs.submitRun({
    ...scope,
    runId,
    taskId: newEntityId(),
    authority: 'local',
    idempotencyKey: runId,
    idempotencyDigest: runId,
    now,
    executionKind: 'harness',
    prompt: large,
    tools: [large],
    history: null,
    principal: { ...scope, subject: { kind: 'user', id: ownerId } },
    binding: { closureDigest, tools: [large] },
    budget: { maxCalls: 3, maxAttemptsPerCall: 2, runDeadlineMs: 60000 },
    sessionContext: {
      sessionId,
      sourceInputSeq: 1,
      answeringInputSeq: 1,
      sections: [{ role: 'input', text: large }],
      budgetDeadlineAt: now.getTime() + 1000
    }
  });
  await db.query('UPDATE agent_runs SET session_id = ?, session_stop_epoch = ? WHERE id = ?', [
    sessionId,
    session.stopEpoch,
    runId
  ]);
  const mapping = {
    tenantId: scope.tenantId,
    runId,
    conversationId: sessionId,
    runtimeSessionId: newEntityId(),
    publicationId: 'fixture',
    generationId: 'fixture',
    createdAt: now.toISOString()
  };
  const reads = [];
  let membershipReads = 0;
  db.observeOperations((event) => {
    if (event.label === 'ledger.readRun' || event.label === 'ledger.authorize') reads.push(event);
    if (event.label === 'ledger.membershipAndInput') membershipReads++;
  });
  assert.deepEqual(
    await ledger.claimQueuedRun(mapping, {
      expectedExecution: { generation: 1, bindingDigest: 'stale' }
    }),
    { claimed: false, reason: 'binding-changed' }
  );
  const claim = await ledger.claimQueuedRun(mapping, {
    expectedExecution: { generation: 1, bindingDigest: closureDigest }
  });
  assert.deepEqual(claim.executionSeal, { generation: 2, bindingDigest: closureDigest });
  const ownership = { ...mapping, writerFence: claim.fence };
  const dispatch = () =>
    ledger.beginDispatch({
      ownership,
      callId: 'tool:' + newEntityId(),
      attemptId: newEntityId(),
      kind: 'tool',
      providerOrTool: 'files.read'
    });
  assert.equal((await dispatch()).state, 'new');
  assert.equal(await ledger.readModelDispatch(ownership, 'missing'), null);
  now.setTime(now.getTime() + 1000);
  assert.deepEqual(await dispatch(), { state: 'refused', reason: 'budget_exhausted' });
  await db.query("UPDATE session_memberships SET status = 'revoked' WHERE session_id = ?", [
    sessionId
  ]);
  assert.deepEqual(await dispatch(), { state: 'refused', reason: 'session_authorization_revoked' });
  assert.equal((await runs.getRun(runId)).usage.callsCreated, 1);
  assert.equal(reads.filter((r) => r.label === 'ledger.readRun').length, 6);
  assert.equal(reads.filter((r) => r.label === 'ledger.authorize').length, 4);
  assert.equal(membershipReads, 4);
  assert.ok(reads.every((r) => r.readBytes > 0 && r.readBytes < large.length));
});
