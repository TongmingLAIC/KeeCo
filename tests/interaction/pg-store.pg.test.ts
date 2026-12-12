import { beforeAll, afterAll, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { postgresEngine } from '@keeco/storage';
import {
  LeaseManager,
  SqlInteractionStore,
  ResourceManager,
  actionArgsDigest
} from '@keeco/interaction-runtime';
import {
  describeInteractionPg,
  openInteractionPgDatabase,
  type InteractionPgDatabase
} from '../helpers/interaction-pg.js';
import { DeterministicProvider } from './helpers/deterministic.js';
import { activateAction, desktopSurfaceKey, makeSpec, testScope } from './helpers/fixtures.js';

/**
 * WP03 — the multi-process properties, proven against the real migration DDL
 * in a throwaway schema with TWO INDEPENDENT POOLS standing in for two
 * control processes (§9.2: "不能用内存 Map 锁作为多进程全局独占证明").
 * Surface exclusivity, dedupe and claim serialization must hold across the
 * pools — exactly what the in-memory store cannot promise.
 */
describeInteractionPg('WP03 pg store: cross-process exclusivity', () => {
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

  const RUN_A = { kind: 'run' as const, runId: '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8192' };
  const RUN_B = { kind: 'run' as const, runId: '0192f6a1-2b3c-7d4e-ab3d-5e6f7a81923a' };

  it('applies the real migration DDL and provisions through it', async () => {
    const resources = new ResourceManager({ store: storeA, provider });
    const spec = makeSpec();
    const result = await resources.provision({
      scope: testScope(),
      ownerSubjectId: spec.nodeId,
      spec,
      exclusivityKey: null
    });
    expect(result.status).toBe('ready');
  });

  it('two processes cannot hold the same desktop surface (A05)', async () => {
    const nodeId = newEntityId();
    const surface = desktopSurfaceKey(nodeId);
    const leasesA = new LeaseManager({ store: storeA });
    const leasesB = new LeaseManager({ store: storeB });
    const specA = makeSpec({ nodeId, kind: 'computer' });
    const specB = makeSpec({ nodeId, kind: 'browser' });
    const resourcesA = new ResourceManager({ store: storeA, provider });
    const resourcesB = new ResourceManager({ store: storeB, provider });
    const a = await resourcesA.provision({
      scope: testScope(),
      ownerSubjectId: nodeId,
      spec: specA,
      exclusivityKey: surface
    });
    const b = await resourcesB.provision({
      scope: testScope(),
      ownerSubjectId: nodeId,
      spec: specB,
      exclusivityKey: surface
    });
    if (a.status !== 'ready' || b.status !== 'ready') throw new Error('provision failed');
    const leaseA = await leasesA.acquire({
      resourceId: a.resource.id,
      holder: RUN_A,
      ttlMs: 60_000
    });
    if ('refused' in leaseA) throw new Error(leaseA.refused);
    // Process B — a different pool, different LeaseManager — sees process A's
    // active lease through the database or not at all.
    const leaseB = await leasesB.acquire({
      resourceId: b.resource.id,
      holder: RUN_B,
      ttlMs: 60_000
    });
    expect(leaseB).toEqual({ refused: 'surface-busy' });
    // After A revokes (fence bump), B takes the surface.
    await leasesA.revoke({ leaseId: leaseA.id, reason: 'turn-complete' });
    const leaseB2 = await leasesB.acquire({
      resourceId: b.resource.id,
      holder: RUN_B,
      ttlMs: 60_000
    });
    expect('refused' in leaseB2).toBe(false);
  });

  it('persists the exact interrupted call across processes and refuses to transfer an obsolete fence', async () => {
    const spec = makeSpec(),
      ownerSubjectId = spec.nodeId;
    const opened = await new ResourceManager({ store: storeA, provider }).provision({
      scope: testScope(),
      ownerSubjectId,
      spec,
      exclusivityKey: null
    });
    if (opened.status !== 'ready') throw Error('provision failed');
    const resourceId = opened.resource.id;
    const leasesA = new LeaseManager({ store: storeA }),
      leasesB = new LeaseManager({ store: storeB });
    const original = await leasesA.acquire({
      resourceId,
      holder: RUN_A,
      callScoped: true,
      ttlMs: 60_000
    });
    if ('refused' in original) throw Error(original.refused);
    const takeover = await leasesB.takeover({
      resourceId,
      subjectId: ownerSubjectId,
      ttlMs: 60_000
    });
    if (takeover.status !== 'granted') throw Error(takeover.reason);
    expect((await storeA.getLease(takeover.lease.id))?.interruptedLeaseId).toBe(original.id);
    expect(await storeB.getLease(original.id)).toMatchObject({
      callScoped: true,
      status: 'revoked'
    });
    await leasesB.revoke({ leaseId: takeover.lease.id, reason: 'handback', onlyIfActive: true });
    expect(
      await leasesA.revoke({ leaseId: takeover.lease.id, reason: 'handback', onlyIfActive: true })
    ).toBeNull();
    const stale = await leasesA.acquire({
      resourceId,
      holder: RUN_A,
      ttlMs: 60_000,
      expected: { activationId: original.activationId, fence: original.fence }
    });
    expect(stale).toMatchObject({ refused: 'transfer-stale' });
    expect(await leasesB.acquire({ resourceId, holder: RUN_B, ttlMs: 60_000 })).toMatchObject({
      activationId: original.activationId,
      holder: RUN_B
    });
  });

  it('the same activation cannot be leased twice, even across pools', async () => {
    const resources = new ResourceManager({ store: storeA, provider });
    const spec = makeSpec();
    const provisioned = await resources.provision({
      scope: testScope(),
      ownerSubjectId: spec.nodeId,
      spec,
      exclusivityKey: null
    });
    if (provisioned.status !== 'ready') throw new Error('provision failed');
    const leaseA = await new LeaseManager({ store: storeA }).acquire({
      resourceId: provisioned.resource.id,
      holder: RUN_A,
      ttlMs: 60_000
    });
    if ('refused' in leaseA) throw new Error(leaseA.refused);
    const leaseB = await new LeaseManager({ store: storeB }).acquire({
      resourceId: provisioned.resource.id,
      holder: RUN_B,
      ttlMs: 60_000
    });
    expect(leaseB).toEqual({ refused: 'lease-active' });
  });

  it('concurrent submits of one invocation from two pools yield exactly one accepted row (A10)', async () => {
    const resources = new ResourceManager({ store: storeA, provider });
    const spec = makeSpec();
    const provisioned = await resources.provision({
      scope: testScope(),
      ownerSubjectId: spec.nodeId,
      spec,
      exclusivityKey: null
    });
    if (provisioned.status !== 'ready') throw new Error('provision failed');
    const lease = await new LeaseManager({ store: storeA }).acquire({
      resourceId: provisioned.resource.id,
      holder: RUN_A,
      ttlMs: 60_000
    });
    if ('refused' in lease) throw new Error(lease.refused);
    const invocationId = newEntityId();
    const action = activateAction();
    const base = {
      authorityDomain: 'keeco.run',
      nodeId: provisioned.resource.nodeId,
      invocationId,
      runId: RUN_A.runId,
      resourceId: provisioned.resource.id,
      leaseId: lease.id
    };
    const digest = actionArgsDigest(action);
    const [fromA, fromB] = await Promise.all([
      storeA.enqueueOperation({
        operationId: newEntityId(),
        ...base,
        argsDigest: digest,
        kind: 'action',
        deadlineAt: new Date(Date.now() + 60_000),
        now: new Date()
      }),
      storeB.enqueueOperation({
        operationId: newEntityId(),
        ...base,
        argsDigest: digest,
        kind: 'action',
        deadlineAt: new Date(Date.now() + 60_000),
        now: new Date()
      })
    ]);
    expect(new Set([fromA.outcome, fromB.outcome])).toEqual(new Set(['accepted', 'duplicate']));
    const rows = await storeA.listOperations({ resourceId: provisioned.resource.id });
    expect(rows).toHaveLength(1);
  });

  it('claims serialize across pools: an operation is dispatched by exactly one process', async () => {
    const resources = new ResourceManager({ store: storeA, provider });
    const spec = makeSpec();
    const provisioned = await resources.provision({
      scope: testScope(),
      ownerSubjectId: spec.nodeId,
      spec,
      exclusivityKey: null
    });
    if (provisioned.status !== 'ready') throw new Error('provision failed');
    const lease = await new LeaseManager({ store: storeA }).acquire({
      resourceId: provisioned.resource.id,
      holder: RUN_A,
      ttlMs: 60_000
    });
    if ('refused' in lease) throw new Error(lease.refused);
    const action = activateAction();
    await storeA.enqueueOperation({
      operationId: newEntityId(),
      authorityDomain: 'keeco.run',
      nodeId: provisioned.resource.nodeId,
      invocationId: newEntityId(),
      runId: RUN_A.runId,
      resourceId: provisioned.resource.id,
      leaseId: lease.id,
      argsDigest: actionArgsDigest(action),
      kind: 'action',
      deadlineAt: new Date(Date.now() + 60_000),
      now: new Date()
    });
    const [claimA, claimB] = await Promise.all([
      storeA.claimNextOperation(provisioned.resource.id, { workerId: 'a', now: new Date() }),
      storeB.claimNextOperation(provisioned.resource.id, { workerId: 'b', now: new Date() })
    ]);
    const outcomes = [claimA, claimB].map((claim) =>
      claim && 'operation' in claim ? 'dispatched' : 'other'
    );
    expect(outcomes.filter((outcome) => outcome === 'dispatched')).toHaveLength(1);
    const rows = await storeA.listOperations({ resourceId: provisioned.resource.id });
    expect(rows.filter((row) => row.state === 'dispatched')).toHaveLength(1);
  });

  it('a tombstone written by process B blocks dispatch by process A', async () => {
    const resources = new ResourceManager({ store: storeA, provider });
    const spec = makeSpec();
    const provisioned = await resources.provision({
      scope: testScope(),
      ownerSubjectId: spec.nodeId,
      spec,
      exclusivityKey: null
    });
    if (provisioned.status !== 'ready') throw new Error('provision failed');
    const lease = await new LeaseManager({ store: storeA }).acquire({
      resourceId: provisioned.resource.id,
      holder: RUN_A,
      ttlMs: 60_000
    });
    if ('refused' in lease) throw new Error(lease.refused);
    const action = activateAction();
    await storeA.enqueueOperation({
      operationId: newEntityId(),
      authorityDomain: 'keeco.run',
      nodeId: provisioned.resource.nodeId,
      invocationId: newEntityId(),
      runId: RUN_A.runId,
      resourceId: provisioned.resource.id,
      leaseId: lease.id,
      argsDigest: actionArgsDigest(action),
      kind: 'action',
      deadlineAt: new Date(Date.now() + 60_000),
      now: new Date()
    });
    // Process B writes the cancel tombstone (e.g. the user hit stop).
    await storeB.writeTombstone({
      tombstoneId: newEntityId(),
      leaseId: lease.id,
      resourceId: provisioned.resource.id,
      reason: 'stop:user_stop',
      now: new Date()
    });
    const claim = await storeA.claimNextOperation(provisioned.resource.id, {
      workerId: 'a',
      now: new Date()
    });
    expect(claim).toEqual({ stalled: 'tombstoned' });
  });

  it('survives a pool restart: rows live in the database, not the connection', async () => {
    const resources = new ResourceManager({ store: storeA, provider });
    const spec = makeSpec();
    const provisioned = await resources.provision({
      scope: testScope(),
      ownerSubjectId: spec.nodeId,
      spec,
      exclusivityKey: null
    });
    if (provisioned.status !== 'ready') throw new Error('provision failed');
    const fresh = new SqlInteractionStore(
      postgresEngine(await db.secondPool(), { detached: true })
    );
    const row = await fresh.getResource(provisioned.resource.id);
    expect(row?.status).toBe('ready');
    expect(row?.fence).toBe(0n);
  });

  it('lists resources owner-scoped, kind-filtered and closed-excluded (A11/§8.3)', async () => {
    const resources = new ResourceManager({ store: storeA, provider });
    const ownerA = newEntityId();
    const ownerB = newEntityId();
    const open = async (
      owner: string,
      overrides: Partial<Parameters<ResourceManager['provision']>[0]['spec']> = {}
    ) => {
      const spec = makeSpec(overrides);
      const result = await resources.provision({
        scope: testScope(),
        ownerSubjectId: owner,
        spec,
        exclusivityKey: null
      });
      if (result.status !== 'ready') throw new Error('provision failed');
      return result.resource;
    };

    const browserA = await open(ownerA);
    await open(ownerA, { kind: 'computer' });
    await open(ownerB);
    // A closed resource leaves the discovery face.
    const closed = await open(ownerA);
    await storeA.transitionResource(closed.id, closed.version, { status: 'closed' }, new Date());

    // Unfiltered: every row of the owner, never another account's.
    const listed = await storeA.listResourcesByOwner(ownerA);
    expect(listed.map((row) => row.id)).toContain(browserA.id);
    expect(listed.some((row) => row.ownerSubjectId !== ownerA)).toBe(false);
    expect((await storeA.listResourcesByOwner(ownerB)).map((row) => row.id)).toHaveLength(1);

    // The discovery status set (what the client port passes) drops closed rows.
    const discovery = await storeA.listResourcesByOwner(ownerA, {
      statuses: ['ready', 'active', 'draining']
    });
    expect(discovery.some((row) => row.id === closed.id)).toBe(false);
    expect(discovery.map((row) => row.id)).toContain(browserA.id);

    // Kind filter narrows without loosening scoping; newest first.
    const browsers = await storeA.listResourcesByOwner(ownerA, { kind: 'browser' });
    expect(browsers.map((row) => row.kind)).toEqual(['browser', 'browser']);
    expect(browsers.map((row) => row.id)).toContain(browserA.id);
    expect(browsers.some((row) => row.ownerSubjectId !== ownerA)).toBe(false);
    const stamps = listed.map((row) => Date.parse(row.createdAt));
    expect(stamps).toEqual([...stamps].sort((a, b) => b - a));

    // An explicit closed-status query still sees the closed row — the default
    // face excludes it, but history remains queryable for the owner.
    const closedOnly = await storeA.listResourcesByOwner(ownerA, { statuses: ['closed'] });
    expect(closedOnly.map((row) => row.id)).toEqual([closed.id]);
  });
});

describeInteractionPg('WP09 pg store: target annotations and file deliveries (0262)', () => {
  let db: InteractionPgDatabase;
  let storeA: SqlInteractionStore;
  let storeB: SqlInteractionStore;
  const provider = new DeterministicProvider();
  const OWNER = '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8293';

  beforeAll(async () => {
    db = await openInteractionPgDatabase();
    storeA = new SqlInteractionStore(postgresEngine(db.pool, { detached: true }));
    storeB = new SqlInteractionStore(postgresEngine(await db.secondPool(), { detached: true }));
  });

  afterAll(async () => {
    await db.close();
  });

  async function provisionedResource() {
    const spec = makeSpec();
    const result = await new ResourceManager({ store: storeA, provider }).provision({
      scope: testScope(),
      ownerSubjectId: OWNER,
      spec,
      exclusivityKey: null
    });
    if (result.status !== 'ready') throw new Error('provision failed');
    return result.resource;
  }

  it('records annotations idempotently by id and lists them owner-scoped, newest first', async () => {
    const resource = await provisionedResource();
    const annotationId = newEntityId();
    const first = await storeA.recordAnnotation({
      annotationId,
      resourceId: resource.id,
      ownerSubjectId: OWNER,
      targetRef: 'dom:btn-submit',
      observationId: newEntityId(),
      revision: 7,
      transformRevision: 5,
      note: '确认按钮',
      now: new Date('2026-10-15T01:00:00Z')
    });
    // A retried write with the SAME id is the same record — no duplicate row.
    const retried = await storeB.recordAnnotation({
      annotationId,
      resourceId: resource.id,
      ownerSubjectId: OWNER,
      targetRef: 'dom:btn-submit',
      observationId: first.observationId,
      revision: 7,
      transformRevision: 5,
      note: '确认按钮',
      now: new Date('2026-10-15T01:00:00Z')
    });
    expect(retried.id).toBe(first.id);

    await storeA.recordAnnotation({
      annotationId: newEntityId(),
      resourceId: resource.id,
      ownerSubjectId: OWNER,
      targetRef: 'dom:search',
      observationId: newEntityId(),
      revision: 7,
      transformRevision: null,
      note: '',
      now: new Date('2026-10-15T01:00:01Z')
    });

    const rows = await storeA.listAnnotations({ ownerSubjectId: OWNER, resourceId: resource.id });
    expect(rows.map((row) => row.targetRef)).toEqual(['dom:search', 'dom:btn-submit']);
    expect(rows[1]).toMatchObject({
      resourceId: resource.id,
      revision: 7,
      transformRevision: 5,
      note: '确认按钮'
    });
    expect(rows[0]!.transformRevision).toBeNull();

    // Owner scoping is a WHERE clause in the database, not caller discipline:
    // a foreign owner's listing never sees the marks, resource filter or not.
    expect(await storeA.listAnnotations({ ownerSubjectId: newEntityId() })).toEqual([]);
    expect(
      await storeA.listAnnotations({ ownerSubjectId: newEntityId(), resourceId: resource.id })
    ).toEqual([]);
    // Without the resource filter, the owner still sees both rows.
    expect(await storeA.listAnnotations({ ownerSubjectId: OWNER })).toHaveLength(2);
  });

  it('upserts deliveries per (call_id, attachment_id) and answers per call, owner-scoped', async () => {
    const resource = await provisionedResource();
    const base = {
      callId: 'call-pg-1',
      resourceId: resource.id,
      ownerSubjectId: OWNER
    };
    await storeA.recordDelivery({
      deliveryId: newEntityId(),
      ...base,
      attachmentId: 'att-dup',
      filename: 'draft.pdf',
      byteSize: 10,
      now: new Date('2026-10-15T01:00:00Z')
    });
    // The wrapper retries the SAME delivered file (same call + attachment):
    // the row is updated in place, never duplicated.
    const updated = await storeB.recordDelivery({
      deliveryId: newEntityId(),
      ...base,
      attachmentId: 'att-dup',
      filename: 'report-final.pdf',
      byteSize: 2048,
      now: new Date('2026-10-15T01:00:01Z')
    });
    expect(updated).toMatchObject({ filename: 'report-final.pdf', byteSize: 2048 });

    await storeA.recordDelivery({
      deliveryId: newEntityId(),
      ...base,
      attachmentId: 'att-other',
      filename: 'data.csv',
      byteSize: 128,
      now: new Date('2026-10-15T01:00:02Z')
    });

    // Per-call answer is ordered and complete.
    const perCall = await storeA.deliveriesForCall({ callId: 'call-pg-1', ownerSubjectId: OWNER });
    expect(perCall.map((row) => row.attachmentId)).toEqual(['att-dup', 'att-other']);
    expect(perCall[0]).toMatchObject({ filename: 'report-final.pdf', byteSize: 2048 });

    // A foreign owner learns nothing about the call — the owner filter is in SQL.
    expect(
      await storeB.deliveriesForCall({ callId: 'call-pg-1', ownerSubjectId: newEntityId() })
    ).toEqual([]);

    // The listing face stays newest-first and resource-scoped.
    const listed = await storeA.listDeliveries({ ownerSubjectId: OWNER, resourceId: resource.id });
    expect(listed.map((row) => row.filename)).toEqual(['data.csv', 'report-final.pdf']);
  });
});

describeInteractionPg('Browser Use ④-2 pg store: session ↔ resource association (0265)', () => {
  let db: InteractionPgDatabase;
  let storeA: SqlInteractionStore;
  let storeB: SqlInteractionStore;
  const provider = new DeterministicProvider();
  const OWNER = '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8293';

  beforeAll(async () => {
    db = await openInteractionPgDatabase();
    storeA = new SqlInteractionStore(postgresEngine(db.pool, { detached: true }));
    storeB = new SqlInteractionStore(postgresEngine(await db.secondPool(), { detached: true }));
  });

  afterAll(async () => {
    await db.close();
  });

  async function provisionedResource() {
    const spec = makeSpec();
    const result = await new ResourceManager({ store: storeA, provider }).provision({
      scope: testScope(),
      ownerSubjectId: OWNER,
      spec,
      exclusivityKey: null
    });
    if (result.status !== 'ready') throw new Error('provision failed');
    return result.resource;
  }

  it('associates durably: B sees A’s write; a replayed open keeps the FIRST timestamp', async () => {
    const resource = await provisionedResource();
    await storeA.associateSessionResource({
      sessionId: 'sess-pg-1',
      resourceId: resource.id,
      ownerSubjectId: OWNER,
      now: new Date('2026-10-16T01:00:00Z')
    });
    // The association is a row in the database, visible to an independent
    // pool — the pane survives an API restart and cross-process opens.
    const seen = await storeB.listSessionResources({
      ownerSubjectId: OWNER,
      sessionId: 'sess-pg-1'
    });
    expect(seen.map((row) => row.id)).toEqual([resource.id]);

    // A retried browser.open (different process, later clock) is ON CONFLICT
    // DO NOTHING — the first association timestamp survives verbatim.
    await storeB.associateSessionResource({
      sessionId: 'sess-pg-1',
      resourceId: resource.id,
      ownerSubjectId: OWNER,
      now: new Date('2026-10-16T02:00:00Z')
    });
    const links = await db.pool.query(
      'SELECT associated_at FROM interaction_session_resources WHERE session_id = $1 AND resource_id = $2',
      ['sess-pg-1', resource.id]
    );
    expect(links.rowCount).toBe(1);
    expect(new Date(links.rows[0]!.associated_at).toISOString()).toBe('2026-10-16T01:00:00.000Z');
  });

  it('lists the session face newest-association-first, owner-scoped in SQL', async () => {
    const first = await provisionedResource();
    const second = await provisionedResource();
    const SESSION = 'sess-pg-2';
    await storeA.associateSessionResource({
      sessionId: SESSION,
      resourceId: first.id,
      ownerSubjectId: OWNER,
      now: new Date('2026-10-16T01:00:00Z')
    });
    await storeB.associateSessionResource({
      sessionId: SESSION,
      resourceId: second.id,
      ownerSubjectId: OWNER,
      now: new Date('2026-10-16T01:00:05Z')
    });

    expect(
      (await storeA.listSessionResources({ ownerSubjectId: OWNER, sessionId: SESSION })).map(
        (row) => row.id
      )
    ).toEqual([second.id, first.id]);

    // Owner scoping is a JOIN clause, not caller discipline: a foreign owner
    // reading the SAME session id gets nothing — no existence leak.
    expect(
      await storeB.listSessionResources({ ownerSubjectId: newEntityId(), sessionId: SESSION })
    ).toEqual([]);
    // Another session of the same owner lists only its own links.
    expect(
      await storeA.listSessionResources({ ownerSubjectId: OWNER, sessionId: 'sess-pg-3' })
    ).toEqual([]);
  });

  it('enforces the resource foreign key: associations only name real resources', async () => {
    await expect(
      storeA.associateSessionResource({
        sessionId: 'sess-pg-4',
        resourceId: newEntityId(),
        ownerSubjectId: OWNER,
        now: new Date()
      })
    ).rejects.toThrow();
  });
});
