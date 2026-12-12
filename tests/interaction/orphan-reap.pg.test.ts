import { beforeAll, afterAll, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { postgresEngine } from '@keeco/storage';
import {
  LeaseManager,
  SqlInteractionStore,
  RecoveryService,
  ResourceManager,
  tombstoneBlocks
} from '@keeco/interaction-runtime';
import {
  describeInteractionPg,
  openInteractionPgDatabase,
  type InteractionPgDatabase
} from '../helpers/interaction-pg.js';
import { DeterministicProvider } from './helpers/deterministic.js';
import { desktopSurfaceKey, makeSpec, testScope } from './helpers/fixtures.js';

/**
 * WP12 steps 4+5 against the real migration DDL, two independent pools as two
 * control processes:
 *
 * - step 5 — a crash leaves the lease active and the resource wedged in
 *   ready/active on disk; the recovery sweep of a LATER process expires the
 *   lease and reaps the orphan through the real close path, and a live lease
 *   held from the other pool still blocks the reaper;
 * - step 4 — rich state (unknown operations, cancel tombstones, annotations,
 *   deliveries, session links) written by one pool reads back through the
 *   other, and a resource tombstone still blocks its killed fence epoch
 *   without blocking the fresh epoch above it (不复活旧 fence).
 */
describeInteractionPg('WP12 pg: orphan reap + backup read-back', () => {
  let db: InteractionPgDatabase;
  let storeA: SqlInteractionStore;
  let storeB: SqlInteractionStore;
  const provider = new DeterministicProvider();

  beforeAll(async () => {
    db = await openInteractionPgDatabase();
    storeA = new SqlInteractionStore(postgresEngine(db.pool, { detached: true }));
    storeB = new SqlInteractionStore(postgresEngine(await db.secondPool(), { detached: true }));
  });

  afterAll(async () => {
    await db.close();
  });

  const RUN = { kind: 'run' as const, runId: newEntityId() };
  const ACCOUNT = newEntityId();

  async function provisionOn(store: SqlInteractionStore) {
    const resources = new ResourceManager({ store, provider });
    const result = await resources.provision({
      scope: testScope(),
      ownerSubjectId: ACCOUNT,
      spec: makeSpec(),
      exclusivityKey: null
    });
    if (result.status !== 'ready') throw new Error('provision failed');
    return result.resource;
  }

  it('a later process reaps the crash-orphaned resource through the real close path', async () => {
    // Process A provisions and leases, then "crashes" (no release, no close).
    const resource = await provisionOn(storeA);
    const leasesA = new LeaseManager({ store: storeA });
    const lease = await leasesA.acquire({ resourceId: resource.id, holder: RUN, ttlMs: 60_000 });
    if ('refused' in lease) throw new Error(lease.refused);

    // Process B sweeps: scan expires the dead lease on disk, the reaper closes
    // the orphan after the grace — every step a store transaction, so the
    // outcome is visible to A's pool too (rows, not memory).
    const recoveryB = new RecoveryService({
      store: storeB,
      journal: { queryReceipt: async () => null },
      reaper: new ResourceManager({ store: storeB, provider })
    });
    const past = new Date(Date.now() + 120_000);
    const scan = await recoveryB.scan(past);
    expect(scan.expiredLeases).toEqual([lease.id]);
    const tooEarly = await recoveryB.reapOrphanResources(past, { graceMs: 5_000 });
    expect(tooEarly.skipped).toEqual([{ resourceId: resource.id, reason: 'within-grace' }]);
    const reap = await recoveryB.reapOrphanResources(new Date(past.getTime() + 20_000), {
      graceMs: 5_000
    });
    expect(reap.reaped).toEqual([{ resourceId: resource.id, outcome: 'closed', leftovers: [] }]);
    // A re-reads its own pool: the row really is closed, with the reap and
    // close events persisted next to it.
    expect((await storeA.getResource(resource.id))?.status).toBe('closed');
    const types = (await storeA.listResourceEvents(resource.id)).map((event) => event.type);
    expect(types).toContain('resource.reaped');
    expect(types).toContain('resource.closed');
  });

  it('a live lease held from the other pool blocks the reaper', async () => {
    const resource = await provisionOn(storeA);
    const leasesA = new LeaseManager({ store: storeA });
    const lease = await leasesA.acquire({ resourceId: resource.id, holder: RUN, ttlMs: 300_000 });
    if ('refused' in lease) throw new Error(lease.refused);
    const recoveryB = new RecoveryService({
      store: storeB,
      journal: { queryReceipt: async () => null },
      reaper: new ResourceManager({ store: storeB, provider })
    });
    const report = await recoveryB.reapOrphanResources(new Date(), { graceMs: 0 });
    expect(report.skipped).toContainEqual({ resourceId: resource.id, reason: 'lease-live' });
    expect((await storeA.getResource(resource.id))?.status).not.toBe('closed');
  });

  it('rich state round-trips through a second pool and tombstones never revive an old fence (step 4)', async () => {
    // -- rich state written by process A --------------------------------------
    const resource = await provisionOn(storeA);
    const leasesA = new LeaseManager({ store: storeA });
    const lease1 = await leasesA.acquire({ resourceId: resource.id, holder: RUN, ttlMs: 300_000 });
    if ('refused' in lease1) throw new Error(lease1.refused);

    // An undetermined operation: an effect was possible, the receipt is lost —
    // preserved as `unknown`, never retried.
    const operationId = newEntityId();
    await storeA.enqueueOperation({
      operationId,
      authorityDomain: 'keeco.run',
      nodeId: resource.nodeId,
      invocationId: newEntityId(),
      runId: RUN.runId,
      resourceId: resource.id,
      leaseId: lease1.id,
      argsDigest: `sha256:${'a'.repeat(64)}`,
      kind: 'action',
      deadlineAt: new Date(Date.now() + 60_000),
      now: new Date()
    });
    await storeA.markUnknown(operationId, 'receipt-lost-after-input', new Date());

    // A cancel tombstone scoped to that operation.
    await storeA.writeTombstone({
      tombstoneId: newEntityId(),
      operationId,
      reason: 'user-cancel',
      now: new Date()
    });

    // Owner-scoped annotation/delivery/session-link rows.
    const annotationId = newEntityId();
    await storeA.recordAnnotation({
      annotationId,
      resourceId: resource.id,
      ownerSubjectId: ACCOUNT,
      targetRef: 'image:x=200,y=150',
      observationId: newEntityId(),
      revision: 6,
      transformRevision: 6,
      note: '轮播图第 3 张',
      now: new Date()
    });
    const deliveryId = newEntityId();
    const callId = newEntityId();
    const attachmentId = newEntityId();
    await storeA.recordDelivery({
      deliveryId,
      callId,
      resourceId: resource.id,
      ownerSubjectId: ACCOUNT,
      attachmentId,
      filename: 'report.pdf',
      byteSize: 1_024,
      now: new Date()
    });
    const sessionId = newEntityId();
    await storeA.associateSessionResource({
      sessionId,
      resourceId: resource.id,
      ownerSubjectId: ACCOUNT,
      now: new Date()
    });

    // A resource-scoped stop stone between two lease epochs: the stone kills
    // the fence epoch it was written at; leases above it are fresh work.
    await storeA.writeTombstone({
      tombstoneId: newEntityId(),
      resourceId: resource.id,
      reason: 'stop',
      now: new Date()
    });
    await storeA.expireLease({ leaseId: lease1.id, now: new Date() });
    const leasesA2 = new LeaseManager({ store: storeA });
    const lease2 = await leasesA2.acquire({ resourceId: resource.id, holder: RUN, ttlMs: 300_000 });
    if ('refused' in lease2) throw new Error(lease2.refused);

    // -- process B reads everything back from disk ----------------------------
    const opB = await storeB.getOperation(operationId);
    expect(opB?.state).toBe('unknown');
    expect(opB?.stateReason).toBe('receipt-lost-after-input');

    const annotations = await storeB.listAnnotations({ ownerSubjectId: ACCOUNT });
    expect(annotations.some((row) => row.id === annotationId && row.note === '轮播图第 3 张')).toBe(
      true
    );
    const deliveries = await storeB.listDeliveries({
      ownerSubjectId: ACCOUNT,
      resourceId: resource.id
    });
    expect(
      deliveries.some((row) => row.id === deliveryId && row.attachmentId === attachmentId)
    ).toBe(true);
    expect((await storeB.deliveriesForCall({ callId, ownerSubjectId: ACCOUNT })).length).toBe(1);
    const linked = await storeB.listSessionResources({ ownerSubjectId: ACCOUNT, sessionId });
    expect(linked.some((row) => row.id === resource.id)).toBe(true);

    // The stone still blocks the killed epoch's lease, and ONLY that epoch:
    // lease1 (fence ≤ stone's killed fence) is blocked; lease2, granted after
    // the bump, is fresh work the stone cannot touch (不复活旧 fence).
    const stones = await storeB.listTombstones({ resourceId: resource.id });
    const resourceStone = stones.find(
      (stone) => stone.resourceId === resource.id && stone.leaseId === null
    );
    expect(resourceStone).toBeDefined();
    const lease1B = await storeB.getLease(lease1.id);
    const lease2B = await storeB.getLease(lease2.id);
    if (!lease1B || !lease2B) throw new Error('lease read-back failed');
    expect(tombstoneBlocks(stones, lease1B)).toBeTruthy();
    expect(tombstoneBlocks(stones, lease2B)).toBeNull();
    // The operation-scoped cancel stone still names exactly its operation
    // (its row is operation-addressed, so the resourceId listing above does
    // not carry it — scope separation is itself part of the read-back).
    const cancelStones = await storeB.listTombstones({ operationId });
    expect(cancelStones.map((stone) => stone.reason)).toEqual(['user-cancel']);
  });

  it('desktop quiescent-pending surfaces survive the cross-process sweep (§9.2)', async () => {
    const nodeId = newEntityId();
    const resourcesA = new ResourceManager({ store: storeA, provider });
    const provisioned = await resourcesA.provision({
      scope: testScope(),
      ownerSubjectId: ACCOUNT,
      spec: makeSpec({ nodeId, kind: 'computer' }),
      exclusivityKey: desktopSurfaceKey(nodeId)
    });
    if (provisioned.status !== 'ready') throw new Error('provision failed');
    const leasesA = new LeaseManager({ store: storeA });
    const lease = await leasesA.acquire({
      resourceId: provisioned.resource.id,
      holder: RUN,
      ttlMs: 60_000
    });
    if ('refused' in lease) throw new Error(lease.refused);

    const recoveryB = new RecoveryService({
      store: storeB,
      journal: { queryReceipt: async () => null },
      reaper: new ResourceManager({ store: storeB, provider })
    });
    const far = new Date(Date.now() + 86_400_000);
    await recoveryB.scan(far);
    const report = await recoveryB.reapOrphanResources(far, { graceMs: 5_000 });
    expect(report.skipped).toContainEqual({
      resourceId: provisioned.resource.id,
      reason: 'quiescent-pending'
    });
    expect((await storeA.getResource(provisioned.resource.id))?.status).not.toBe('closed');
  });
});
