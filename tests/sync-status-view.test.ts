import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyIdentitySqliteMigrations } from '@keeco/identity/portable';
import { SqliteDatabase } from '@keeco/storage';
import {
  openSqliteHandoffStore,
  type SqlHandoffStore,
  openSqliteSyncStateStore,
  type SqlSyncStateStore,
  SyncStatusViewer,
  cursorFor,
  type HandoffRecord,
  type SyncScope
} from '@keeco/session';

/**
 * EC-05 read-only cross-host status view (source only; executed by A05 in the
 * isolated gate). The view must present durable sync state without ever
 * mutating it or widening one principal's binding to another's rows.
 */

const scope: SyncScope = {
  tenantId: 't1',
  principal: { type: 'user', id: 'u1' },
  resourceKind: 'session',
  resourceId: ''
};

const NOW = new Date('2026-10-17T00:00:00.000Z');

let dir: string;
let db: SqliteDatabase;
let state: SqlSyncStateStore;
let handoff: SqlHandoffStore;
let viewer: SyncStatusViewer;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'keeco-sync-status-'));
  db = await SqliteDatabase.open(join(dir, 'status.db'));
  await applyIdentitySqliteMigrations(db);
  state = await openSqliteSyncStateStore(db);
  handoff = await openSqliteHandoffStore(db);
  viewer = new SyncStatusViewer({ state, handoff, now: () => NOW });
});

afterAll(async () => {
  await db.close();
  await rm(dir, { recursive: true, force: true });
});

