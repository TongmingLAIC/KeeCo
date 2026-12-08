import { afterAll, beforeAll, expect, it } from 'vitest';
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
import { makeSpec, testScope } from './helpers/fixtures.js';

/**
 * WP12 step 4 — backup/restore keeps the interaction truth. A logical
 * backup → wipe → restore of every interaction table must preserve exactly
 * the facts recovery and exclusivity lean on:
 *
 *  - a cancel tombstone keeps blocking the control epoch it killed, and no
 *    restored row resurrects an OLD fence (§9.4: a lease granted at a higher
 *    fence is fresh work — the restore must not rewind that);
 *  - the operation queue (its sequence) survives: FIFO serving is unchanged
 *    and post-restore enqueues append, never slot in ahead;
 *  - an operation left `executing` by a dead process settles as unknown with
 *    no journal to consult — preserved, never re-dispatched, and a replayed
 *    invocation dedupes onto the same row;
 *  - attachment references (annotations/deliveries) survive byte-identically
 *    and stay idempotent — a replayed delivery must not double-count;
 *  - the launch spec (the DB side of the browser profile), resource events
 *    and the session ↔ resource association survive byte-identically and
 *    idempotently.
 *
 * The node journal (WP10 FileNodeJournal) is filesystem state outside a
 * database restore — its reconciliation semantics are proven by the remote
 * suites; this suite proves the journal-miss half (§9.3 crash window) with
 * the in-process deployment's honest truth: queryReceipt is null.
 */
