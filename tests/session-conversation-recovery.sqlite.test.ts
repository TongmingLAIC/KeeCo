import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { SqliteRunStore } from '@keeco/agent-runtime';
import { isEntityId, newEntityId } from '@keeco/ids';
import {
  openSqliteSessionStore,
  recoveryCommandKey,
  recoveryDedupeKey,
  sessionRecoveryRoute,
  sessionRecoveryView,
  type AcceptSubmissionInput,
  type RecoverConversationCommand,
  type SessionAdmissionRunPort,
  type SqlSessionStore
} from '@keeco/session';
import { insertLedgerRun } from './helpers/session-ledger-run.js';
import { localSessionAdmission } from './helpers/local-stores.js';
import type { LocalSessionAdmission } from '@keeco/session';

const T0 = new Date('2026-10-18T00:00:00.000Z');
const scope = { tenantId: 'tenant-a' };
const idle: SessionAdmissionRunPort = {
  ownsExecution: async () => true,
  liveRootExists: async () => false,
  targetRun: async () => null,
  liveRunIds: async () => [],
  latestMainlineStatus: async () => null,
  liveRootRun: async () => null,
  mainlineRun: async () => null,
  liveRuns: async () => [],
  inputRun: async () => null,
  sessionHasLiveRuns: async () => false
};

let directory: string;
let database: SqliteDatabase;
let sessions: SqlSessionStore;
let admission: LocalSessionAdmission;
let turns = 0;

beforeEach(async () => {
  turns = 0;
  directory = await mkdtemp(join(tmpdir(), 'keeco-recovery-sqlite-'));
  database = await SqliteDatabase.open(join(directory, 'owner.db'));
  sessions = await openSqliteSessionStore(database);
  await SqliteRunStore.open(database);
  admission = localSessionAdmission(database, idle);
});

afterEach(async () => {
  await database.close();
  await rm(directory, { recursive: true, force: true });
});

/** An accepted message whose run, named only in the input's claim, has `status`. */
async function send(sessionId: string | undefined, status: string) {
  const credential = await admission.createDraft('tenant-a', 'user-1', 60_000, T0);
  const input: AcceptSubmissionInput = {
    tenantId: 'tenant-a',
    workspaceId: 'ws-1',
    actor: { type: 'human', id: 'user-1' },
    submissionToken: credential.submissionToken,
    payloadDigest: `digest-${++turns}`,
    kind: 'advance',
    content: { text: `turn ${turns}` },
    now: T0,
    ...(sessionId ? { sessionId } : {})
  };
  const accepted = await admission.accept(input);
  if (accepted.outcome !== 'accepted') throw new Error(accepted.outcome);
  const runId = newEntityId();
  await insertLedgerRun(database, accepted.sessionId, runId);
  await database.query('UPDATE agent_runs SET status=?, session_id=? WHERE id=?', [
    status,
    accepted.sessionId,
    runId
  ]);
  await database.query(
    `UPDATE session_inputs SET status='applied', target_run_id=NULL, claim=? WHERE id=?`,
    [JSON.stringify({ claimedByRun: runId }), accepted.inputId]
  );
  return { ...accepted, runId };
}

async function command(sessionId: string, inputSeq: number): Promise<RecoverConversationCommand> {
  const session = (await sessions.getSession(scope, sessionId))!;
  return {
    tenantId: 'tenant-a',
    sessionId,
    actorId: 'user-1',
    inputSeq,
    expectedRevision: session.revision,
    expectedControlRevision: session.controlRevision,
    expectedPolicyRevision: session.policyRevision,
    expectedEventHead: await sessions.eventHead(scope, sessionId)
  };
}

it('shares the checkpoint receipt only with the original owner at the same history boundary', async () => {
  const { sessionId } = await send(undefined, 'succeeded');
  const { tenantId, actorId, sessionId: id, ...body } = await command(sessionId, 1);
  const ctx = {
    tenantId,
    actor: { type: 'human' as const, id: actorId },
    recover: (cmd: RecoverConversationCommand) => admission.recoverConversation(cmd),
    service: { createDraft: vi.fn(), submissionStatus: vi.fn(), control: vi.fn() },
    sending: <T>(task: () => Promise<T>) => task()
  };
  const request = { params: { sessionId: id }, body, query: {} };
  await expect(
    sessionRecoveryRoute.handler(ctx, { ...request, body: { ...body, actorId } })
  ).rejects.toMatchObject({ status: 400 });
  await expect(
    sessionRecoveryRoute.handler({ ...ctx, actor: { ...ctx.actor, id: 'foreign' } }, request)
  ).rejects.toMatchObject({ status: 403 });
  const receipt = await sessionRecoveryRoute.handler(ctx, request);
  const session = (await sessions.getSession(scope, sessionId))!;
  expect(sessionRecoveryView(session, actorId, true, 1)).toEqual({ recovery: receipt });
  expect(sessionRecoveryView(session, actorId, false, 1)).toEqual({});
  expect(sessionRecoveryView(session, actorId, true, 2)).toEqual({});
  expect(sessionRecoveryView(session, 'foreign', true, 1)).toEqual({});
  expect(
    sessionRecoveryView({ ...session, nextInputSeq: session.nextInputSeq + 1 }, actorId, true, 1)
  ).toEqual({});
});

