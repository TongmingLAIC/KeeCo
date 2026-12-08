import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import {
  AuthorityHandoffCoordinator,
  AccountClaimStore,
  SqlHandoffStore,
  SqlSyncStateStore,
  buildManifest,
  planAccountClaim,
  type SyncScope
} from '@keeco/session';

/**
 * EC-05b/c cloud parity (source only; executed by A05 in the isolated gate).
 *
 * Runs in a throwaway schema, never the shared `keeco` schema, and creates the
 * exact DDL requested in `0274_sync_authority.sql` so the migration and the
 * adapter are pinned to one definition. Skipped unless
 * `.local/test-database.yaml` exists.
 */

const suite = existsSync('.local/test-database.yaml') ? describe : describe.skip;

const SYNC_DDL = `
CREATE TABLE sync_cursors (
  tenant_id TEXT NOT NULL,
  principal_type TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  resource_kind TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  checkpoint_id TEXT NOT NULL,
  cursor TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (tenant_id, principal_type, principal_id, resource_kind, resource_id, checkpoint_id)
);
CREATE TABLE sync_tombstones (
  tenant_id TEXT NOT NULL,
  resource_kind TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  version TEXT NOT NULL,
  deleted_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (tenant_id, resource_kind, resource_id)
);
CREATE INDEX sync_tombstones_expiry_idx ON sync_tombstones(tenant_id, resource_kind, expires_at);
CREATE TABLE sync_pending_ops (
  tenant_id TEXT NOT NULL,
  request_key TEXT NOT NULL,
  digest TEXT NOT NULL,
  resource_kind TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('upsert','delete')),
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  authorization_generation TEXT,
  principal_type TEXT,
  principal_id TEXT,
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('applied','rejected','superseded')),
  result JSONB,
  settled_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, request_key)
);
CREATE INDEX sync_pending_open_idx ON sync_pending_ops(tenant_id, settled_at, created_at);
CREATE TABLE sync_authorizations (
  tenant_id TEXT PRIMARY KEY,
  generation BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE sync_handoffs (
  transfer_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  resource_kind TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  source_node TEXT NOT NULL,
  target_node TEXT NOT NULL,
  phase TEXT NOT NULL,
  revision INTEGER NOT NULL,
  superseded_by TEXT,
  record JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX sync_handoffs_resource_idx ON sync_handoffs(tenant_id, resource_kind, resource_id, created_at);
CREATE TABLE sync_handoff_local_owners (
  transfer_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  pairing_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  role TEXT NOT NULL
);
CREATE TABLE account_claim_plans (
  plan_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  record JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  from_account_id TEXT,
  to_account_id TEXT
);
CREATE TABLE account_claim_receipts (
  plan_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('applied','skipped','failed')),
  record JSONB NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (plan_id, step_id)
);
`;

const scope: SyncScope = {
  tenantId: 't1',
  principal: { type: 'user', id: 'u1' },
  resourceKind: 'session',
  resourceId: ''
};

let schema: string | undefined;
let admin: Pool | undefined;
let pool: Pool | undefined;

/** The suites run only after `beforeAll` opened the pool. */
const db = (): Pool => {
  if (!pool) throw new Error('PG test pool is not open');
  return pool;
};

beforeAll(async () => {
  const config = await loadConfig('.local/test-database.yaml');
  if (!config.database) throw new Error('Independent TEST database required');
  const name = `sync_pg_${randomBytes(6).toString('hex')}`;
  schema = name;
  admin = createPool({ ...config.database, maxConnections: 2 }, () => {});
  const client = await admin.connect();
  try {
    await client.query(`CREATE SCHEMA "${name}"`);
    await client.query(`SET search_path TO "${name}"`);
    await client.query(SYNC_DDL);
  } finally {
    client.release();
  }
  pool = createPool({ ...config.database, schema: name, maxConnections: 3 }, () => {});
});

afterAll(async () => {
  await pool?.end().catch(() => undefined);
  await admin?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
  await admin?.end().catch(() => undefined);
});

