import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyIdentitySqliteMigrations } from '@keeco/identity/portable';
import { SqliteDatabase } from '@keeco/storage';
import {
  AuthorityHandoffCoordinator,
  openSqliteHandoffStore,
  type SqlHandoffStore,
  openSqliteSyncStateStore,
  type SqlSyncStateStore,
  buildManifest,
  cursorFor,
  type HandoffRecord,
  type SyncScope
} from '@keeco/session';

/**
 * S26: a plugin restart (or a duplicate "prepare" receipt) must not create a
 * second writable registry. Cursors, pending intents, tombstones and handoff
 * chains are read back from the one durable owner; the restarted plugin only
 * re-attaches to them. Source only; executed by A05 in the isolated gate.
 */

const scope: SyncScope = {
  tenantId: 't1',
  principal: { type: 'user', id: 'u1' },
  resourceKind: 'session',
  resourceId: 's1'
};

const NOW = new Date('2026-10-17T00:00:00.000Z');

let dir: string;
let db: SqliteDatabase;
let state: SqlSyncStateStore;
let handoff: SqlHandoffStore;

const open = async (): Promise<void> => {
  const next = await SqliteDatabase.open(join(dir, 'restart.db'));
  await applyIdentitySqliteMigrations(next);
  state = await openSqliteSyncStateStore(next);
  handoff = await openSqliteHandoffStore(next);
  db = next;
};

const handoffRecord = (transferId: string): HandoffRecord => ({
  transferId,
  tenantId: 't1',
  resourceKind: 'session',
  resourceId: 's1',
  source: { nodeId: 'device-a', epoch: 1 },
  target: { nodeId: 'device-b', epoch: 2 },
  epoch: 2,
  phase: 'requested',
  revision: 1,
  createdAt: NOW.toISOString(),
  updatedAt: NOW.toISOString(),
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

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'keeco-sync-restart-'));
  await open();
});

afterAll(async () => {
  await db.close();
  await rm(dir, { recursive: true, force: true });
});