it('restores once, keyed by the command, and replays the receipt on retry', async () => {
  const first = await send(undefined, 'succeeded');
  await send(first.sessionId, 'succeeded');
  const before = (await sessions.getSession(scope, first.sessionId))!;
  const cmd = await command(first.sessionId, 2);
  const [receipt, concurrent] = await Promise.all([
    admission.recoverConversation(cmd),
    admission.recoverConversation(cmd)
  ]);
  expect(concurrent).toEqual(receipt);
  expect(isEntityId(receipt.id)).toBe(true);
  expect(receipt).toMatchObject({
    inputSeq: 2,
    throughInputSeq: 2,
    draft: { text: 'turn 2' }
  });
  expect(await admission.recoverConversation(cmd)).toEqual(receipt);
  const after = (await sessions.getSession(scope, first.sessionId))!;
  expect(after).toMatchObject({
    revision: before.revision + 1,
    controlRevision: before.controlRevision + 1,
    policyRevision: before.policyRevision + 1,
    stopEpoch: before.stopEpoch + 1,
    mainRunId: null
  });
  const events = await database.query(
    `SELECT event_id, source_id, source_event_id, payload FROM session_events
      WHERE session_id=? AND type='session.conversation_restored'`,
    [first.sessionId]
  );
  expect(events.rows).toHaveLength(1);
  expect(events.rows[0]).toMatchObject({
    event_id: receipt.id,
    source_id: receipt.id,
    source_event_id: recoveryDedupeKey(cmd)
  });
  await expect(
    database.query(
      `INSERT INTO session_events (session_id,seq,event_id,source_kind,source_id,source_event_id,
         actor_type,actor_id,type,payload,occurred_at)
       VALUES (?,?,?,'session-recovery',?,?,'human','user-1','session.conversation_restored','{}',?)`,
      [
        first.sessionId,
        1000,
        newEntityId(),
        newEntityId(),
        recoveryDedupeKey(cmd),
        T0.toISOString()
      ]
    )
  ).rejects.toThrow();
  expect(JSON.parse(String(events.rows[0]!['payload'])).recovery.latest).toEqual(receipt);
});

it('counts an input as live until the run its claim names has settled', async () => {
  const first = await send(undefined, 'queued');
  await expect(
    admission.recoverConversation(await command(first.sessionId, 1))
  ).rejects.toMatchObject({ code: 'recovery_busy' });
  await database.query("UPDATE agent_runs SET status='succeeded' WHERE id=?", [first.runId]);
  expect((await admission.recoverConversation(await command(first.sessionId, 1))).inputSeq).toBe(1);
});

it('refuses other actors and stale commands', async () => {
  const first = await send(undefined, 'succeeded');
  const cmd = await command(first.sessionId, 1);
  await expect(admission.recoverConversation({ ...cmd, actorId: 'user-2' })).rejects.toMatchObject({
    code: 'permission_denied'
  });
  await expect(
    admission.recoverConversation({ ...cmd, expectedRevision: cmd.expectedRevision + 1 })
  ).rejects.toMatchObject({ code: 'revision_conflict' });
  await expect(
    admission.recoverConversation({ ...cmd, sessionId: newEntityId() })
  ).rejects.toMatchObject({ code: 'session_not_found' });
});

it('replays a receipt stored under an earlier id', async () => {
  const first = await send(undefined, 'succeeded');
  const cmd = await command(first.sessionId, 1);
  const latest = {
    id: newEntityId(),
    actorId: 'user-1',
    commandKey: recoveryCommandKey(cmd),
    inputSeq: 1,
    throughInputSeq: 1,
    draft: { text: 'turn 1', attachmentVersionIds: [], runtimeMode: null }
  };
  await sessions.appendEvents(scope, first.sessionId, [
    {
      eventId: latest.id,
      type: 'session.conversation_restored',
      source: { kind: 'session-recovery', id: latest.id, eventId: latest.id },
      actor: { type: 'human', id: 'user-1' },
      audience: 'owner',
      payload: { recoveryId: latest.id, recovery: { version: 1, ranges: [], latest } },
      occurredAt: T0
    }
  ]);
  expect(await admission.recoverConversation(cmd)).toEqual(latest);
});