suite('PG sync state (isolated TEST)', () => {
  it('compare-and-swaps cursors with the same contract as SQLite', async () => {
    const state = new SqlSyncStateStore(postgresEngine(db(), { detached: true }));
    const at = new Date();
    expect(await state.commitCursor(scope, 'cp', null, 'cursor-1', at)).toBe('committed');
    expect(await state.commitCursor(scope, 'cp', null, 'cursor-2', at)).toBe('stale');
    expect(await state.readCursor(scope, 'cp')).toBe('cursor-1');
    expect(await state.commitCursor(scope, 'cp', 'cursor-1', 'cursor-3', at)).toBe('committed');
    expect(await state.readCursor(scope, 'cp')).toBe('cursor-3');
    // S06: the last-commit time travels with the cursor so the engine can turn
    // an old baseline into an explicit rebuild.
    expect(await state.cursorState(scope, 'cp')).toMatchObject({
      cursor: 'cursor-3',
      updatedAt: at
    });
    expect(await state.cursorState(scope, 'missing')).toBeNull();
  });

  it("enumerates one principal's cursors for the claim producer (same order as SQLite)", async () => {
    const state = new SqlSyncStateStore(postgresEngine(db(), { detached: true }));
    const at = new Date('2026-10-18T00:00:00.000Z');
    const alice = { type: 'user' as const, id: 'alice' };
    const bob = { type: 'user' as const, id: 'bob' };
    const cursorScope = (
      principal: typeof alice,
      resourceKind: 'session' | 'document',
      resourceId: string
    ) => ({ tenantId: 't-cursors', principal, resourceKind, resourceId });
    await state.commitCursor(cursorScope(alice, 'session', 's-2'), 'cp', null, 'c1', at);
    await state.commitCursor(cursorScope(alice, 'document', 'd-1'), 'cp', null, 'c2', at);
    await state.commitCursor(cursorScope(bob, 'session', 's-1'), 'cp', null, 'c3', at);
    const cursors = await state.listCursors('t-cursors', alice, 10);
    expect(
      cursors.map((entry) => [entry.resourceKind, entry.resourceId, entry.checkpointId])
    ).toEqual([
      ['document', 'd-1', 'cp'],
      ['session', 's-2', 'cp']
    ]);
    expect(cursors[0]?.updatedAt).toBe(at.toISOString());
    expect(await state.listCursors('t-cursors', alice, 1)).toHaveLength(1);
  });

  it('keeps tombstones by expiry and deletes only swept rows', async () => {
    const state = new SqlSyncStateStore(postgresEngine(db(), { detached: true }));
    await state.recordTombstone({
      tenantId: 't1',
      resourceKind: 'session',
      resourceId: 's1',
      version: 'r9',
      deletedAt: '2026-01-01T00:00:00.000Z',
      expiresAt: '2026-04-01T00:00:00.000Z'
    });
    expect(
      (await state.listTombstones('t1', 'session', '2026-01-01T00:00:00.000Z', 10)).map(
        (row) => row.resourceId
      )
    ).toContain('s1');
    expect(await state.sweepTombstones(new Date('2026-02-01T00:00:00Z'))).toBe(0);
    expect(await state.sweepTombstones(new Date('2026-05-01T00:00:00Z'))).toBeGreaterThan(0);
  });

  it('inserts one intent per requestKey and settles it exactly once', async () => {
    const state = new SqlSyncStateStore(postgresEngine(db(), { detached: true }));
    const intent = {
      requestKey: 'r1',
      digest: 'sha256:aaa',
      resourceKind: 'session' as const,
      resourceId: 's1',
      operation: 'upsert' as const,
      payload: { title: 'one' },
      createdAt: '2026-01-01T00:00:00.000Z'
    };
    expect(await state.saveIntent('t1', intent)).toBe('saved');
    expect(await state.saveIntent('t1', { ...intent, digest: 'sha256:bbb' })).toBe('conflict');
    expect((await state.findIntent('t1', 'r1'))?.digest).toBe('sha256:aaa');
    expect(
      (
        await state.settleIntent('t1', 'r1', {
          status: 'applied',
          settledAt: '2026-01-01T00:01:00.000Z'
        })
      )?.settled?.status
    ).toBe('applied');
    expect(
      (
        await state.settleIntent('t1', 'r1', {
          status: 'rejected',
          settledAt: '2026-01-01T00:02:00.000Z'
        })
      )?.settled?.status
    ).toBe('applied');
    expect(await state.listOpenIntents('t1', 10)).toHaveLength(0);
  });

  it('attributes intents to their principal and refuses a foreign settle', async () => {
    const state = new SqlSyncStateStore(postgresEngine(db(), { detached: true }));
    const base = {
      digest: 'sha256:aaa',
      resourceKind: 'session' as const,
      resourceId: 's1',
      operation: 'upsert' as const,
      payload: { title: 'one' },
      createdAt: '2026-01-01T00:00:00.000Z'
    };
    const from = { type: 'user' as const, id: 'u-old' };
    const to = { type: 'user' as const, id: 'u-new' };
    expect(await state.saveIntent('t1', { ...base, requestKey: 'src', principal: from })).toBe(
      'saved'
    );
    expect(await state.saveIntent('t1', { ...base, requestKey: 'dst', principal: to })).toBe(
      'saved'
    );
    expect((await state.findIntent('t1', 'src'))?.principal).toEqual(from);
    expect((await state.listOpenIntents('t1', 10, from)).map((row) => row.requestKey)).toEqual([
      'src'
    ]);
    expect(await state.listOpenIntents('t1', 10)).toHaveLength(2);

    // The survivor's queued write is never settled on the claim's behalf.
    await expect(
      state.settleIntent(
        't1',
        'dst',
        { status: 'superseded', settledAt: '2026-01-01T00:01:00.000Z' },
        from
      )
    ).rejects.toMatchObject({ code: 'sync_intent_principal_mismatch' });
    expect((await state.findIntent('t1', 'dst'))?.settled).toBeUndefined();
    expect(
      (
        await state.settleIntent(
          't1',
          'src',
          { status: 'superseded', settledAt: '2026-01-01T00:02:00.000Z' },
          from
        )
      )?.settled?.status
    ).toBe('superseded');
  });

  it('bumps the authorization generation atomically', async () => {
    const state = new SqlSyncStateStore(postgresEngine(db(), { detached: true }));
    expect(await state.authorizationGeneration('t9')).toBe('0');
    const results = await Promise.all(
      Array.from({ length: 5 }, () => state.bumpAuthorization('t9', new Date()))
    );
    expect([...new Set(results)].sort()).toEqual(['1', '2', '3', '4', '5']);
    expect(await state.authorizationGeneration('t9')).toBe('5');
  });
});

