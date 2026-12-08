import { afterAll, beforeAll, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { postgresEngine } from '@keeco/storage';
import { LeaseManager, SqlInteractionStore, ResourceManager } from '@keeco/interaction-runtime';
import {
  describeInteractionPg,
  openInteractionPgDatabase,
  type InteractionPgDatabase
} from '../helpers/interaction-pg.js';
import { DeterministicProvider } from './helpers/deterministic.js';
import { makeSpec, testScope } from './helpers/fixtures.js';

/**
 * WP12 step 5 — the tenant-scoped ops aggregates behind GET
 * /api/v1/interactions/ops/status: exact per-status resource counts,
 * per-state operation counts (joined through their resource rows), the
 * tenant-bounded 权限归属 listing, and the per-node capacity count the open
 * boundary enforces. These are GROUP BY truths, never bounded samples: a
 * second tenant's rows must be entirely invisible, and quarantined rows must
 * count against node capacity while closed rows do not.
 */
describeInteractionPg('WP12 step 5 pg: tenant ops aggregates', () => {
  let db: InteractionPgDatabase;
  let store: SqlInteractionStore;
  const provider = new DeterministicProvider();
  const TENANT_A = newEntityId();
  const TENANT_B = newEntityId();
  const NODE = newEntityId();
  const OTHER_NODE = newEntityId();
  const OWNER_A = newEntityId();

  const provision = async (tenantId: string, nodeId: string) => {
    const resources = new ResourceManager({ store, provider });
    const result = await resources.provision({
      scope: { ...testScope(), tenantId, workspaceId: newEntityId() },
      ownerSubjectId: OWNER_A,
      spec: makeSpec({ nodeId }),
      exclusivityKey: null
    });
    if (result.status !== 'ready') throw new Error('provision failed');
    return result.resource;
  };

  const enqueue = (resourceId: string, leaseId: string, invocationId: string) =>
    store.enqueueOperation({
      operationId: newEntityId(),
      authorityDomain: 'wp12-ops-test',
      nodeId: NODE,
      invocationId,
      runId: newEntityId(),
      resourceId,
      leaseId,
      argsDigest: `sha256:${invocationId}`,
      kind: 'action',
      deadlineAt: new Date(Date.now() + 60_000),
      now: new Date()
    });

  beforeAll(async () => {
    db = await openInteractionPgDatabase();
    store = new SqlInteractionStore(postgresEngine(db.pool, { detached: true }));
  });

  afterAll(async () => {
    await db.close();
  });

  it('resourceStatusCountsByTenant is exact and tenant-invisible across tenants', async () => {
    // Tenant A: one ready row, one quarantined row, one closed row.
    const ready = await provision(TENANT_A, NODE);
    const toQuarantine = await provision(TENANT_A, NODE);
    const toClose = await provision(TENANT_A, NODE);
    const leases = new LeaseManager({ store });
    const lease = await leases.acquire({
      resourceId: toQuarantine.id,
      holder: { kind: 'run', runId: newEntityId() },
      ttlMs: 60_000
    });
    if ('refused' in lease) throw new Error(lease.refused);
    const quarantineRow = await store.getResource(toQuarantine.id);
    await store.transitionResource(
      toQuarantine.id,
      quarantineRow!.version,
      { status: 'quarantined', statusReason: 'cleanup-leftovers:test' },
      new Date()
    );
    const closeRow = await store.getResource(toClose.id);
    await store.transitionResource(
      toClose.id,
      closeRow!.version,
      { status: 'closed', statusReason: null },
      new Date()
    );
    // Tenant B: one ready row that must never appear in A's counts.
    await provision(TENANT_B, OTHER_NODE);

    const countsA = await store.resourceStatusCountsByTenant(TENANT_A);
    // GROUP BY order is unspecified — compare as an exact status→count map.
    expect(Object.fromEntries(countsA.map((row) => [row.status, row.count]))).toEqual({
      closed: 1,
      quarantined: 1,
      ready: 1
    });
    expect((await store.resourceStatusCountsByTenant(TENANT_B)).length).toBeGreaterThan(0);
    const emptyTenant = await store.resourceStatusCountsByTenant(newEntityId());
    expect(emptyTenant).toEqual([]);
    expect(ready.status).toBe('ready');
  });

  it('listResourcesByTenant is newest-first, status-filterable and tenant-scoped', async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    const newest = await provision(TENANT_A, NODE);
    const live = await store.listResourcesByTenant(TENANT_A, {
      statuses: ['provisioning', 'ready', 'active', 'draining', 'unavailable', 'quarantined'],
      limit: 50
    });
    // Newest first, only this tenant's rows, quarantined rows included
    // (they are live problems an operator must see).
    expect(live[0]!.id).toBe(newest.id);
    expect(live.every((row) => row.scope.tenantId === TENANT_A)).toBe(true);
    const statuses = new Set(live.map((row) => row.status));
    expect(statuses.has('closed')).toBe(false);
    expect(statuses.has('quarantined')).toBe(true);
    const tenantB = await store.listResourcesByTenant(TENANT_B);
    expect(tenantB.every((row) => row.scope.tenantId === TENANT_B)).toBe(true);
    expect(tenantB.some((row) => live.some((liveRow) => liveRow.id === row.id))).toBe(false);
  });

  it('operationStateCountsByTenant joins through resources and stays tenant-scoped', async () => {
    const resource = await provision(TENANT_A, NODE);
    const leases = new LeaseManager({ store });
    const lease = await leases.acquire({
      resourceId: resource.id,
      holder: { kind: 'run', runId: newEntityId() },
      ttlMs: 120_000
    });
    if ('refused' in lease) throw new Error(lease.refused);
    const first = await enqueue(resource.id, lease.id, newEntityId());
    if (first.outcome !== 'accepted') throw new Error('enqueue failed');
    const claimed = await store.claimNextOperation(resource.id, {
      workerId: 'ops-stats-test',
      now: new Date()
    });
    if (!claimed || 'stalled' in claimed) throw new Error('claim failed');
    expect(await store.markExecuting(first.operation.id, new Date())).toBe(true);

    const counts = await store.operationStateCountsByTenant(TENANT_A);
    const executing = counts.find((row) => row.state === 'executing');
    expect(executing?.count).toBeGreaterThanOrEqual(1);
    // Tenant B owns resources but no operations: nothing may leak in.
    expect(await store.operationStateCountsByTenant(TENANT_B)).toEqual([]);
  });

  it('countResourcesByNode counts occupying statuses only, per node', async () => {
    // NODE holds ready/quarantined rows (occupying) plus a closed one (not);
    // OTHER_NODE's rows never count towards NODE.
    const live = await store.countResourcesByNode(NODE, [
      'provisioning',
      'ready',
      'active',
      'draining',
      'quarantined'
    ]);
    expect(live).toBeGreaterThanOrEqual(2);
    const withClosed = await store.countResourcesByNode(NODE, ['closed']);
    expect(withClosed).toBeGreaterThanOrEqual(1);
    const noneOnEmptyNode = await store.countResourcesByNode(newEntityId(), [
      'provisioning',
      'ready',
      'active',
      'draining',
      'quarantined'
    ]);
    expect(noneOnEmptyNode).toBe(0);
  });
});
