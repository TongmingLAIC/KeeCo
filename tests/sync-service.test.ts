import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyIdentitySqliteMigrations } from '@keeco/identity/portable';
import { SqliteDatabase } from '@keeco/storage';
import {
  openSqliteHandoffStore,
  openSqliteSyncStateStore,
  SyncService,
  buildManifest,
  cursorFor,
  type SyncDomainPort,
  type SyncIncrementalPage,
  type SyncPageRequest,
  type SyncScope,
  type SyncSnapshotPage
} from '@keeco/session';

/**
 * EC-05 host facade (source only; executed by A05 in the isolated gate).
 * The facade must expose exactly what a route needs and nothing that lets the
 * transport interpret cursors or hold authority state itself.
 */

const scope: SyncScope = {
  tenantId: 't1',
  principal: { type: 'user', id: 'u1' },
  resourceKind: 'session',
  resourceId: ''
};

class FakeDomain implements SyncDomainPort<{ id: string }> {
  readonly projectionGeneration = 'p1';

  snapshot(
    _scope: SyncScope,
    _request: SyncPageRequest
  ): Promise<SyncSnapshotPage<{ id: string }>> {
    return Promise.resolve({
      snapshotId: 'snap-1',
      items: [{ id: 'a' }],
      nextCursor: null,
      position: '100|a',
      highWater: { value: '100', committedAt: '', ordinal: 100 }
    });
  }

  incremental(): Promise<SyncIncrementalPage<{ id: string }>> {
    return Promise.resolve({
      changes: [
        { kind: 'upsert', resourceId: 'a', version: 'r1', digest: null, item: { id: 'a' } }
      ],
      // The change is committed AFTER the baseline (watermark 100): a page
      // that carries a change must advance its cursor, otherwise a commit
      // replay is byte-indistinguishable from the first commit and the CAS
      // contract (`commitCursor` compares the exact opaque string) cannot
      // tell them apart.
      nextCursor: cursorFor(
        scope,
        { generation: '0', projection: 'p1' },
        '101',
        '101|a',
        undefined,
        101
      ),
      hasMore: false,
      highWater: { value: '101', committedAt: '', ordinal: 101 }
    });
  }

  highWater(): Promise<{ value: string; committedAt: string; ordinal: number }> {
    return Promise.resolve({ value: '100', committedAt: '', ordinal: 100 });
  }
}

let dir: string;
let db: SqliteDatabase;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'keeco-sync-service-'));
  db = await SqliteDatabase.open(join(dir, 'service.db'));
  await applyIdentitySqliteMigrations(db);
});

afterAll(async () => {
  await db.close();
  await rm(dir, { recursive: true, force: true });
});

const service = async (): Promise<SyncService> => {
  const state = await openSqliteSyncStateStore(db);
  const handoff = await openSqliteHandoffStore(db);
  return new SyncService({
    state,
    handoff,
    domains: { session: new FakeDomain() },
    now: () => new Date('2026-10-17T00:00:00.000Z')
  });
};

describe('SyncService', () => {
  it('reports a checkpoint without a baseline and then serves incremental pages', async () => {
    const sync = await service();
    const before = await sync.status(scope, 'cp');
    expect(before.hasCursor).toBe(false);
    expect(before.authorizationGeneration).toBe('0');

    const first = await sync.snapshotPage<{ id: string }>(scope, null);
    expect(first.complete).toBe(true);
    expect(first.cursor).not.toBeNull();
    expect(await sync.commitBaseline(scope, 'cp', first.cursor!)).toBe('committed');

    const applied: string[] = [];
    const pulled = await sync.pull<{ id: string }>(scope, 'cp', async (changes) => {
      for (const change of changes) applied.push(change.resourceId);
    });
    expect(pulled.outcome).toBe('applied');
    expect(applied).toEqual(['a']);
    expect((await sync.status(scope, 'cp')).hasCursor).toBe(true);
  });

  it('serves pages and commits through the same facade the transport holds (A01 §9.2)', async () => {
    const sync = await service();
    // Own checkpoint: the sqlite file is shared across this file's tests, so
    // reusing 'cp' would compare against the previous test's committed cursor.
    const checkpointId = 'cp-facade';
    const first = await sync.snapshotPage<{ id: string }>(scope, null);
    expect(await sync.commitBaseline(scope, checkpointId, first.cursor!)).toBe('committed');

    const { page, stored } = await sync.incrementalPage<{ id: string }>(scope, checkpointId);
    // The stored bytes are the exact CAS expectation; no second engine instance
    // may own the same checkpoint.
    expect(stored).toBe(first.cursor);
    expect(page.changes.map((change) => change.resourceId)).toEqual(['a']);
    expect(await sync.commit(scope, checkpointId, stored, page.nextCursor!)).toBe('committed');
    // Replaying the same expectation is stale, never a second application.
    expect(await sync.commit(scope, checkpointId, stored, page.nextCursor!)).toBe('stale');
  });

  it('refuses a resource kind with no registered domain', async () => {
    const sync = await service();
    await expect(sync.snapshotPage({ ...scope, resourceKind: 'document' }, null)).rejects.toThrow(
      /No sync domain registered/
    );
  });

  it('runs a full handoff through the facade and inspects a restored host', async () => {
    const sync = await service();
    await sync.requestHandoff({
      transferId: 'facade',
      tenantId: 't1',
      resourceKind: 'session',
      resourceId: 's-facade',
      source: { nodeId: 'A', epoch: 0 },
      target: { nodeId: 'B', epoch: 0 }
    });
    await sync.validateHandoff('facade');
    await sync.freezeHandoff('facade');
    await sync.snapshotReady('facade', {
      finalCursor: null,
      finalRevision: 1,
      manifest: buildManifest({ entries: [], governance: { policyRevision: 1, source: 'owner' } })
    });
    await sync.prepareHandoff('facade');
    const { proof } = await sync.sealHandoff('facade');
    expect((await sync.handoffProof('facade')).digest).toBe(proof.digest);
    expect((await sync.activateHandoff('facade', proof)).phase).toBe('target-active');
    expect((await sync.completeHandoff('facade')).phase).toBe('completed');
    expect((await sync.inspectRestore('t1', 'session', 's-facade')).mode).toBe('read-only');
  });

  it('does not let an unsealed transfer report a freeze takeover', async () => {
    const sync = await service();
    await sync.requestHandoff({
      transferId: 'timeout',
      tenantId: 't1',
      resourceKind: 'session',
      resourceId: 's-timeout',
      source: { nodeId: 'A', epoch: 0 },
      target: { nodeId: 'B', epoch: 0 }
    });
    await sync.validateHandoff('timeout');
    await sync.freezeHandoff('timeout');
    const status = await sync.freezeTimeout('timeout', 0);
    expect(status.timedOut).toBe(true);
    expect(status.takeover).toBe(false);
  });
});
