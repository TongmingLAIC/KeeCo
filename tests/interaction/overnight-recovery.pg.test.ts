import { beforeAll, afterAll, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { postgresEngine } from '@keeco/storage';
import {
  LeaseManager,
  SqlInteractionStore,
  RecoveryService,
  ResourceManager
} from '@keeco/interaction-runtime';
import {
  describeInteractionPg,
  openInteractionPgDatabase,
  type InteractionPgDatabase
} from '../helpers/interaction-pg.js';
import { DeterministicProvider } from './helpers/deterministic.js';
import { desktopSurfaceKey, makeSpec, testScope } from './helpers/fixtures.js';

/**
 * WP13 跨天恢复 against the real migration DDL, two independent pools as two
 * control processes: what process B (the next morning's API) honestly finds
 * after process A abandoned a task mid-flight — the browser face reaps and
 * recovers by re-opening with history retained; the desktop surface
 * stays quiescent-pending and blocks same-surface re-grants ACROSS ROWS and
 * ACROSS PROCESSES until journal-evidenced confirmQuiescent releases it. A
 * driven clock stands in for the overnight wait — the point is precisely that
 * no machine stayed on.
 */
describeInteractionPg('WP13 pg: overnight recovery', () => {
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

  async function provisionBrowser(store: SqlInteractionStore) {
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

  it('process B reaps the overnight browser orphan; A-side recovery is a re-open, never a continuation', async () => {
    // Day 0, process A: open + lease + session link, then "crash".
    const resource = await provisionBrowser(storeA);
    const leasesA = new LeaseManager({ store: storeA });
    const lease = await leasesA.acquire({ resourceId: resource.id, holder: RUN, ttlMs: 60_000 });
    if ('refused' in lease) throw new Error(lease.refused);
    const sessionId = newEntityId();
    await storeA.associateSessionResource({
      sessionId,
      resourceId: resource.id,
      ownerSubjectId: ACCOUNT,
      now: new Date()
    });

    // Next morning, process B: the BOOT sweep scans at a driven clock 25h
    // past the lease (expiry is the grace anchor); the sweep one grace later
    // reaps through the real close path.
    const resourcesB = new ResourceManager({ store: storeB, provider });
    const recoveryB = new RecoveryService({
      store: storeB,
      journal: { queryReceipt: async () => null },
      reaper: resourcesB
    });
    const morning = new Date(Date.now() + 25 * 3_600_000);
    const scan = await recoveryB.scan(morning);
    expect(scan.expiredLeases).toEqual([lease.id]);
    const reap = await recoveryB.reapOrphanResources(new Date(morning.getTime() + 10_000), {
      graceMs: 5_000
    });
    expect(reap.reaped).toEqual([{ resourceId: resource.id, outcome: 'closed', leftovers: [] }]);

    // A-side read-back: the dead resource honestly refuses a lease; the
    // session keeps its historical link; a fresh open + lease + link works.
    const leasesAgain = new LeaseManager({ store: storeA });
    const stale = await leasesAgain.acquire({
      resourceId: resource.id,
      holder: RUN,
      ttlMs: 60_000
    });
    expect(stale).toEqual({ refused: 'resource-unavailable' });
    const fresh = await provisionBrowser(storeA);
    const granted = await leasesAgain.acquire({ resourceId: fresh.id, holder: RUN, ttlMs: 60_000 });
    expect('refused' in granted).toBe(false);
    await storeA.associateSessionResource({
      sessionId,
      resourceId: fresh.id,
      ownerSubjectId: ACCOUNT,
      now: new Date()
    });
    const linked = await storeA.listSessionResources({ ownerSubjectId: ACCOUNT, sessionId });
    expect(linked.map((row) => row.id).sort()).toEqual([resource.id, fresh.id].sort());
  });

  it('the desktop surface never revives by timer: cross-row + cross-process block, journal-evidenced release (§9.2)', async () => {
    // Day 0, process A owns the desktop surface, then disappears.
    const nodeId = newEntityId();
    const resourcesA = new ResourceManager({ store: storeA, provider });
    const surface = await resourcesA.provision({
      scope: testScope(),
      ownerSubjectId: ACCOUNT,
      spec: makeSpec({ nodeId, kind: 'computer' }),
      exclusivityKey: desktopSurfaceKey(nodeId)
    });
    if (surface.status !== 'ready') throw new Error('provision failed');
    const leasesA = new LeaseManager({ store: storeA });
    await leasesA.acquire({ resourceId: surface.resource.id, holder: RUN, ttlMs: 60_000 });

    // Next morning, process B sweeps: the surface flips quiescent-pending and
    // the reaper refuses it at any clock distance (a timer is not evidence).
    const resourcesB = new ResourceManager({ store: storeB, provider });
    const recoveryB = new RecoveryService({
      store: storeB,
      journal: { queryReceipt: async () => null },
      reaper: resourcesB
    });
    const morning = new Date(Date.now() + 25 * 3_600_000);
    const scan = await recoveryB.scan(morning);
    expect(scan.quiescentPendingSurfaces).toEqual([desktopSurfaceKey(nodeId)]);
    const far = new Date(morning.getTime() + 86_400_000);
    const skipped = await recoveryB.reapOrphanResources(far, { graceMs: 5_000 });
    expect(skipped.skipped).toEqual([
      { resourceId: surface.resource.id, reason: 'quiescent-pending' }
    ]);

    // Process A (or its operator surface) tries the honest workaround — a
    // BRAND-NEW resource row on the same surface — and is refused cross-row:
    // the physical desktop is not re-issued while the old instance is
    // unconfirmed, no matter which row or process asks.
    const retry = await resourcesA.provision({
      scope: testScope(),
      ownerSubjectId: ACCOUNT,
      spec: makeSpec({ nodeId, kind: 'computer' }),
      exclusivityKey: desktopSurfaceKey(nodeId)
    });
    if (retry.status !== 'ready') throw new Error('provision failed');
    const blocked = await leasesA.acquire({
      resourceId: retry.resource.id,
      holder: RUN,
      ttlMs: 60_000
    });
    expect(blocked).toEqual({ refused: 'surface-busy' });

    // Journal-evidenced confirmQuiescent is the only release: the surface
    // serves again, and only then does B's sweep close the old row (the new
    // row holds a live lease — in-flight work, not an orphan).
    const confirmed = await resourcesA.confirmQuiescent(surface.resource.id);
    expect(confirmed?.quiescentPending).toBe(false);
    const granted = await leasesA.acquire({
      resourceId: retry.resource.id,
      holder: RUN,
      ttlMs: 300_000
    });
    expect('refused' in granted).toBe(false);
    const reap = await recoveryB.reapOrphanResources(far, { graceMs: 5_000 });
    expect(reap.reaped.map((entry) => entry.resourceId)).toEqual([surface.resource.id]);
  });
});
