import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { sessionEnterpriseMember } from '@keeco/agent-runtime';
import type { Pool } from 'pg';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';

const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;

async function member(pool: Pool, tenantId: string) {
  const userId = newEntityId();
  const accountId = newEntityId();
  await pool.query("INSERT INTO identity_accounts(id,authentication_mode) VALUES($1,'account')", [
    accountId
  ]);
  await pool.query(
    `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at)
     VALUES ($1,$2,$3,'Member','active','[]','unusable:account',now(),now())`,
    [userId, tenantId, `${userId}@example.test`]
  );
  await pool.query(
    'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
    [userId, accountId, tenantId]
  );
  return { userId, accountId };
}

async function fence(pool: Pool, userId: string) {
  return (
    await pool.query<{ stored: string | null; expected: string }>(
      `SELECT linked_at_epoch AS stored, EXTRACT(EPOCH FROM linked_at)::text AS expected
         FROM identity_account_memberships WHERE user_id=$1`,
      [userId]
    )
  ).rows[0]!;
}

describePg('identity membership link fence', () => {
  it('stores the exact link instant for existing, new and relinked memberships', async () => {
    const loaded = await loadConfig(configPath);
    if (!loaded.database) throw new Error('Integration database is not configured');
    const schema = `linked_epoch_${randomBytes(8).toString('hex')}`;
    const pool = createPool(boundedTestDatabase(loaded.database, schema), () => {});
    try {
      await migrate(pool, resolve('migrations'), schema, { throughVersion: '0822' });
      const tenantId = newEntityId();
      await pool.query(
        "INSERT INTO identity_tenants(id,name,kind) VALUES($1,'Enterprise','organization')",
        [tenantId]
      );
      const existing = await member(pool, tenantId);
      await pool.query(
        "UPDATE identity_account_memberships SET linked_at=linked_at + interval '1.234567 seconds' WHERE user_id=$1",
        [existing.userId]
      );
      await migrateTestSchema(pool, schema);

      const backfilled = await fence(pool, existing.userId);
      expect(backfilled.stored).toBe(backfilled.expected);

      const added = await member(pool, tenantId);
      const inserted = await fence(pool, added.userId);
      expect(inserted.stored).toBe(inserted.expected);

      await pool.query(
        "UPDATE identity_account_memberships SET linked_at=linked_at + interval '0.000001 seconds', linked_at_epoch='forged' WHERE user_id=$1",
        [added.userId]
      );
      const relinked = await fence(pool, added.userId);
      expect(relinked.stored).toBe(relinked.expected);
      expect(relinked.stored).not.toBe(inserted.stored);

      const principal = (accountId: string): Parameters<typeof sessionEnterpriseMember>[2] => ({
        subject: { kind: 'user', id: added.userId },
        source: 'http-session',
        delegatedBy: null,
        accountAuthentication: { kind: 'account-session', accountId, sessionId: newEntityId() },
        tenantId,
        workspaceId: tenantId
      });
      const engine = postgresEngine(pool);
      expect(await sessionEnterpriseMember(engine, tenantId, principal(added.accountId))).toEqual({
        accountId: added.accountId,
        linkedAt: relinked.expected
      });
      expect(
        await sessionEnterpriseMember(engine, tenantId, principal(existing.accountId))
      ).toBeUndefined();
    } finally {
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  });
});
