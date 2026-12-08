import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import {
  AuthorityHandoffCoordinator,
  openSqliteHandoffStore,
  openSqliteSyncStateStore,
  type SqlSyncStateStore,
  buildManifest,
  type HandoffProof,
  type SyncScope
} from '@keeco/session';

/**
 * EC-05b/c durable state and handoff chain (source only). Real SQLite owner,
 * never the shared PG schema. Executed by A05 after the write freeze.
 */

const scope: SyncScope = {
  tenantId: 't1',
  principal: { type: 'user', id: 'u1' },
  resourceKind: 'session',
  resourceId: ''
};

let dir: string;
let db: SqliteDatabase;
let state: SqlSyncStateStore;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'keeco-sync-'));
  db = await SqliteDatabase.open(join(dir, 'sync.db'));
  await ensureTestLocalOwner(db);
  state = await openSqliteSyncStateStore(db);
});

afterAll(async () => {
  await db.close();
  await rm(dir, { recursive: true, force: true });
});

describe('SqlSyncStateStore on SQLite', () => {
  it('commits cursors with compare-and-swap', async () => {
    const at = new Date('2026-10-17T00:00:00.000Z');
    expect(await state.commitCursor(scope, 'cp', null, 'cursor-1', at)).toBe('committed');
    expect(await state.commitCursor(scope, 'cp', null, 'cursor-2', new Date())).toBe('stale');
    expect(await state.readCursor(scope, 'cp')).toBe('cursor-1');
    expect(await state.commitCursor(scope, 'cp', 'cursor-1', 'cursor-3', at)).toBe('committed');
    expect(await state.readCursor(scope, 'cp')).toBe('cursor-3');
    // S06: the durable last-commit time is what the engine turns into a rebuild.
    expect(await state.cursorState(scope, 'cp')).toEqual({ cursor: 'cursor-3', updatedAt: at });
    expect(await state.cursorState(scope, 'missing')).toBeNull();
  });

  it('keeps tombstones for the offline window and sweeps by expiry', async () => {
    await state.recordTombstone({
      tenantId: 't1',
      resourceKind: 'session',
      resourceId: 's1',
      version: 'r9',
      deletedAt: '2026-01-01T00:00:00.000Z',
      expiresAt: '2026-04-01T00:00:00.000Z'
    });
    const rows = await state.listTombstones('t1', 'session', '2026-01-01T00:00:00.000Z', 10);
    expect(rows.map((row) => row.resourceId)).toContain('s1');
    expect(await state.sweepTombstones(new Date('2026-02-01T00:00:00Z'))).toBe(0);
    expect(await state.sweepTombstones(new Date('2026-05-01T00:00:00Z'))).toBeGreaterThan(0);
  });

  it('inserts one intent per requestKey and settles it once', async () => {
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
    const settled = await state.settleIntent('t1', 'r1', {
      status: 'applied',
      settledAt: '2026-01-01T00:01:00.000Z'
    });
    expect(settled?.settled?.status).toBe('applied');
    const again = await state.settleIntent('t1', 'r1', {
      status: 'rejected',
      settledAt: '2026-01-01T00:02:00.000Z'
    });
    expect(again?.settled?.status).toBe('applied');
    expect(await state.listOpenIntents('t1', 10)).toHaveLength(0);
  });

  it('bumps the authorization generation durably', async () => {
    expect(await state.authorizationGeneration('t1')).toBe('0');
    expect(await state.bumpAuthorization('t1', new Date())).toBe('1');
    expect(await state.bumpAuthorization('t1', new Date())).toBe('2');
    expect(await state.authorizationGeneration('t1')).toBe('2');
  });
});

class Clock {
  value = new Date('2026-10-17T00:00:00.000Z');
  now = (): Date => this.value;
  advance(ms: number): void {
    this.value = new Date(this.value.getTime() + ms);
  }
}

const drive = async (
  coordinator: AuthorityHandoffCoordinator,
  transferId: string,
  source: string,
  target: string,
  resourceId = 's1'
): Promise<HandoffProof> => {
  await coordinator.request({
    transferId,
    tenantId: 't1',
    resourceKind: 'session',
    resourceId,
    source: { nodeId: source, epoch: 0 },
    target: { nodeId: target, epoch: 0 }
  });
  await coordinator.validate(transferId);
  await coordinator.freeze(transferId);
  await coordinator.snapshotReady(transferId, {
    finalCursor: 'cursor-final',
    finalRevision: 7,
    manifest: buildManifest({
      entries: [
        {
          resourceId: 'artifact:1',
          version: 'v2',
          digest: 'sha256:' + 'a'.repeat(64),
          disposition: 'fixed-copy'
        }
      ],
      governance: { policyRevision: 3, source: 'owner' }
    })
  });
  await coordinator.prepare(transferId);
  return (await coordinator.seal(transferId)).proof;
};