describe('SyncStatusViewer', () => {
  it('flags a cursor committed under an older authorization generation as stale', async () => {
    const bound = cursorFor(
      { ...scope, resourceId: 's1' },
      { generation: '0', projection: 'session-v1' },
      '100',
      '100|s1',
      undefined,
      100
    );
    await state.commitCursor({ ...scope, resourceId: 's1' }, 'cp-sessions', null, bound, NOW);
    await state.bumpAuthorization('t1', NOW);
    await state.saveIntent('t1', {
      requestKey: 'r-old',
      digest: 'sha256:old',
      resourceKind: 'session',
      resourceId: 's1',
      operation: 'upsert',
      payload: { title: 'draft' },
      createdAt: NOW.toISOString(),
      authorizationGeneration: '0'
    });
    await state.saveIntent('t1', {
      requestKey: 'r-new',
      digest: 'sha256:new',
      resourceKind: 'session',
      resourceId: 's2',
      operation: 'upsert',
      payload: { title: 'other' },
      createdAt: NOW.toISOString(),
      authorizationGeneration: '1'
    });

    const view = await viewer.describe({
      scope,
      checkpoints: [{ id: 'cp-sessions', resourceId: 's1', lastSeen: NOW }]
    });
    expect(view.authorizationGeneration).toBe('1');
    expect(view.checkpoints).toHaveLength(1);
    expect(view.checkpoints[0]).toMatchObject({
      checkpointId: 'cp-sessions',
      hasCursor: true,
      cursorAuthorizationGeneration: '0',
      watermark: '100',
      stale: true,
      undecodable: false
    });
    // Only the named resource is surfaced; the tenant-wide queue count still
    // reports both open intents without attributing them to this principal.
    expect(view.pendingIntents.map((intent) => intent.requestKey)).toEqual(['r-old']);
    expect(view.pendingIntents[0]?.superseded).toBe(true);
    expect(view.queues).toMatchObject({ pendingIntents: 2, tombstones: 0 });
  });

  it('never surfaces another principal’s cursor for the same checkpoint id', async () => {
    const theirScope: SyncScope = {
      ...scope,
      principal: { type: 'user', id: 'u2' },
      resourceId: 's2'
    };
    const bound = cursorFor(
      theirScope,
      { generation: '1', projection: 'session-v1' },
      '500',
      '500|s2',
      undefined,
      500
    );
    await state.commitCursor(theirScope, 'cp-sessions', null, bound, NOW);

    const view = await viewer.describe({
      scope,
      checkpoints: [{ id: 'cp-sessions', resourceId: 's2' }]
    });
    expect(view.checkpoints[0]).toMatchObject({ hasCursor: false, watermark: null });
  });

  it('reports a corrupt cursor as needing a rebuild instead of throwing', async () => {
    await state.commitCursor(
      { ...scope, resourceId: 's3' },
      'cp-broken',
      null,
      'not-a-cursor',
      NOW
    );
    const view = await viewer.describe({
      scope,
      checkpoints: [{ id: 'cp-broken', resourceId: 's3' }]
    });
    expect(view.checkpoints[0]).toMatchObject({
      hasCursor: true,
      undecodable: true,
      stale: true,
      cursorAuthorizationGeneration: null
    });
  });

  it('marks a checkpoint older than tombstone retention as expired (S06)', async () => {
    const old = new Date(NOW.getTime() - 91 * 24 * 60 * 60 * 1000);
    const bound = cursorFor(
      { ...scope, resourceId: 's5' },
      { generation: '1', projection: 'session-v1' },
      '700',
      '700|s5',
      undefined,
      700
    );
    await state.commitCursor({ ...scope, resourceId: 's5' }, 'cp-old', null, bound, old);
    const view = await viewer.describe({
      scope,
      checkpoints: [{ id: 'cp-old', resourceId: 's5' }]
    });
    expect(view.checkpoints[0]).toMatchObject({
      hasCursor: true,
      // The stream itself is still bound to the current generation; only the
      // retention window has passed, which the next pull turns into a rebuild.
      stale: false,
      expired: true,
      lastCommittedAt: old.toISOString()
    });
  });

  it('separates expired tombstones from live ones and never deletes either', async () => {
    await state.recordTombstone({
      tenantId: 't1',
      resourceKind: 'session',
      resourceId: 's4',
      version: 'r9',
      deletedAt: '2026-06-01T00:00:00.000Z',
      expiresAt: '2026-08-30T00:00:00.000Z'
    });
    await state.recordTombstone({
      tenantId: 't1',
      resourceKind: 'session',
      resourceId: 's5',
      version: 'r2',
      deletedAt: '2026-10-01T00:00:00.000Z',
      expiresAt: '2026-12-30T00:00:00.000Z'
    });
    const view = await viewer.describe({
      scope,
      checkpoints: [
        { id: 'cp-4', resourceId: 's4' },
        { id: 'cp-5', resourceId: 's5' }
      ]
    });
    expect(view.tombstones.map((entry) => [entry.resourceId, entry.expired])).toEqual([
      ['s4', true],
      ['s5', false]
    ]);
    expect(view.tombstones).toHaveLength(2);
  });

  it('shows the offline window from the last pull time', async () => {
    const lastSeen = new Date(NOW.getTime() - 10 * 24 * 60 * 60 * 1000);
    const view = await viewer.describe({
      scope,
      checkpoints: [{ id: 'cp-offline', resourceId: 's6', lastSeen }]
    });
    expect(view.checkpoints[0]?.offlineWindow).toEqual({
      open: true,
      expiresAt: new Date(lastSeen.getTime() + view.offlineWindowMs).toISOString()
    });
    expect(view.offlineWindowMs).toBe(30 * 24 * 60 * 60 * 1000);
    expect(view.tombstoneTtlMs).toBe(90 * 24 * 60 * 60 * 1000);
  });

  it('exposes handoff chains read-only and marks a superseded one fail-closed', async () => {
    const record: HandoffRecord = {
      transferId: 'x1',
      tenantId: 't1',
      resourceKind: 'session',
      resourceId: 's7',
      source: { nodeId: 'device-a', epoch: 1 },
      target: { nodeId: 'device-b', epoch: 2 },
      epoch: 2,
      phase: 'completed',
      revision: 7,
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
      freezingSince: null,
      finalCursor: 'cursor-a',
      finalRevision: 9,
      manifest: null,
      snapshotDigest: 'sha256:snap',
      prepared: null,
      sealed: null,
      activation: null,
      aborted: null,
      supersededBy: 'x2'
    };
    await handoff.create(record);
    const view = await viewer.describe({
      scope,
      checkpoints: [],
      handoffs: [{ resourceKind: 'session', resourceId: 's7' }]
    });
    expect(view.handoffs).toHaveLength(1);
    expect(view.handoffs[0]).toMatchObject({
      transferId: 'x1',
      phase: 'completed',
      epoch: 2,
      revision: 7,
      supersededBy: 'x2',
      failClosed: true,
      finalCursor: 'cursor-a'
    });
    // Read-only: the record in the ledger is unchanged.
    expect((await handoff.read('x1'))?.revision).toBe(7);
  });
});
