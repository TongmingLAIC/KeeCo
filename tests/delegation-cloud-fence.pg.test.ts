import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import {
  DELEGATION_INBOX_PG_DDL,
  DELEGATION_PREPARATION_PG_DDL
} from './helpers/delegation-pg-ddl.js';
import {
  AuthorityHandoffCoordinator,
  DelegationBudgetUnavailableError,
  SqlDelegationInboxStore,
  SqlHandoffStore,
  RemoteDelegationService,
  buildManifest,
  storeDerivedSelf,
  type DelegationBudgetLedgerPort,
  type DelegationOrderIdentity,
  type DelegationOrderPayload,
  type RemoteDelegationExecutionPort
} from '@keeco/session';

/**
 * R49 — EC-05c G3 cloud fence pair over the REAL cloud authority.
 *
 * "Before the fix" here is a SHAPE derivation, not an execution of the old
 * bytes: today's cloud composition (`{ inbox, execution, budget }`, no fence
 * at all) admits an order for a session the cloud already sealed away, and
 * the only belief a cloud target could express before this change was a
 * static epoch 0 — which is `epoch_behind` forever after one inbound
 * activation. P1/P2 assert both consequences explicitly; the fixed
 * composition (paired fence + derived belief) is what makes them green.
 *
 * Runs in a throwaway schema over the exact 0274 `sync_handoffs` DDL and the
 * 0275 delegation inbox DDL (imported from the adapter, never re-typed), so
 * the adapter and the migration stay pinned to one definition. Skipped
 * silently unless `.local/test-database.yaml` exists.
 */

const suite = existsSync('.local/test-database.yaml') ? describe : describe.skip;

const SYNC_HANDOFFS_DDL = `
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
`;

let schema: string | undefined;
let admin: Pool | undefined;
let pool: Pool | undefined;

const db = (): Pool => {
  if (!pool) throw new Error('PG test pool is not open');
  return pool;
};

