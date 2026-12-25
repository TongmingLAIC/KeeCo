import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { sqliteEngine } from '@keeco/storage/driver';
import {
  A2APeerCredentialConflictError,
  InMemoryA2APeerCredentialVault,
  SqlA2APeerCredentialVault,
  type A2APeerCredentialVault,
  type SetPeerCredentialInput
} from '@keeco/protocol-a2a';

const cleanup: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function openSqliteCredentialVault(): Promise<SqlA2APeerCredentialVault> {
  const root = await mkdtemp(join(tmpdir(), 'keeco-a2a-peer-credential-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'db.sqlite'));
  cleanup.push(() => db.close());
  await db.query(
    `CREATE TABLE a2a_peer_credentials (
       tenant_id TEXT NOT NULL,
       workspace_id TEXT NOT NULL,
       peer_id TEXT NOT NULL,
       credential_ref TEXT NOT NULL,
       origin TEXT NOT NULL,
       sealed_headers TEXT NOT NULL,
       sealed_by_key_id TEXT NOT NULL,
       revision INTEGER NOT NULL,
       revoked_at TEXT,
       created_by TEXT NOT NULL,
       created_at TEXT NOT NULL,
       updated_at TEXT NOT NULL,
       PRIMARY KEY (tenant_id, workspace_id, peer_id)
     )`
  );
  return new SqlA2APeerCredentialVault(sqliteEngine(db));
}

function credInput(overrides: Partial<SetPeerCredentialInput> = {}): SetPeerCredentialInput {
  return {
    tenantId: 'tenant-1',
    workspaceId: 'ws-1',
    peerId: 'peer-1',
    credentialRef: 'cred-ref-1',
    origin: 'https://peer.example',
    sealedHeaders: 'sealed-v1',
    sealedByKeyId: 'key-1',
    createdBy: 'user:admin',
    now: new Date('2026-09-18T10:00:00.000Z'),
    expectedPriorRevision: null,
    ...overrides
  };
}

describe('SqlA2APeerCredentialVault optimistic concurrency and parity', () => {
  it('rejects rotation with non-null expectedPriorRevision when no credential row exists', async () => {
    const sqlVault = await openSqliteCredentialVault();
    const memVault = new InMemoryA2APeerCredentialVault();
    const vaults: readonly A2APeerCredentialVault[] = [sqlVault, memVault];

    for (const vault of vaults) {
      await expect(
        vault.setCredential(
          credInput({
            peerId: 'peer-missing',
            sealedHeaders: 'sealed-for-rev-2',
            expectedPriorRevision: 1
          })
        )
      ).rejects.toBeInstanceOf(A2APeerCredentialConflictError);

      // Must NOT have inserted a phantom revision-1 row.
      expect(
        await vault.getCredential({
          tenantId: 'tenant-1',
          workspaceId: 'ws-1',
          peerId: 'peer-missing'
        })
      ).toBeNull();
    }
  });

  it('enforces create, rotate, stale-revision conflict, and re-activation after revoke identically in SQL and memory', async () => {
    const sqlVault = await openSqliteCredentialVault();
    const memVault = new InMemoryA2APeerCredentialVault();
    const vaults: readonly A2APeerCredentialVault[] = [sqlVault, memVault];

    for (const vault of vaults) {
      const t0 = new Date('2026-09-18T10:00:00.000Z');
      const t1 = new Date('2026-09-18T10:01:00.000Z');
      const t2 = new Date('2026-09-18T10:02:00.000Z');
      const t3 = new Date('2026-09-18T10:03:00.000Z');

      // Initial create succeeds at revision 1.
      const created = await vault.setCredential(
        credInput({ now: t0, expectedPriorRevision: null })
      );
      expect(created.revision).toBe(1);
      expect(created.revokedAt).toBeNull();

      // Duplicate create (expectedPriorRevision: null) conflicts.
      await expect(
        vault.setCredential(credInput({ now: t1, expectedPriorRevision: null }))
      ).rejects.toBeInstanceOf(A2APeerCredentialConflictError);

      // Stale revision conflicts.
      await expect(
        vault.setCredential(credInput({ now: t1, expectedPriorRevision: 99 }))
      ).rejects.toBeInstanceOf(A2APeerCredentialConflictError);

      // Matching revision rotates to revision 2.
      const rotated = await vault.setCredential(
        credInput({
          now: t1,
          sealedHeaders: 'sealed-v2',
          credentialRef: 'cred-ref-2',
          expectedPriorRevision: 1
        })
      );
      expect(rotated.revision).toBe(2);
      expect(rotated.sealedHeaders).toBe('sealed-v2');
      expect(rotated.credentialRef).toBe('cred-ref-2');
      expect(rotated.createdAt.toISOString()).toBe(t0.toISOString());
      expect(rotated.updatedAt.toISOString()).toBe(t1.toISOString());

      // Revoke and re-rotate at revision 2 -> revision 3 with revokedAt cleared.
      expect(
        await vault.revokeCredential({
          tenantId: 'tenant-1',
          workspaceId: 'ws-1',
          peerId: 'peer-1',
          now: t2
        })
      ).toBe(true);
      const reactivated = await vault.setCredential(
        credInput({
          now: t3,
          sealedHeaders: 'sealed-v3',
          expectedPriorRevision: 2
        })
      );
      expect(reactivated.revision).toBe(3);
      expect(reactivated.revokedAt).toBeNull();
      expect(reactivated.sealedHeaders).toBe('sealed-v3');
    }
  });
});