describe('AuthorityHandoffCoordinator', () => {
  it('persists the seal before proving it and activates the next epoch exactly once', async () => {
    const clock = new Clock();
    const store = await openSqliteHandoffStore(db);
    const coordinator = new AuthorityHandoffCoordinator(store, {
      now: clock.now,
      preparedTtlMs: 60_000
    });
    const proof = await drive(coordinator, 'ab', 'A', 'B');
    const sealed = await store.read('ab');
    expect(sealed?.phase).toBe('source-sealed');
    expect(sealed?.sealed?.proofDigest).toBe(proof.digest);
    expect(proof.epoch).toBe(1);

    const activated = await coordinator.activate('ab', proof);
    expect(activated.phase).toBe('target-active');
    expect(activated.activation?.epoch).toBe(1);
    const repeated = await coordinator.activate('ab', proof);
    expect(repeated.activation?.epoch).toBe(1);
    expect(repeated.revision).toBe(activated.revision);
    expect((await coordinator.complete('ab')).phase).toBe('completed');
  });

  it('recovers a committed seal whose proof write was interrupted', async () => {
    const store = await openSqliteHandoffStore(db);
    const coordinator = new AuthorityHandoffCoordinator(store);
    const proof = await drive(coordinator, 'proof-crash', 'crash-A', 'crash-B', 'crash-doc');
    const record = (await store.read('proof-crash'))!;
    await store.update(record.transferId, record.revision, (r) => ({
      ...r,
      sealed: { ...r.sealed!, proofDigest: '' }
    }));
    const recovered = await new AuthorityHandoffCoordinator(await openSqliteHandoffStore(db)).proof(
      record.transferId
    );
    expect(recovered).toEqual(proof);
    expect((await store.read(record.transferId))?.sealed?.proofDigest).toBe(proof.digest);
    await coordinator.activate(record.transferId, recovered);
    await expect(
      coordinator.activate(record.transferId, {
        ...recovered,
        source: { nodeId: 'forged', epoch: 0 }
      })
    ).rejects.toMatchObject({ code: 'sync_handoff_seal_unproven' });
  });

  it('refuses an expired prepared target without self-unsealing, then prepares forward', async () => {
    const clock = new Clock();
    const store = await openSqliteHandoffStore(db);
    const coordinator = new AuthorityHandoffCoordinator(store, {
      now: clock.now,
      preparedTtlMs: 1_000
    });
    const proof = await drive(coordinator, 'ab-exp', 'A2', 'B2', 's7');
    clock.advance(5_000);
    await expect(coordinator.activate('ab-exp', proof)).rejects.toMatchObject({
      code: 'sync_handoff_prepared_expired'
    });
    expect((await store.read('ab-exp'))?.phase).toBe('source-sealed');
    await coordinator.prepare('ab-exp');
    expect((await coordinator.activate('ab-exp', proof)).phase).toBe('target-active');
  });

  it('cannot abort after sealing', async () => {
    const clock = new Clock();
    const store = await openSqliteHandoffStore(db);
    const coordinator = new AuthorityHandoffCoordinator(store, { now: clock.now });
    await drive(coordinator, 'ab-abort', 'A3', 'B3', 's8');
    await expect(coordinator.abort('ab-abort', 'freeze timeout')).rejects.toMatchObject({
      code: 'sync_phase_invalid'
    });
  });

  it('reports a freeze timeout as visible but never as takeover authority', async () => {
    const clock = new Clock();
    const store = await openSqliteHandoffStore(db);
    const coordinator = new AuthorityHandoffCoordinator(store, { now: clock.now });
    await coordinator.request({
      transferId: 'freeze-timeout',
      tenantId: 't1',
      resourceKind: 'session',
      resourceId: 's2',
      source: { nodeId: 'A4', epoch: 0 },
      target: { nodeId: 'B4', epoch: 0 }
    });
    await coordinator.validate('freeze-timeout');
    await coordinator.freeze('freeze-timeout');
    clock.advance(120_000);
    const status = await coordinator.freezeTimeout('freeze-timeout', 60_000);
    expect(status.timedOut).toBe(true);
    expect(status.takeover).toBe(false);
    expect((await coordinator.abort('freeze-timeout', 'operator cancelled')).phase).toBe('aborted');
    expect((await store.read('freeze-timeout'))?.phase).toBe('aborted');
  });

  it('supersedes an earlier chain once the new target seals out of it (S18)', async () => {
    const clock = new Clock();
    const store = await openSqliteHandoffStore(db);
    const coordinator = new AuthorityHandoffCoordinator(store, {
      now: clock.now,
      preparedTtlMs: 60_000
    });
    const proofAb = await drive(coordinator, 'ab-chain', 'A5', 'B5', 's9');
    await coordinator.activate('ab-chain', proofAb);
    await coordinator.complete('ab-chain');
    const proofBc = await drive(coordinator, 'bc-chain', 'B5', 'C5', 's9');
    expect((await store.read('ab-chain'))?.supersededBy).toBe('bc-chain');
    // Replaying the old A → B proof must not re-activate B with a new epoch.
    await expect(coordinator.activate('ab-chain', proofAb)).rejects.toMatchObject({
      code: 'sync_handoff_epoch_stale'
    });
    await expect(coordinator.activate('ab-chain', proofBc)).rejects.toMatchObject({
      code: 'sync_handoff_epoch_stale'
    });
    expect((await store.read('ab-chain'))?.supersededBy).toBe('bc-chain');
  });

  it('does not take over a lost source and recovers only as an explicit new branch (S11)', async () => {
    const clock = new Clock();
    const store = await openSqliteHandoffStore(db);
    const coordinator = new AuthorityHandoffCoordinator(store, {
      now: clock.now,
      preparedTtlMs: 60_000
    });
    await coordinator.request({
      transferId: 's11-ab',
      tenantId: 't1',
      resourceKind: 'session',
      resourceId: 's11',
      source: { nodeId: 'A11', epoch: 0 },
      target: { nodeId: 'B11', epoch: 0 }
    });
    await coordinator.validate('s11-ab');
    await coordinator.freeze('s11-ab');
    await coordinator.snapshotReady('s11-ab', {
      finalCursor: 'cursor-final',
      finalRevision: 4,
      manifest: buildManifest({ governance: { policyRevision: 1, source: 'owner' } })
    });
    await coordinator.prepare('s11-ab');

    // The source is unreachable and may still be writing. The target is
    // prepared but has no seal fact, so it cannot activate itself.
    await expect(coordinator.activate('s11-ab', {} as HandoffProof)).rejects.toBeDefined();
    expect((await store.read('s11-ab'))?.phase).toBe('target-prepared');

    // No second transfer may silently claim the same resource while the first
    // chain is live; takeover requires an explicit abort + new transfer.
    await expect(
      coordinator.request({
        transferId: 's11-ac',
        tenantId: 't1',
        resourceKind: 'session',
        resourceId: 's11',
        source: { nodeId: 'A11', epoch: 1 },
        target: { nodeId: 'C11', epoch: 1 }
      })
    ).rejects.toMatchObject({ code: 'sync_phase_invalid' });

    expect((await coordinator.abort('s11-ab', 'source_unreachable')).phase).toBe('aborted');
    const branch = await coordinator.request({
      transferId: 's11-ac',
      tenantId: 't1',
      resourceKind: 'session',
      resourceId: 's11',
      source: { nodeId: 'A11', epoch: 1 },
      target: { nodeId: 'C11', epoch: 1 }
    });
    expect(branch.phase).toBe('requested');
    expect(branch.epoch).toBe(2);
    expect((await store.read('s11-ab'))?.phase).toBe('aborted');
  });

  it('restoring a host after a sealed handoff is read-only', async () => {
    const clock = new Clock();
    const store = await openSqliteHandoffStore(db);
    const coordinator = new AuthorityHandoffCoordinator(store, { now: clock.now });
    const proof = await drive(coordinator, 'ab-restore', 'A6', 'B6', 's10');
    expect(proof.transferId).toBe('ab-restore');
    const decision = await coordinator.inspectRestore('t1', 'session', 's10');
    expect(decision.mode).toBe('read-only');
  });
});