suite('PG handoff store (isolated TEST)', () => {
  it('runs the sealed chain through a CAS store with the same proof', async () => {
    const store = new SqlHandoffStore(postgresEngine(db()), { owner: 'account' });
    const clock = () => new Date('2026-10-17T00:00:00.000Z');
    const coordinator = new AuthorityHandoffCoordinator(store, {
      now: clock,
      preparedTtlMs: 60_000
    });
    await coordinator.request({
      transferId: 'ab',
      tenantId: 't1',
      resourceKind: 'session',
      resourceId: 's1',
      source: { nodeId: 'A', epoch: 0 },
      target: { nodeId: 'B', epoch: 0 }
    });
    await coordinator.validate('ab');
    await coordinator.freeze('ab');
    await coordinator.snapshotReady('ab', {
      finalCursor: 'cursor-final',
      finalRevision: 7,
      manifest: buildManifest({ entries: [], governance: { policyRevision: 1, source: 'owner' } })
    });
    await coordinator.prepare('ab');
    const sealed = await coordinator.seal('ab');
    expect((await store.read('ab'))?.sealed?.proofDigest).toBe(sealed.proof.digest);
    expect((await coordinator.activate('ab', sealed.proof)).phase).toBe('target-active');
    expect((await coordinator.complete('ab')).phase).toBe('completed');
  });

  it('refuses a stale revision instead of forking the chain', async () => {
    const store = new SqlHandoffStore(postgresEngine(db()), { owner: 'account' });
    await store.create({
      transferId: 'cas',
      tenantId: 't1',
      resourceKind: 'session',
      resourceId: 's2',
      source: { nodeId: 'A', epoch: 0 },
      target: { nodeId: 'B', epoch: 0 },
      epoch: 1,
      phase: 'requested',
      revision: 0,
      createdAt: '2026-10-17T00:00:00.000Z',
      updatedAt: '2026-10-17T00:00:00.000Z',
      freezingSince: null,
      finalCursor: null,
      finalRevision: null,
      manifest: null,
      snapshotDigest: null,
      prepared: null,
      sealed: null,
      activation: null,
      aborted: null,
      supersededBy: null
    });
    expect(await store.create((await store.read('cas'))!)).toBe('exists');
    expect(await store.update('cas', 3, (row) => ({ ...row, phase: 'validated' }))).toBeNull();
    expect(
      (await store.update('cas', 0, (row) => ({ ...row, phase: 'validated' })))?.revision
    ).toBe(1);
  });

  it('rejects activation once governance is withdrawn (fail-closed)', async () => {
    const store = new SqlHandoffStore(postgresEngine(db()), { owner: 'account' });
    let allowed = true;
    const coordinator = new AuthorityHandoffCoordinator(store, {
      now: () => new Date('2026-10-17T00:00:00.000Z'),
      governance: {
        verify: () => Promise.resolve({ allowed, policyRevision: 1 })
      }
    });
    await coordinator.request({
      transferId: 'gov',
      tenantId: 't1',
      resourceKind: 'session',
      resourceId: 's3',
      source: { nodeId: 'A', epoch: 0 },
      target: { nodeId: 'B', epoch: 0 }
    });
    await coordinator.validate('gov');
    await coordinator.freeze('gov');
    await coordinator.snapshotReady('gov', {
      finalCursor: null,
      finalRevision: 1,
      manifest: buildManifest({ entries: [], governance: { policyRevision: 1, source: 'owner' } })
    });
    await coordinator.prepare('gov');
    const sealed = await coordinator.seal('gov');
    allowed = false;
    await expect(coordinator.activate('gov', sealed.proof)).rejects.toMatchObject({
      code: 'sync_governance_stale'
    });
    allowed = true;
    expect((await coordinator.activate('gov', sealed.proof)).phase).toBe('target-active');
  });
});

