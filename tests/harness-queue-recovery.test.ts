import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import {
  SqliteRunStore,
  buildExecutionBinding,
  isBindingIntact,
  type ExecutionPrincipal
} from '@keeco/agent-runtime';
import { peerAccessGuard, SqliteSessionPeerAccess } from '@keeco/session';
import { SqlRunToolApprovalPort } from '../packages/plugin-platform/src/run-tool-approvals.js';
import { SqliteRunLedgerPort } from '../packages/plugin-platform/src/run-ledger-sqlite.js';

// Storage-only verification: no model implementation or model response substitutes.
it('seals peer provenance only with complete device evidence and preserves credential proof', () => {
  const principal: ExecutionPrincipal = {
    tenantId: newEntityId(),
    workspaceId: newEntityId(),
    subject: { kind: 'user', id: newEntityId() },
    source: 'peer-device',
    delegatedBy: null,
    peerAccess: {
      pairingId: newEntityId(),
      grantId: newEntityId(),
      deviceId: newEntityId(),
      sessionId: newEntityId(),
      revision: 1
    }
  };
  const bind = (owner: ExecutionPrincipal) =>
    buildExecutionBinding({
      principal: owner,
      agent: null,
      model: null,
      tools: [],
      skills: [],
      budget: { maxCalls: 4, maxAttemptsPerCall: 2, runDeadlineMs: 60000 },
      targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
      compilerVersion: 'execution-binding-compiler/v1'
    });
  expect(isBindingIntact(bind(principal))).toBe(true);
  const { peerAccess, ...missing } = principal;
  expect(() => bind(missing)).toThrow('peer device authorization evidence required');
  expect(() => bind({ ...principal, peerAccess: { ...peerAccess!, revision: 0 } })).toThrow();
  const proof = {
    kind: 'device-resource' as const,
    accountId: newEntityId(),
    deviceId: principal.peerAccess!.deviceId,
    generation: 1
  };
  expect(
    bind({ ...principal, accountAuthentication: proof }).principal.accountAuthentication
  ).toEqual(proof);
});

