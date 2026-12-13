import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { openSqliteAccountIdentityStore } from '@keeco/identity';
import { openSqliteHandoffStore } from '@keeco/session';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

it.each([false, true])(
  'migrates handoff owner bindings with dependent fences and atomic rejection (foreign=%s)',
  async (foreign) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-owner-handoff-'));
    const path = join(root, 'state.sqlite');
    let db = await SqliteDatabase.open(path);
    try {
      const legacy = await openSqliteAccountIdentityStore(db, {
        sessionTtlMs: 60000,
        rememberMeTtlMs: 60000
      });
      const login = await legacy.localDefault({ ip: null, userAgent: null });
      const accountId = login.login.principal.authentication.accountId;
      const user = (await legacy.ownerUser(accountId))!;
      const handoffs = await openSqliteHandoffStore(db);
      const transferId = newEntityId();
      const pairingId = newEntityId();
      const grantId = newEntityId();
      await db.query(
        `INSERT INTO sync_handoffs(transfer_id,tenant_id,resource_kind,resource_id,source_node,target_node,phase,revision,record,created_at,updated_at) VALUES(?,?,'session',?,'source','target','requested',1,'{}',0,0)`,
        [transferId, user.tenantId, newEntityId()]
      );
      await db.query(`INSERT INTO sync_handoff_local_owners VALUES(?,?,?,?,?,?,'source')`, [
        transferId,
        user.tenantId,
        foreign ? newEntityId() : user.userId,
        accountId,
        pairingId,
        grantId
      ]);
      await db.query('CREATE TABLE fence_checks(value INTEGER)');
      await db.query(
        `CREATE TRIGGER dependent_handoff_fence BEFORE INSERT ON fence_checks BEGIN SELECT count(*) FROM sync_handoff_local_owners; END`
      );
      const before = (await db.query('SELECT * FROM sync_handoff_local_owners')).rows;
      const owner = await ensureTestLocalOwner(db);
      if (foreign) {
        await expect(handoffs.localOwner(transferId)).rejects.toThrow();
        expect((await db.query('SELECT * FROM sync_handoff_local_owners')).rows).toEqual(before);
        expect(
          (await db.query("SELECT name FROM sqlite_master WHERE name='sync_handoff_owner_backup'"))
            .rows
        ).toEqual([]);
      } else {
        expect(await handoffs.localOwner(transferId)).toEqual({
          transferId,
          tenantId: owner.tenantId,
          userId: owner.userId,
          ownerId: owner.ownerId,
          pairingId,
          grantId,
          role: 'source'
        });
        expect((await db.query('SELECT * FROM sync_handoff_owner_backup')).rows).toEqual(before);
        await db.query('INSERT INTO fence_checks VALUES(1)');
        await db.close();
        db = await SqliteDatabase.open(path);
        const reopened = await openSqliteHandoffStore(db);
        expect((await reopened.localOwner(transferId))?.ownerId).toBe(owner.ownerId);
        expect((await db.query('SELECT * FROM sync_handoff_owner_backup')).rows).toEqual(before);
        await db.query('INSERT INTO fence_checks VALUES(2)');
      }
    } finally {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);