beforeAll(async () => {
  const config = await loadConfig('.local/test-database.yaml');
  if (!config.database) throw new Error('Independent TEST database required');
  const name = `delegation_cloud_${randomBytes(6).toString('hex')}`;
  schema = name;
  admin = createPool({ ...config.database, maxConnections: 2 }, () => {});
  const client = await admin.connect();
  try {
    await client.query(`CREATE SCHEMA "${name}"`);
    await client.query(`SET search_path TO "${name}"`);
    await client.query(SYNC_HANDOFFS_DDL);
    await client.query(DELEGATION_INBOX_PG_DDL);
    await client.query(DELEGATION_PREPARATION_PG_DDL);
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

const identityFor = (orderKey: string, seq: number): DelegationOrderIdentity => ({
  orderKey,
  initiatorScope: 'cloud:t1',
  initiatorSeq: seq,
  orderDigest: `sha256:${orderKey}`
});

const payloadFor = (
  sessionRef: string,
  delegationRef: string,
  budgetReference: string | null = null
): DelegationOrderPayload => ({
  taskPrompt: 'cloud fence',
  resultSchema: { type: 'object' },
  context: { taskPrompt: 'cloud fence', inputs: {} },
  authorityCeiling: null,
  hardDeadline: Date.now() + 60_000,
  budgetReference,
  materials: null,
  materialsDigest: null,
  sessionRef,
  delegationRef
});

/** A budget ledger that keeps a row in 'received' (the crash-window stand-in
 *  P1 needs; same shape as the R09 unit suite's failing ledger). */
const failingBudget: DelegationBudgetLedgerPort = {
  reserve: async () => true,
  settle: async () => undefined,
  confirmEnded: async () => undefined,
  pending: async () => [],
  findPending: async () => {
    throw new Error('quota unreachable');
  }
};

function executionMock() {
  const state = { submits: 0 };
  const port: RemoteDelegationExecutionPort = {
    submit: async () => {
      state.submits += 1;
      return { outcome: 'submitted' as const, runId: `run_pg_${state.submits}` };
    },
    cancel: async () => ({ outcome: 'requested' as const }),
    inspect: async () => ({ status: 'live' as const, phase: 'executing' }),
    loadResult: async () => null
  };
  return { port, state };
}

/** Drive A03's real coordinator (the PG store is the real cloud authority). */
async function chain(
  coordinator: AuthorityHandoffCoordinator,
  input: Parameters<AuthorityHandoffCoordinator['request']>[0],
  activate: boolean
): Promise<void> {
  await coordinator.request(input);
  await coordinator.validate(input.transferId);
  await coordinator.freeze(input.transferId);
  await coordinator.snapshotReady(input.transferId, {
    finalCursor: null,
    finalRevision: 3,
    manifest: buildManifest({})
  });
  await coordinator.prepare(input.transferId);
  const { proof } = await coordinator.seal(input.transferId);
  if (activate) await coordinator.activate(input.transferId, proof);
}

suite('cloud delegation fence pair over PG sync_handoffs (R49)', () => {
  it('durably rejects a sealed-out session on the cloud before recover() (P1)', async () => {
    const inbox = new SqlDelegationInboxStore(postgresEngine(db(), { detached: true }));
    await inbox.initialize();
    const handoffs = new SqlHandoffStore(postgresEngine(db()), { owner: 'account' });
    const coordinator = new AuthorityHandoffCoordinator(handoffs, { now: () => new Date() });
    const exec = executionMock();

    // Today's cloud composition shape, verbatim: no authorityFence, no
    // selfAuthority. This admission is what the pre-fix cloud could do.
    const unfenced = new RemoteDelegationService({
      inbox,
      execution: exec.port,
      budget: failingBudget
    });
    // The budget ledger cannot answer, so the row lands and STAYS 'received'
    // (the crash window fenceAndRecover must close). A REFERENCED order is
    // required to reach the ledger at all (admit() only verifies references).
    await expect(
      unfenced.receiveOrder(
        't1',
        identityFor('delegation:del_p1', 1),
        payloadFor('sess_p1', 'del_p1', 'budget:delegation:del_p1')
      )
    ).rejects.toBeInstanceOf(DelegationBudgetUnavailableError);
    expect(await inbox.getReceipt('t1', 'delegation:del_p1')).toMatchObject({ state: 'received' });

    // The cloud hands sess_p1 away and the chain completes: cloud is sealed
    // out permanently, the target is device-B.
    await chain(
      coordinator,
      {
        transferId: 'tr_p1',
        tenantId: 't1',
        resourceKind: 'session',
        resourceId: 'sess_p1',
        source: { nodeId: 'cloud:t1', epoch: 0 },
        target: { nodeId: 'device-B', epoch: 0 }
      },
      true
    );

    // The fixed composition: one-line projection + the store-derived belief.
    const fenced = new RemoteDelegationService({
      inbox,
      execution: exec.port,
      budget: failingBudget,
      authorityFence: {
        sessionHandoffRecords: (tenantId, sessionRef) =>
          handoffs.listByResource(tenantId, 'session', sessionRef)
      },
      selfAuthority: () => storeDerivedSelf((tenantId) => `cloud:${tenantId}`)
    });
    const outcomes = await fenced.fenceAndRecover('t1', 10);
    expect(outcomes).toContainEqual({ orderKey: 'delegation:del_p1', outcome: 'rejected' });
    expect(await inbox.getReceipt('t1', 'delegation:del_p1')).toMatchObject({
      state: 'rejected',
      rejectReason: 'authority_transferred'
    });
    expect(exec.state.submits).toBe(0);
  });

  it('admits an inbound-activated session from the derived belief; static epoch 0 is epoch_behind (P2)', async () => {
    const inbox = new SqlDelegationInboxStore(postgresEngine(db(), { detached: true }));
    await inbox.initialize();
    const handoffs = new SqlHandoffStore(postgresEngine(db()), { owner: 'account' });
    const coordinator = new AuthorityHandoffCoordinator(handoffs, { now: () => new Date() });
    const exec = executionMock();

    await chain(
      coordinator,
      {
        transferId: 'tr_p2',
        tenantId: 't1',
        resourceKind: 'session',
        resourceId: 'sess_p2',
        source: { nodeId: 'device-C', epoch: 2 },
        target: { nodeId: 'cloud:t1', epoch: 2 }
      },
      true
    );
    const fence = {
      sessionHandoffRecords: (tenantId: string, sessionRef: string) =>
        handoffs.listByResource(tenantId, 'session', sessionRef)
    };

    // BEFORE-THE-FIX SHAPE: a static epoch-0 belief is the only cloud belief
    // the pre-change facade could express, and it is epoch_behind forever
    // after the activation (epoch 3) landed.
    const staticCloud = new RemoteDelegationService({
      inbox,
      execution: exec.port,
      authorityFence: fence,
      selfAuthority: () => ({ nodeId: 'cloud:t1', epoch: 0 })
    });
    await expect(
      staticCloud.receiveOrder(
        't1',
        identityFor('delegation:del_p2a', 1),
        payloadFor('sess_p2', 'del_p2a')
      )
    ).rejects.toMatchObject({ kind: 'epoch_behind' });
    expect(await inbox.getReceipt('t1', 'delegation:del_p2a')).toMatchObject({ state: 'received' });

    // The derived belief reads the SAME activation the verdict reads.
    const derived = new RemoteDelegationService({
      inbox,
      execution: exec.port,
      authorityFence: fence,
      selfAuthority: () => storeDerivedSelf((tenantId) => `cloud:${tenantId}`)
    });
    expect(
      await derived.receiveOrder(
        't1',
        identityFor('delegation:del_p2b', 2),
        payloadFor('sess_p2', 'del_p2b')
      )
    ).toMatchObject({ kind: 'created', receipt: { state: 'accepted' } });
    expect(exec.state.submits).toBe(1);
  });

  it('an unreadable handoff store is never a guess: the row stays received (P3)', async () => {
    const inbox = new SqlDelegationInboxStore(postgresEngine(db(), { detached: true }));
    await inbox.initialize();
    const handoffs = new SqlHandoffStore(postgresEngine(db()), { owner: 'account' });
    const exec = executionMock();
    const service = new RemoteDelegationService({
      inbox,
      execution: exec.port,
      authorityFence: {
        sessionHandoffRecords: (tenantId, sessionRef) =>
          handoffs.listByResource(tenantId, 'session', sessionRef)
      },
      selfAuthority: () => storeDerivedSelf((tenantId) => `cloud:${tenantId}`)
    });

    // The authority source disappears mid-flight (operator action / restore).
    await db().query('DROP TABLE sync_handoffs');
    await expect(
      service.receiveOrder(
        't1',
        identityFor('delegation:del_p3', 1),
        payloadFor('sess_p3', 'del_p3')
      )
    ).rejects.toMatchObject({ kind: 'unreadable' });
    expect(await inbox.getReceipt('t1', 'delegation:del_p3')).toMatchObject({ state: 'received' });
    expect(exec.state.submits).toBe(0);
  });
});