describeInteractionPg('WP12 step 4 pg: backup/restore keeps interaction truth', () => {
  let db: InteractionPgDatabase;
  let store: SqlInteractionStore;
  const provider = new DeterministicProvider();
  const ACCOUNT = newEntityId();
  const NODE = newEntityId();
  const DOMAIN = 'wp12-restore-test';

  /** Every interaction table, in FK-safe backup/restore order. */
  const TABLES = [
    'interaction_resources',
    'interaction_activations',
    'interaction_leases',
    'interaction_operation_bindings',
    'interaction_cancel_tombstones',
    'interaction_resource_events',
    'interaction_target_annotations',
    'interaction_deliveries',
    'interaction_session_resources'
  ] as const;

  /**
   * Logical backup → wipe → restore, behaving the way a real pg_dump restore
   * does: table contents AND the operation queue sequence come back at their
   * saved state. A naive copy that forgets the sequence would rewind queue
   * positions — the FIFO test below exists to catch exactly that accident.
   */
  async function backupAndRestore() {
    const seq = await db.pool.query<{ last_value: string; is_called: boolean }>(
      'SELECT last_value, is_called FROM interaction_operation_queue_seq'
    );
    for (const table of TABLES)
      await db.pool.query(`CREATE TABLE "${table}__bak" AS SELECT * FROM "${table}"`);
    await db.pool.query(`TRUNCATE ${TABLES.map((table) => `"${table}"`).join(', ')}`);
    for (const table of TABLES)
      await db.pool.query(`INSERT INTO "${table}" SELECT * FROM "${table}__bak"`);
    for (const table of TABLES) await db.pool.query(`DROP TABLE "${table}__bak"`);
    await db.pool.query('SELECT setval($1::regclass, $2, $3)', [
      'interaction_operation_queue_seq',
      Number(seq.rows[0]!.last_value),
      seq.rows[0]!.is_called
    ]);
  }

  async function provision() {
    const resources = new ResourceManager({ store, provider });
    const result = await resources.provision({
      scope: testScope(),
      ownerSubjectId: ACCOUNT,
      spec: makeSpec({ nodeId: NODE }),
      exclusivityKey: null
    });
    if (result.status !== 'ready') throw new Error('provision failed');
    return result.resource;
  }

  const runHolder = () => ({ kind: 'run' as const, runId: newEntityId() });

  const enqueue = (resourceId: string, leaseId: string, invocationId: string, now: Date) =>
    store.enqueueOperation({
      operationId: newEntityId(),
      authorityDomain: DOMAIN,
      nodeId: NODE,
      invocationId,
      runId: newEntityId(),
      resourceId,
      leaseId,
      argsDigest: `sha256:${invocationId}`,
      kind: 'action',
      deadlineAt: new Date(now.getTime() + 60_000),
      now
    });

  beforeAll(async () => {
    db = await openInteractionPgDatabase();
    store = new SqlInteractionStore(postgresEngine(db.pool, { detached: true }));
  });

  afterAll(async () => {
    await db.close();
  });

  it('a restored cancel tombstone still blocks its epoch; no restored row resurrects an old fence', async () => {
    const now = new Date();
    const resource = await provision();
    const leases = new LeaseManager({ store });
    const first = await leases.acquire({
      resourceId: resource.id,
      holder: runHolder(),
      ttlMs: 60_000
    });
    if ('refused' in first) throw new Error(first.refused);
    const killedFence = first.fence;
    if ((await enqueue(resource.id, first.id, newEntityId(), now)).outcome !== 'accepted')
      throw new Error('seed enqueue failed');

    // The stop: a resource-scoped stone bumps the fence in the same
    // transaction and records the pre-bump epoch as the one it killed.
    const stone = await store.writeTombstone({
      tombstoneId: newEntityId(),
      resourceId: resource.id,
      reason: 'user_stop',
      now
    });
    const afterStop = await store.getResource(resource.id);
    expect(afterStop!.fence).toBeGreaterThan(killedFence);
    expect(stone.resourceFence).toBe(killedFence);

    await backupAndRestore();

    // The stone row itself survived, killed epoch intact.
    const stones = await store.listTombstones({ resourceId: resource.id });
    expect(stones.some((row) => row.id === stone.id && row.resourceFence === killedFence)).toBe(
      true
    );
    // A NEW invocation under the killed lease is blocked by the bumped fence
    // (the store's freshness pre-check fires before the epoch lookup — both
    // are the killed epoch refusing to serve).
    const blocked = await enqueue(resource.id, first.id, newEntityId(), new Date());
    expect(blocked).toMatchObject({ outcome: 'refused', reason: 'fence-stale' });
    // The fence did not resurrect: the resource still sits above the killed
    // epoch, so the next grant is a fresh epoch the stone cannot touch.
    const restored = await store.getResource(resource.id);
    expect(restored!.fence).toBe(afterStop!.fence);
    await store.revokeLease({ leaseId: first.id, reason: 'user_stop', now: new Date() });
    const fresh = await leases.acquire({
      resourceId: resource.id,
      holder: runHolder(),
      ttlMs: 60_000
    });
    if ('refused' in fresh) throw new Error(fresh.refused);
    expect(fresh.fence).toBeGreaterThan(killedFence);
    expect((await enqueue(resource.id, fresh.id, newEntityId(), new Date())).outcome).toBe(
      'accepted'
    );
  });

  it('the operation queue survives restore: FIFO serving is unchanged and new enqueues append', async () => {
    const now = new Date();
    const resource = await provision();
    const leases = new LeaseManager({ store });
    const lease = await leases.acquire({
      resourceId: resource.id,
      holder: runHolder(),
      ttlMs: 120_000
    });
    if ('refused' in lease) throw new Error(lease.refused);
    const seeded: string[] = [];
    for (const invocationId of [newEntityId(), newEntityId()]) {
      const outcome = await enqueue(resource.id, lease.id, invocationId, now);
      if (outcome.outcome !== 'accepted') throw new Error('seed enqueue failed');
      seeded.push(outcome.operation.id);
    }

    await backupAndRestore();

    const claimFirst = await store.claimNextOperation(resource.id, {
      workerId: 'restore-test',
      now: new Date()
    });
    if (!claimFirst || 'stalled' in claimFirst) throw new Error('first claim failed');
    expect(claimFirst.operation.id).toBe(seeded[0]);
    const appended = await enqueue(resource.id, lease.id, newEntityId(), new Date());
    if (appended.outcome !== 'accepted') throw new Error('post-restore enqueue failed');
    const claimSecond = await store.claimNextOperation(resource.id, {
      workerId: 'restore-test',
      now: new Date()
    });
    if (!claimSecond || 'stalled' in claimSecond) throw new Error('second claim failed');
    expect(claimSecond.operation.id).toBe(seeded[1]);
    const claimThird = await store.claimNextOperation(resource.id, {
      workerId: 'restore-test',
      now: new Date()
    });
    if (!claimThird || 'stalled' in claimThird) throw new Error('third claim failed');
    expect(claimThird.operation.id).toBe(appended.operation.id);
  });

  it('annotation and delivery rows survive byte-identically and stay idempotent', async () => {
    const now = new Date();
    const resource = await provision();
    const annotation = await store.recordAnnotation({
      annotationId: newEntityId(),
      resourceId: resource.id,
      ownerSubjectId: ACCOUNT,
      targetRef: 'dom:btn-submit',
      observationId: newEntityId(),
      revision: 3,
      transformRevision: null,
      note: 'backup-restore note',
      now
    });
    const callId = newEntityId();
    const delivery = await store.recordDelivery({
      deliveryId: newEntityId(),
      callId,
      resourceId: resource.id,
      ownerSubjectId: ACCOUNT,
      attachmentId: newEntityId(),
      filename: 'report.csv',
      byteSize: 12,
      now
    });
    // Pre-restore idempotency baseline: the (callId, attachmentId) pair counts once.
    await store.recordDelivery({ ...delivery, deliveryId: newEntityId(), now: new Date() });
    expect(await store.deliveriesForCall({ callId, ownerSubjectId: ACCOUNT })).toHaveLength(1);

    await backupAndRestore();

    const annotations = await store.listAnnotations({ ownerSubjectId: ACCOUNT });
    expect(annotations.find((row) => row.id === annotation.id)).toEqual(annotation);
    // Post-restore replay: the restored UNIQUE pair still refuses to double-count.
    await store.recordDelivery({ ...delivery, deliveryId: newEntityId(), now: new Date() });
    const deliveries = await store.deliveriesForCall({ callId, ownerSubjectId: ACCOUNT });
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.id).toBe(delivery.id);
  });

  it('the launch spec, resource events and session association survive restore byte-identically and idempotently', async () => {
    const now = new Date();
    const resource = await provision();
    const specBefore = resource.launchSpec;
    const event = await store.appendResourceEvent(
      resource.id,
      { type: 'resource.opened', payload: { by: 'backup-restore' } },
      now
    );
    const sessionId = newEntityId();
    await store.associateSessionResource({
      sessionId,
      resourceId: resource.id,
      ownerSubjectId: ACCOUNT,
      now
    });

    await backupAndRestore();

    const restored = await store.getResource(resource.id);
    expect(restored!.launchSpec).toEqual(specBefore);
    const events = await store.listResourceEvents(resource.id);
    expect(events.some((row) => row.seq === event.seq && row.type === event.type)).toBe(true);
    expect(
      (await store.listSessionResources({ ownerSubjectId: ACCOUNT, sessionId })).map(
        (row) => row.id
      )
    ).toEqual([resource.id]);
    // Idempotent re-association keeps the FIRST timestamp (0265 semantics).
    const linkRow = (
      await db.pool.query<{ n: string; ts: Date }>(
        'SELECT COUNT(*)::text AS n, MAX(associated_at) AS ts FROM interaction_session_resources WHERE session_id=$1',
        [sessionId]
      )
    ).rows[0]!;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await store.associateSessionResource({
      sessionId,
      resourceId: resource.id,
      ownerSubjectId: ACCOUNT,
      now: new Date()
    });
    const afterRelink = (
      await db.pool.query<{ n: string; ts: Date }>(
        'SELECT COUNT(*)::text AS n, MAX(associated_at) AS ts FROM interaction_session_resources WHERE session_id=$1',
        [sessionId]
      )
    ).rows[0]!;
    expect(afterRelink.n).toBe('1');
    expect(new Date(afterRelink.ts).getTime()).toBe(new Date(linkRow.ts).getTime());
  });

  // Declared LAST: its boot-recovery scan expires every active lease in the
  // schema — the same global truth a real boot sweep reads.
  it('an executing operation from a dead process settles unknown across restore — never re-dispatched, dedupe intact (no journal)', async () => {
    const now = new Date();
    const resource = await provision();
    const leases = new LeaseManager({ store });
    const lease = await leases.acquire({
      resourceId: resource.id,
      holder: runHolder(),
      ttlMs: 60_000
    });
    if ('refused' in lease) throw new Error(lease.refused);
    const invocationId = newEntityId();
    const enqueued = await enqueue(resource.id, lease.id, invocationId, now);
    if (enqueued.outcome !== 'accepted') throw new Error('enqueue failed');
    const claimed = await store.claimNextOperation(resource.id, {
      workerId: 'restore-test',
      now
    });
    if (!claimed || 'stalled' in claimed) throw new Error('claim failed');
    expect(claimed.operation.id).toBe(enqueued.operation.id);
    expect(await store.markExecuting(enqueued.operation.id, now)).toBe(true);

    await backupAndRestore();

    // Boot recovery with the in-process truth: no persistent journal, so the
    // executing row is undeterminable — preserved as unknown, never retried.
    const recovery = new RecoveryService({ store, journal: { queryReceipt: async () => null } });
    const report = await recovery.scan(new Date(now.getTime() + 120_000));
    expect(report.expiredLeases).toContain(lease.id);
    expect(report.unknownOperations).toEqual([
      { operationId: enqueued.operation.id, reason: 'receipt-lost-after-input' }
    ]);
    const unknown = await store.getOperation(enqueued.operation.id);
    expect(unknown!.state).toBe('unknown');
    // A replayed invocation dedupes onto the SAME row — no second execution.
    const replay = await enqueue(resource.id, lease.id, invocationId, new Date());
    if (replay.outcome !== 'duplicate') throw new Error('replay did not dedupe');
    expect(replay.operation.id).toBe(enqueued.operation.id);
    expect(replay.operation.state).toBe('unknown');
    expect(
      await store.claimNextOperation(resource.id, { workerId: 'restore-test', now: new Date() })
    ).toBe(null);
  });
});