describe('S26 sync state survives a plugin restart', () => {
  it('re-attaches to the same durable cursor, intent, tombstone and handoff chain', async () => {
    const bound = cursorFor(scope, { generation: '0', projection: 'session-v1' }, '100', '100|s1');
    expect(await state.commitCursor(scope, 'cp', null, bound, NOW)).toBe('committed');
    expect(
      await state.saveIntent('t1', {
        requestKey: 'r1',
        digest: 'sha256:one',
        resourceKind: 'session',
        resourceId: 's1',
        operation: 'upsert',
        payload: { title: 'queued offline' },
        createdAt: NOW.toISOString(),
        authorizationGeneration: '0'
      })
    ).toBe('saved');
    await state.recordTombstone({
      tenantId: 't1',
      resourceKind: 'session',
      resourceId: 's9',
      version: 'r3',
      deletedAt: NOW.toISOString(),
      expiresAt: '2027-01-15T00:00:00.000Z'
    });
    expect(await handoff.create(handoffRecord('x1'))).toBe('created');

    // Restart: close the file, reopen it and re-run the stores' initializers,
    // exactly as the worker profile does on process start.
    await db.close();
    await open();

    expect(await state.readCursor(scope, 'cp')).toBe(bound);
    expect((await state.findIntent('t1', 'r1'))?.digest).toBe('sha256:one');
    expect((await state.listOpenIntents('t1', 10)).map((row) => row.requestKey)).toEqual(['r1']);
    expect(
      (await state.listTombstones('t1', 'session', NOW.toISOString(), 10)).map(
        (row) => row.resourceId
      )
    ).toEqual(['s9']);
    expect(await state.authorizationGeneration('t1')).toBe('0');
    expect((await handoff.read('x1'))?.phase).toBe('requested');
  });

  it('keeps one authority for the intent and the chain after the restart', async () => {
    // Same requestKey with a different payload stays a conflict: the restarted
    // plugin cannot overwrite the queued fact.
    expect(
      await state.saveIntent('t1', {
        requestKey: 'r1',
        digest: 'sha256:two',
        resourceKind: 'session',
        resourceId: 's1',
        operation: 'upsert',
        payload: { title: 'other' },
        createdAt: NOW.toISOString(),
        authorizationGeneration: '0'
      })
    ).toBe('conflict');

    // A duplicate prepare receipt for the same transfer creates nothing.
    expect(await handoff.create({ ...handoffRecord('x1'), revision: 4 })).toBe('exists');
    expect((await handoff.read('x1'))?.revision).toBe(1);

    // Cursor CAS still compares against the pre-restart value.
    expect(await state.commitCursor(scope, 'cp', 'cursor-not-current', 'cursor-x', NOW)).toBe(
      'stale'
    );
    const current = (await state.readCursor(scope, 'cp'))!;
    expect(await state.commitCursor(scope, 'cp', current, 'cursor-next', NOW)).toBe('committed');
  });

  it('resumes a handoff chain after a restart without minting a second epoch (S10)', async () => {
    const first = new AuthorityHandoffCoordinator(handoff, {
      now: () => NOW,
      preparedTtlMs: 60_000
    });
    await first.request({
      transferId: 'x2',
      tenantId: 't1',
      resourceKind: 'session',
      resourceId: 's2',
      source: { nodeId: 'device-a', epoch: 0 },
      target: { nodeId: 'device-b', epoch: 0 }
    });
    await first.validate('x2');
    await first.freeze('x2');
    await first.snapshotReady('x2', {
      finalCursor: 'cursor-final',
      finalRevision: 3,
      manifest: buildManifest({
        entries: [],
        governance: { policyRevision: 1, source: 'owner' }
      })
    });
    await first.prepare('x2');

    // Crash/restart between prepare and seal: a fresh coordinator over the
    // same store must resume at the committed phase, not restart the chain.
    await db.close();
    await open();
    const resumed = new AuthorityHandoffCoordinator(handoff, {
      now: () => NOW,
      preparedTtlMs: 60_000
    });
    const sealed = await resumed.seal('x2');
    expect(sealed.record.phase).toBe('source-sealed');
    const activated = await resumed.activate('x2', sealed.proof);
    expect(activated.phase).toBe('target-active');
    expect(activated.activation?.epoch).toBe(1);
    const repeated = await resumed.activate('x2', sealed.proof);
    expect(repeated.activation?.epoch).toBe(1);
    expect(repeated.revision).toBe(activated.revision);
  });

  it('re-runs the initializers without replaying applied steps', async () => {
    // The driver refuses a step behind the recorded version, and the ALTERs are not re-runnable.
    const replay = await openSqliteSyncStateStore(db);
    expect(await replay.readCursor(scope, 'cp')).toBe('cursor-next');
    const recorded = await db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [
      'sync'
    ]);
    expect(Number(recorded.rows[0]?.['version'])).toBe(3);
  });

  it('keeps sync state written before instants became ISO text', async () => {
    const legacy = await SqliteDatabase.open(join(dir, 'legacy-sync.db'));
    try {
      await legacy.migrate('sync', 1, [
        {
          sql: `CREATE TABLE IF NOT EXISTS sync_cursors (
          tenant_id TEXT NOT NULL,
          principal_type TEXT NOT NULL,
          principal_id TEXT NOT NULL,
          resource_kind TEXT NOT NULL,
          resource_id TEXT NOT NULL,
          checkpoint_id TEXT NOT NULL,
          cursor TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (tenant_id, principal_type, principal_id, resource_kind, resource_id, checkpoint_id)
        )`
        },
        {
          sql: `CREATE TABLE IF NOT EXISTS sync_tombstones (
          tenant_id TEXT NOT NULL,
          resource_kind TEXT NOT NULL,
          resource_id TEXT NOT NULL,
          version TEXT NOT NULL,
          deleted_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          PRIMARY KEY (tenant_id, resource_kind, resource_id)
        )`
        },
        {
          sql: 'CREATE INDEX IF NOT EXISTS sync_tombstones_expiry_idx ON sync_tombstones(tenant_id, resource_kind, expires_at)'
        },
        {
          sql: `CREATE TABLE IF NOT EXISTS sync_pending_ops (
          tenant_id TEXT NOT NULL,
          request_key TEXT NOT NULL,
          digest TEXT NOT NULL,
          resource_kind TEXT NOT NULL,
          resource_id TEXT NOT NULL,
          operation TEXT NOT NULL CHECK (operation IN ('upsert','delete')),
          payload TEXT NOT NULL CHECK (json_valid(payload)),
          created_at INTEGER NOT NULL,
          authorization_generation TEXT,
          outcome TEXT CHECK (outcome IS NULL OR outcome IN ('applied','rejected','superseded')),
          result TEXT,
          settled_at INTEGER,
          PRIMARY KEY (tenant_id, request_key)
        )`
        },
        {
          sql: 'CREATE INDEX IF NOT EXISTS sync_pending_open_idx ON sync_pending_ops(tenant_id, settled_at, created_at)'
        },
        {
          sql: `CREATE TABLE IF NOT EXISTS sync_authorizations (
          tenant_id TEXT PRIMARY KEY,
          generation INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL
        )`
        }
      ]);
      await legacy.migrate('sync', 2, [
        { sql: 'ALTER TABLE sync_pending_ops ADD COLUMN principal_type TEXT' },
        { sql: 'ALTER TABLE sync_pending_ops ADD COLUMN principal_id TEXT' }
      ]);
      const at = Date.parse('2026-10-17T00:00:00.123Z');
      await legacy.transaction([
        {
          sql: 'INSERT INTO sync_cursors VALUES (?,?,?,?,?,?,?,?)',
          params: ['t1', 'user', 'u1', 'session', 's1', 'cp', 'c1', at]
        },
        {
          sql: 'INSERT INTO sync_tombstones VALUES (?,?,?,?,?,?)',
          params: ['t1', 'session', 's9', 'r3', at, at + 1000]
        },
        {
          sql: `INSERT INTO sync_pending_ops VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          params: [
            't1',
            'open',
            'd1',
            'session',
            's1',
            'upsert',
            '{"a":1}',
            at,
            '4',
            null,
            null,
            null,
            'user',
            'u1'
          ]
        },
        {
          sql: `INSERT INTO sync_pending_ops VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          params: [
            't1',
            'done',
            'd2',
            'session',
            's1',
            'delete',
            'null',
            at,
            null,
            'applied',
            '"ok"',
            at + 5,
            null,
            null
          ]
        },
        { sql: 'INSERT INTO sync_authorizations VALUES (?,?,?)', params: ['t1', 4, at] }
      ]);

      const first = await openSqliteSyncStateStore(legacy);
      expect(await first.cursorState(scope, 'cp')).toEqual({
        cursor: 'c1',
        updatedAt: new Date(at)
      });
      expect(await first.listTombstones('t1', 'session', '2026-10-17T00:00:00.000Z', 10)).toEqual([
        {
          tenantId: 't1',
          resourceKind: 'session',
          resourceId: 's9',
          version: 'r3',
          deletedAt: '2026-10-17T00:00:00.123Z',
          expiresAt: '2026-10-17T00:00:01.123Z'
        }
      ]);
      expect(await first.findIntent('t1', 'done')).toMatchObject({
        operation: 'delete',
        createdAt: '2026-10-17T00:00:00.123Z',
        settled: { status: 'applied', result: 'ok', settledAt: '2026-10-17T00:00:00.128Z' }
      });
      expect(await first.listOpenIntents('t1', 10, { type: 'user', id: 'u1' })).toMatchObject([
        { requestKey: 'open', payload: { a: 1 }, authorizationGeneration: '4' }
      ]);
      expect(await first.sweepTombstones(new Date(at + 1001))).toBe(1);

      const reopened = await openSqliteSyncStateStore(legacy);
      expect(await reopened.commitCursor(scope, 'cp', 'c1', 'c2', NOW)).toBe('committed');
      expect(await reopened.bumpAuthorization('t1', NOW)).toBe('5');
    } finally {
      await legacy.close();
    }
  });
});