it('renews after sleep while rejecting the old fence after takeover and after release', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-queue-recovery-'));
  const db = await SqliteDatabase.open(join(directory, 'isolated.db'));
  try {
    const store = await SqliteRunStore.open(db);
    await db.query(
      'CREATE TABLE session_aliases (session_id TEXT NOT NULL, source_kind TEXT NOT NULL)'
    );
    let clock = Date.now();
    const now = () => new Date(clock);
    const runId = newEntityId(),
      runtimeSessionId = newEntityId(),
      tenantId = newEntityId();
    await store.submitRun({
      runId,
      taskId: newEntityId(),
      tenantId,
      workspaceId: newEntityId(),
      authority: 'local',
      idempotencyKey: 'lease',
      idempotencyDigest: 'lease',
      prompt: 'pending',
      tools: [],
      budget: { maxCalls: 10, maxAttemptsPerCall: 3, runDeadlineMs: 600000 },
      binding: null,
      principal: null,
      history: null,
      now: now()
    });
    const ledger = new SqliteRunLedgerPort(db, { now, leaseMs: 30000 });
    const input = {
      tenantId,
      conversationId: newEntityId(),
      runId,
      runtimeSessionId,
      publicationId: newEntityId(),
      generationId: newEntityId(),
      createdAt: now().toISOString()
    };
    expect((await ledger.claimQueuedRun(input)).claimed).toBe(true);
    const first = (await ledger.resolveRunForSession(runtimeSessionId))!;
    clock += 90000;
    expect(await ledger.renewWriter(first)).toBe(true);
    clock += 90000;
    expect((await ledger.claimQueuedRun(input)).claimed).toBe(true);
    const second = (await ledger.resolveRunForSession(runtimeSessionId))!;
    expect(second.writerFence).not.toBe(first.writerFence);
    expect(await ledger.renewWriter(first)).toBe(false);
    expect(await ledger.renewWriter(second)).toBe(true);
    await ledger.releaseWriter(second);
    expect(await ledger.renewWriter(second)).toBe(false);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('commits authorization predicates with the write and rolls back on revocation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-peer-commit-'));
  const db = await SqliteDatabase.open(join(directory, 'isolated.db'));
  try {
    await db.query('CREATE TABLE access (allowed INTEGER NOT NULL)');
    await db.query('INSERT INTO access VALUES(1)');
    await db.query('CREATE TABLE effects (value TEXT)');
    const guards = [{ sql: 'SELECT 1 FROM access WHERE allowed=1', expectRows: 1 }];
    await db.withCommitGuard(guards, () => db.query("INSERT INTO effects VALUES('authorized')"));
    await db.query('UPDATE access SET allowed=0');
    await expect(
      db.withCommitGuard(guards, () => db.query("INSERT INTO effects VALUES('revoked')"))
    ).rejects.toThrow();
    expect((await db.query('SELECT value FROM effects')).rows).toEqual([{ value: 'authorized' }]);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('binds mobile peer approval to its run and rechecks grant revision in the write transaction', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-peer-approval-'));
  const db = await SqliteDatabase.open(join(directory, 'isolated.db'));
  try {
    const store = await SqliteRunStore.open(db);
    await db.query(
      'CREATE TABLE identity_peer_pairings(id TEXT PRIMARY KEY, peer_device_id TEXT, state TEXT)'
    );
    await db.query(
      'CREATE TABLE identity_peer_grants(id TEXT PRIMARY KEY, pairing_id TEXT, revision INTEGER, revoked_at TEXT, expires_at TEXT, action TEXT, scope_json TEXT)'
    );
    const binding = {
      pairingId: newEntityId(),
      grantId: newEntityId(),
      deviceId: newEntityId(),
      sessionId: newEntityId(),
      revision: 1
    };
    await db.query("INSERT INTO identity_peer_pairings VALUES(?,?,'paired')", [
      binding.pairingId,
      binding.deviceId
    ]);
    await db.query("INSERT INTO identity_peer_grants VALUES(?,?,1,NULL,?,'session.access',?)", [
      binding.grantId,
      binding.pairingId,
      new Date(Date.now() + 600000).toISOString(),
      JSON.stringify({
        session: { sessionIds: [binding.sessionId], actions: ['approval.respond'] }
      })
    ]);
    const runId = newEntityId();
    await store.submitRun({
      runId,
      taskId: newEntityId(),
      tenantId: newEntityId(),
      workspaceId: newEntityId(),
      authority: 'local',
      idempotencyKey: runId,
      idempotencyDigest: runId,
      prompt: 'storage-only approval',
      tools: [],
      budget: { maxCalls: 10, maxAttemptsPerCall: 3, runDeadlineMs: 600000 },
      binding: null,
      principal: null,
      history: null,
      now: new Date()
    });
    await db.query("UPDATE agent_runs SET status='running' WHERE id=?", [runId]);
    const approvals = new SqlRunToolApprovalPort(sqliteEngine(db));
    await approvals.recordPendingApproval({
      runId,
      runtimeSessionId: newEntityId(),
      callId: 'call_pending',
      toolName: 'storage-check',
      argumentsDigest: 'exact-arguments',
      argumentsJson: '{}',
      reason: null,
      writerFence: newEntityId(),
      expiresAt: new Date(Date.now() + 600000)
    });
    const decidingUserId = newEntityId();
    const intent = {
      runId,
      callId: 'call_pending',
      requestDigest: 'exact-arguments',
      decision: 'approved' as const,
      decidedBy: decidingUserId,
      now: new Date()
    };
    expect((await approvals.decideApproval({ ...intent, runId: newEntityId() })).outcome).toBe(
      'refused'
    );
    const peer = new SqliteSessionPeerAccess(db);
    await expect(
      peer.guard(binding, 'approval.respond', async () => {
        await db.query('UPDATE identity_peer_grants SET revision=2 WHERE id=?', [binding.grantId]);
        return approvals.decideApproval(intent);
      })
    ).rejects.toThrow();
    expect((await approvals.listApprovals(runId))[0]?.status).toBe('pending');
    await expect(
      peer.guard(binding, 'approval.respond', () => approvals.decideApproval(intent))
    ).rejects.toThrow('peer_session_authorization_revoked');
    expect(
      (
        await peer.guard({ ...binding, revision: 2 }, 'approval.respond', () =>
          approvals.decideApproval(intent)
        )
      ).outcome
    ).toBe('decided');
    expect((await approvals.listApprovals(runId))[0]?.decidedBy).toBe(decidingUserId);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('decides peer session access inside the committing transaction', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-peer-guard-'));
  const db = await SqliteDatabase.open(join(directory, 'isolated.db'));
  try {
    await db.query(
      'CREATE TABLE identity_peer_pairings(id TEXT PRIMARY KEY, peer_device_id TEXT, state TEXT, acknowledged INTEGER, revocation_pending INTEGER, use_owner_sessions INTEGER)'
    );
    await db.query(
      'CREATE TABLE identity_peer_grants(id TEXT PRIMARY KEY, pairing_id TEXT, revision INTEGER, revoked_at TEXT, expires_at TEXT, action TEXT, scope_json TEXT)'
    );
    const binding = {
      pairingId: newEntityId(),
      grantId: newEntityId(),
      deviceId: newEntityId(),
      sessionId: newEntityId(),
      revision: 1
    };
    await db.query("INSERT INTO identity_peer_pairings VALUES(?,?,'paired',1,0,1)", [
      binding.pairingId,
      binding.deviceId
    ]);
    await db.query("INSERT INTO identity_peer_grants VALUES(?,?,1,NULL,?,'session.access',?)", [
      binding.grantId,
      binding.pairingId,
      new Date(Date.now() + 600000).toISOString(),
      JSON.stringify({ session: { sessionIds: [binding.sessionId], actions: ['input.submit'] } })
    ]);
    const engine = sqliteEngine(db);
    const allowed = (candidate: typeof binding, action = 'input.submit') =>
      engine.transact((tx) => peerAccessGuard(tx, candidate, action));
    expect(await allowed(binding)).toBe(true);
    expect(await allowed(binding, 'approval.respond')).toBe(false);
    expect(await allowed({ ...binding, sessionId: newEntityId() })).toBe(false);
    const owner = { ...binding, grantId: binding.pairingId };
    expect(await allowed(owner)).toBe(true);
    expect(await allowed({ ...owner, revision: 2 })).toBe(false);
    await db.query('UPDATE identity_peer_grants SET expires_at=?', [
      new Date(Date.now() - 1000).toISOString()
    ]);
    expect(await allowed(binding)).toBe(false);
    await db.query('UPDATE identity_peer_grants SET expires_at=?, revision=2, revoked_at=?', [
      new Date(Date.now() + 600000).toISOString(),
      new Date().toISOString()
    ]);
    expect(await allowed({ ...binding, revision: 2 })).toBe(false);
    await db.query('UPDATE identity_peer_pairings SET revocation_pending=1');
    expect(await allowed(owner)).toBe(false);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
