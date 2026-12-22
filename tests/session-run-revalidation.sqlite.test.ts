// Storage/authorization regression only. Model latency is verified in the local preview.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { buildExecutionBinding } from '@keeco/agent-runtime';
import { openSqliteSessionStore } from '@keeco/session';
import { SqliteRunStore } from '../packages/agent-runtime/src/store/sqlite.js';
import { PgMirroringSessionLedgerQueries } from '../packages/agent-runtime/src/store/session-ledger.js';

let root: string;
let db: SqliteDatabase;
let runs: SqliteRunStore;
let queries: PgMirroringSessionLedgerQueries;
let runId: string;
let sessionId: string;
const principal = {
  tenantId: newEntityId(),
  workspaceId: 'personal',
  subject: { kind: 'user' as const, id: newEntityId() },
  source: 'trusted-local' as const,
  delegatedBy: null
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'keeco-run-revalidation-'));
  db = await SqliteDatabase.open(join(root, 'test.sqlite'));
  queries = new PgMirroringSessionLedgerQueries(db);
  runs = await SqliteRunStore.open(db, { sessions: queries });
  const sessions = await openSqliteSessionStore(db);
  sessionId = newEntityId();
  runId = newEntityId();
  await sessions.createSession({
    sessionId,
    tenantId: principal.tenantId,
    workspaceId: principal.workspaceId,
    ownerType: 'human',
    ownerId: principal.subject.id,
    title: 'Authorization regression',
    now: new Date()
  });
  const budget = { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: 60000 };
  const binding = buildExecutionBinding({
    principal,
    agent: null,
    model: null,
    tools: [],
    skills: [],
    budget,
    compilerVersion: 'test/v1',
    targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null }
  });
  const input = {
    principal,
    prompt: 'large prompt'.repeat(10000),
    sessionContext: {
      sessionId,
      sourceInputSeq: 0,
      answeringInputSeq: 0,
      policyRevision: 0,
      digest: 'sealed-history',
      sections: [{ role: 'input', inputId: null, text: 'large history'.repeat(10000) }]
    }
  };
  await db.query(
    `INSERT INTO agent_runs(id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,
      status,input,binding,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at,
      execution_kind,session_id,session_stop_epoch,run_role)
     VALUES(?,?,?,'local',?,?,'running',?,?,?,'{}',1,'null','null',?,?,'harness',?,0,'root')`,
    [
      runId,
      principal.tenantId,
      principal.workspaceId,
      runId,
      runId,
      JSON.stringify(input),
      JSON.stringify(binding),
      JSON.stringify(budget),
      new Date().toISOString(),
      new Date().toISOString(),
      sessionId
    ]
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  await db?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

it('passes only current authorization facts to revalidation and retains full history for readers', async () => {
  const validate = vi.spyOn(queries, 'revalidateRecord');
  const reads: string[] = [];
  const stop = db.observeOperations((event) => {
    if (event.operation === 'run') reads.push(event.label);
  });
  expect(await runs.revalidateSessionRun(runId, sessionId)).toEqual({ ok: true });
  stop();
  expect(reads).toEqual(['session.revalidateRun', 'session.membershipAndInputs']);
  const facts = validate.mock.calls[0]![1];
  expect(facts.input.principal).toEqual(principal);
  expect(facts.input.sessionContext).toMatchObject({ sessionId, sourceInputSeq: 0 });
  expect(facts.input.sessionContext).not.toHaveProperty('sections');
  expect(facts.input).not.toHaveProperty('prompt');
  expect(facts).not.toHaveProperty('driverState');
  expect(JSON.stringify(facts).length).toBeLessThan(10000);
  expect(
    (await runs.getHistorySource(runId))!.input.sessionContext!.sections[0]!.text.length
  ).toBeGreaterThan(100000);
});

it('checks meeting evidence on the answering input and peer access on the source in its tenant', async () => {
  await db.query(
    `UPDATE agent_runs SET input=json_set(input,'$.sessionContext.sourceInputSeq',1,
       '$.sessionContext.answeringInputSeq',2) WHERE id=?`,
    [runId]
  );
  const insert = (seq: number, ceiling: unknown) =>
    db.query(
      `INSERT INTO session_inputs(id,session_id,tenant_id,input_seq,actor_type,actor_id,
        authority_ceiling,kind,content,created_at,updated_at)
        VALUES (?,?,?,?,'human',?,?,'advance','{}',?,?)`,
      [
        newEntityId(),
        sessionId,
        principal.tenantId,
        seq,
        principal.subject.id,
        JSON.stringify(ceiling),
        new Date().toISOString(),
        new Date().toISOString()
      ]
    );
  const check = () => runs.revalidateSessionRun(runId, sessionId);
  await insert(1, { meetingResearch: null });
  await insert(2, { peerAccess: null });
  expect(await check()).toEqual({ ok: true });
  const change = (seq: number, ceiling: unknown) =>
    db.query('UPDATE session_inputs SET authority_ceiling=? WHERE session_id=? AND input_seq=?', [
      JSON.stringify(ceiling),
      sessionId,
      seq
    ]);
  await change(1, { peerAccess: null });
  expect(await check()).toMatchObject({ ok: false, reason: 'peer_session_authorization_revoked' });
  await change(1, { peerAccess: { sessionId } });
  expect(await check()).toMatchObject({
    ok: false,
    reason: 'peer_session_authorization_unavailable'
  });
  const judge = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
  const unbind = runs.bindPeerSessionAuthorization(judge);
  expect(await check()).toEqual({ ok: true });
  expect(judge).toHaveBeenCalledWith({ sessionId });
  expect(await check()).toMatchObject({ ok: false, reason: 'peer_session_authorization_revoked' });
  unbind();
  await change(2, { meetingResearch: null });
  expect(await check()).toMatchObject({ ok: false, reason: 'meeting_research_source_changed' });
  await change(2, {});
  const answer = (seq: number) =>
    db.query(
      `UPDATE agent_runs SET input=json_set(input,'$.sessionContext.answeringInputSeq',?) WHERE id=?`,
      [seq, runId]
    );
  await answer(1);
  expect(await check()).toMatchObject({
    ok: false,
    reason: 'peer_session_authorization_unavailable'
  });
  await change(1, { peerAccess: null });
  expect(await check()).toMatchObject({ ok: false, reason: 'peer_session_authorization_revoked' });
  await db.query('UPDATE session_inputs SET tenant_id=? WHERE session_id=? AND input_seq=1', [
    newEntityId(),
    sessionId
  ]);
  expect(await check()).toEqual({ ok: true });
  await change(1, { meetingResearch: null, peerAccess: null });
  expect(await check()).toMatchObject({ ok: false, reason: 'meeting_research_source_changed' });
  await answer(2);
  expect(await check()).toEqual({ ok: true });
  await db.query(
    `UPDATE session_inputs SET actor_type='service', actor_id='meeting-research'
    WHERE session_id=? AND input_seq=2`,
    [sessionId]
  );
  expect(await check()).toMatchObject({ ok: false, reason: 'meeting_research_source_changed' });
  await db.query('DELETE FROM session_memberships WHERE session_id=?', [sessionId]);
  expect(await check()).toMatchObject({ ok: false, reason: 'session_authorization_revoked' });
});

it.each([
  [
    'stop epoch',
    'UPDATE sessions SET stop_epoch=stop_epoch+1 WHERE id=?',
    'session_authorization_revoked'
  ],
  ['pause', 'UPDATE sessions SET dispatch_paused=1 WHERE id=?', 'session_authorization_revoked'],
  [
    'membership',
    'DELETE FROM session_memberships WHERE session_id=?',
    'session_authorization_revoked'
  ],
  [
    'history floor',
    'UPDATE session_memberships SET history_grant=0,history_from_input_seq=2 WHERE session_id=?',
    'session_authorization_revoked'
  ],
  [
    'principal',
    "UPDATE agent_runs SET input=json_set(input,'$.principal.workspaceId','other') WHERE session_id=?",
    'session_authorization_missing'
  ],
  [
    'context',
    "UPDATE agent_runs SET input=json_remove(input,'$.sessionContext') WHERE session_id=?",
    'session_authorization_missing'
  ],
  [
    'delegation',
    "UPDATE agent_runs SET run_role='child' WHERE session_id=?",
    'delegation_authorization_revoked'
  ]
])('does not cache authorization across a change to %s', async (_label, sql, reason) => {
  expect(await runs.revalidateSessionRun(runId)).toEqual({ ok: true });
  await db.query(sql, [sessionId]);
  expect(await runs.revalidateSessionRun(runId)).toMatchObject({ ok: false, reason });
});

it('rejects a missing run, another session and a missing ledger', async () => {
  expect(await runs.revalidateSessionRun(newEntityId())).toMatchObject({
    ok: false,
    reason: 'run_missing'
  });
  expect(await runs.revalidateSessionRun(runId, newEntityId())).toMatchObject({
    ok: false,
    reason: 'session_binding_mismatch'
  });
  const withoutLedger = await SqliteRunStore.open(db);
  expect(await withoutLedger.revalidateSessionRun(runId)).toMatchObject({
    ok: false,
    reason: 'session_ledger_unavailable'
  });
});

it('batches fresh authorization reads without returning the transcript or trusting prior keys', async () => {
  expect(await runs.revalidateSessionRun(runId, sessionId)).toEqual({ ok: true });
  const reads: { operation: string; statements: number; readBytes: number }[] = [];
  const stop = db.observeOperations((event) => reads.push(event));
  expect(await runs.revalidateSessionRun(runId, sessionId)).toEqual({ ok: true });
  stop();
  expect(reads).toMatchObject([{ operation: 'transaction', statements: 2 }]);
  expect(reads[0]!.readBytes).toBeLessThan(10000);

  await db.query(
    "UPDATE agent_runs SET input=json_set(input,'$.principal.subject.id',?) WHERE id=?",
    [newEntityId(), runId]
  );
  expect(await runs.revalidateSessionRun(runId, sessionId)).toMatchObject({
    ok: false,
    reason: 'session_authorization_revoked'
  });
});

it('checks a newly attached peer ceiling after preparing the ordinary reads', async () => {
  expect(await runs.revalidateSessionRun(runId)).toEqual({ ok: true });
  await db.query(
    `INSERT INTO session_inputs(id,session_id,tenant_id,input_seq,actor_type,actor_id,authority_ceiling,kind,content,created_at,updated_at)
      VALUES(?,?,?,0,'human',?,?,'advance','{}',?,?)`,
    [
      newEntityId(),
      sessionId,
      principal.tenantId,
      principal.subject.id,
      JSON.stringify({ peerAccess: null }),
      new Date().toISOString(),
      new Date().toISOString()
    ]
  );
  expect(await runs.revalidateSessionRun(runId)).toMatchObject({
    ok: false,
    reason: 'peer_session_authorization_revoked'
  });
});
