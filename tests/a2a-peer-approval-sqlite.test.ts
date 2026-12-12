import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { sqliteEngine } from '@keeco/storage/driver';
import { InMemoryA2APeerApprovalStore, SqlA2APeerApprovalStore } from '@keeco/protocol-a2a';

const cleanup: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function openSqliteApprovalStore(): Promise<SqlA2APeerApprovalStore> {
  const root = await mkdtemp(join(tmpdir(), 'keeco-a2a-peer-approval-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'db.sqlite'));
  cleanup.push(() => db.close());
  await db.query(
    `CREATE TABLE a2a_approved_peers (
       peer_id TEXT NOT NULL,
       tenant_id TEXT NOT NULL,
       workspace_id TEXT NOT NULL,
       card_json TEXT NOT NULL,
       card_version TEXT NOT NULL,
       base_url TEXT NOT NULL,
       credential_ref TEXT,
       revision INTEGER NOT NULL,
       enabled INTEGER NOT NULL,
       revoked_at TEXT,
       approved_by TEXT NOT NULL,
       created_at TEXT NOT NULL,
       updated_at TEXT NOT NULL,
       CONSTRAINT a2a_approved_peers_identity UNIQUE (tenant_id, workspace_id, peer_id)
     )`
  );
  return new SqlA2APeerApprovalStore(sqliteEngine(db));
}

describe('SqlA2APeerApprovalStore SQLite canonical card_json parity', () => {
  it('re-approving a structurally identical card with different key order does not bump revision', async () => {
    const sqlStore = await openSqliteApprovalStore();
    const memStore = new InMemoryA2APeerApprovalStore();

    const t1 = new Date('2026-01-01T00:00:00.000Z');
    const t2 = new Date('2026-01-01T00:05:00.000Z');

    const cardA = {
      name: 'Peer Echo',
      url: 'https://peer.example',
      capabilities: { streaming: true, pushNotifications: false },
      skills: [{ id: 'echo', name: 'Echo', tags: ['a', 'b'] }]
    };
    const cardB = {
      skills: [{ tags: ['a', 'b'], name: 'Echo', id: 'echo' }],
      capabilities: { pushNotifications: false, streaming: true },
      url: 'https://peer.example',
      name: 'Peer Echo'
    };

    const base = {
      peerId: 'peer-1',
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      cardVersion: '1.0.0',
      baseUrl: 'https://peer.example',
      credentialRef: 'sealed-ref-1',
      approvedBy: 'user-alice'
    };

    const sqlFirst = await sqlStore.approvePeer({ ...base, cardJson: cardA, now: t1 });
    const memFirst = await memStore.approvePeer({ ...base, cardJson: cardA, now: t1 });
    expect(sqlFirst.revision).toBe(1);
    expect(memFirst.revision).toBe(1);

    const sqlSecond = await sqlStore.approvePeer({ ...base, cardJson: cardB, now: t2 });
    const memSecond = await memStore.approvePeer({ ...base, cardJson: cardB, now: t2 });
    expect(memSecond.revision).toBe(1);
    expect(sqlSecond.revision).toBe(1);
    expect(sqlSecond.updatedAt.toISOString()).toBe(t1.toISOString());
  });

  it('updatePeer followed by approvePeer with reordered keys stays idempotent, while real changes still bump revision', async () => {
    const sqlStore = await openSqliteApprovalStore();

    const t1 = new Date('2026-01-01T00:00:00.000Z');
    const t2 = new Date('2026-01-01T00:05:00.000Z');
    const t3 = new Date('2026-01-01T00:10:00.000Z');
    const t4 = new Date('2026-01-01T00:15:00.000Z');

    const base = {
      peerId: 'peer-2',
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      cardVersion: '1.0.0',
      baseUrl: 'https://peer.example',
      credentialRef: 'sealed-ref-1',
      approvedBy: 'user-alice'
    };

    const initial = await sqlStore.approvePeer({
      ...base,
      cardJson: { name: 'Initial', capabilities: { streaming: false } },
      now: t1
    });
    expect(initial.revision).toBe(1);

    const updated = await sqlStore.updatePeer({
      peerId: 'peer-2',
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      cardJson: { b: 2, a: 1, nested: { y: true, x: false } },
      now: t2
    });
    expect(updated?.revision).toBe(2);

    const reapproved = await sqlStore.approvePeer({
      ...base,
      cardJson: { nested: { x: false, y: true }, a: 1, b: 2 },
      now: t3
    });
    expect(reapproved.revision).toBe(2);
    expect(reapproved.updatedAt.toISOString()).toBe(t2.toISOString());

    const changed = await sqlStore.approvePeer({
      ...base,
      cardJson: { nested: { x: true, y: true }, a: 1, b: 2 },
      now: t4
    });
    expect(changed.revision).toBe(3);
  });
});