suite('PG account claim store (isolated TEST)', () => {
  it('writes the plan once and retries only a failed receipt', async () => {
    const store = new AccountClaimStore(postgresEngine(db(), { detached: true }));
    const planned = planAccountClaim({
      tenantId: 't1',
      from: { principal: { type: 'user', id: 'u-old' }, accountId: 'a-old' },
      to: { principal: { type: 'user', id: 'u-new' }, accountId: 'a-new' },
      provenSameHuman: true,
      checkpoints: [{ checkpointId: 'cp', resourceKind: 'session', resourceId: '' }],
      openIntents: [],
      fromPreference: null,
      toPreference: null,
      createdAt: '2026-10-17T00:00:00.000Z'
    });
    if (planned.status !== 'planned') throw new Error('expected a plan');

    expect(await store.create(planned.plan)).toBe('created');
    expect(await store.create(planned.plan)).toBe('exists');
    expect((await store.read(planned.plan.planId))?.digest).toBe(planned.plan.digest);

    const receipt = {
      planId: planned.plan.planId,
      stepId: 'drop-checkpoint:session::cp',
      action: 'drop-checkpoint' as const,
      ref: 'cp',
      status: 'failed' as const,
      recordedAt: '2026-10-17T00:00:01.000Z'
    };
    expect(await store.recordReceipt(receipt)).toBe('recorded');
    // A settled receipt is insert-once; only a failed one may be retried.
    expect(await store.recordReceipt({ ...receipt, status: 'applied' })).toBe('recorded');
    expect(await store.recordReceipt({ ...receipt, status: 'failed' })).toBe('exists');
    expect((await store.listReceipts(planned.plan.planId)).map((row) => row.status)).toEqual([
      'applied'
    ]);
  });

  it('answers claimInFlight from stored plans and receipts (SQLite twin semantics)', async () => {
    const store = new AccountClaimStore(postgresEngine(db(), { detached: true }));
    const planned = planAccountClaim({
      tenantId: 't-inflight',
      from: { principal: { type: 'user', id: 'u-src' }, accountId: 'a-src' },
      to: { principal: { type: 'user', id: 'u-dst' }, accountId: 'a-dst' },
      provenSameHuman: true,
      checkpoints: [{ checkpointId: 'cp1', resourceKind: 'session', resourceId: 's1' }],
      openIntents: [],
      fromPreference: null,
      toPreference: null,
      createdAt: '2026-10-18T00:00:00.000Z'
    });
    if (planned.status !== 'planned') throw new Error('expected a plan');
    const step = planned.plan.steps[0];
    if (!step) throw new Error('expected a step');

    expect(await store.claimInFlight('t-inflight', 'a-src')).toBe(false);
    expect(await store.create(planned.plan)).toBe('created');
    expect(await store.claimInFlight('t-inflight', 'a-src')).toBe(true);
    expect(await store.claimInFlight('t-inflight', 'a-dst')).toBe(true);
    expect(await store.claimInFlight('t-inflight', 'a-other')).toBe(false);

    const receipt = {
      planId: planned.plan.planId,
      stepId: step.stepId,
      action: step.action,
      ref: step.ref,
      status: 'failed' as const,
      recordedAt: '2026-10-18T00:00:01.000Z'
    };
    await store.recordReceipt(receipt);
    expect(await store.claimInFlight('t-inflight', 'a-src')).toBe(true);
    await store.recordReceipt({ ...receipt, status: 'applied' });
    expect(await store.claimInFlight('t-inflight', 'a-src')).toBe(false);
  });
});