it('converts stored handoff instants to ISO text and keeps the one-live index', async () => {
  const legacy = await SqliteDatabase.open(join(dir, 'legacy-handoffs.db'));
  try {
    const migrate = legacy.migrate.bind(legacy);
    const beforeInstants = vi
      .spyOn(legacy, 'migrate')
      .mockImplementation(async (domain, version, steps, options) => {
        if (domain !== 'sync-handoff-instants') await migrate(domain, version, steps, options);
      });
    try {
      await openSqliteHandoffStore(legacy);
    } finally {
      beforeInstants.mockRestore();
    }
    const insert = `INSERT INTO sync_handoffs(transfer_id,tenant_id,resource_kind,resource_id,source_node,target_node,phase,revision,record,created_at,updated_at)
      VALUES(?,'t1','session','s1','A','B',?,1,?,?,?)`;
    await legacy.query(insert, [
      'late',
      'aborted',
      '{"transferId":"late"}',
      1_760_000_000_500,
      1_760_000_000_900
    ]);
    await legacy.query(insert, [
      'early',
      'requested',
      '{"transferId":"early"}',
      1_760_000_000_001,
      1_760_000_000_002
    ]);

    const store = await openSqliteHandoffStore(legacy);
    await openSqliteHandoffStore(legacy);
    expect(
      (
        await legacy.query(
          'SELECT transfer_id,created_at,updated_at FROM sync_handoffs ORDER BY created_at'
        )
      ).rows
    ).toEqual([
      {
        transfer_id: 'early',
        created_at: '2025-10-09T08:53:20.001Z',
        updated_at: '2025-10-09T08:53:20.002Z'
      },
      {
        transfer_id: 'late',
        created_at: '2025-10-09T08:53:20.500Z',
        updated_at: '2025-10-09T08:53:20.900Z'
      }
    ]);
    expect((await store.listByResource('t1', 'session', 's1')).map((r) => r.transferId)).toEqual([
      'early',
      'late'
    ]);
    await expect(
      legacy.query(insert, [
        'second',
        'requested',
        '{}',
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z'
      ])
    ).rejects.toThrow();
  } finally {
    await legacy.close();
  }
});
