import { migrateTestSchema } from '../helpers/bounded-test-database.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import type { Pool } from 'pg';
import { newEntityId } from '@keeco/ids';
import { AccountParticipationService, SqlIdentityStore, hashPassword } from '@keeco/identity';
import { migrateTestSchema } from '../helpers/bounded-test-database.js';

/**
 * PG truth for the interaction account directory (AGENTS.md accountId 边界,
 * 2026-10-15): accountOfUser / accountOfAuthentication / ownerContextOfAccount
 * against real migrated identity tables in a throwaway schema. The id spaces
 * are deliberately distinct — the account id an auto-provisioned user gets
 * ('acct:<userId>') never equals the user id, so these tests cannot pass on an
 * identity-space confusion.
 */

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

const pools: Pool[] = [];
afterAll(async () => {
  for (const pool of pools.splice(0)) await pool.end().catch(() => undefined);
});

async function freshSchema(): Promise<{
  pool: Pool;
  directory: AccountParticipationService;
  identities: SqlIdentityStore;
  userA: { id: string; account: string };
  userB: { id: string; account: string };
}> {
  const loaded = await loadConfig(databaseConfig);
  if (!loaded.database) throw new Error('Integration database is not configured');
  const schema = `account_dir_${randomBytes(8).toString('hex')}`;
  const database = { ...loaded.database, schema };
  const pool = createPool(database, () => {});
  pools.push(pool);
  await migrateTestSchema(pool, schema);
  const identities = new SqlIdentityStore(postgresEngine(pool, { detached: true }));

  const userAId = `owner-${randomBytes(4).toString('hex')}`;
  const userBId = `member-${randomBytes(4).toString('hex')}`;
  await identities.createUser({
    id: userAId,
    tenantId: 'dir-personal',
    email: `${userAId}@example.test`,
    displayName: 'Owner',
    roles: [],
    passwordHash: await hashPassword('owner-password-123')
  });
  await identities.createUser({
    id: userBId,
    tenantId: 'dir-org',
    email: `${userBId}@example.test`,
    displayName: 'Member',
    roles: [],
    passwordHash: await hashPassword('member-password-123')
  });
  // The provisioning trigger mints real account ids — read them back rather
  // than guessing any derivation (the account id is a distinct id space).
  const accountOf = async (userId: string): Promise<string> => {
    const row = await pool.query<{ account_id: string }>(
      `SELECT account_id FROM identity_account_memberships WHERE user_id=$1`,
      [userId]
    );
    return row.rows[0]!.account_id;
  };
  return {
    pool,
    identities,
    directory: new AccountParticipationService(pool),
    userA: { id: userAId, account: await accountOf(userAId) },
    userB: { id: userBId, account: await accountOf(userBId) }
  };
}

describePg('interaction account directory over real identity tables', () => {
  it('accountOfUser resolves the authoritative account; one account spans multiple members; leave and disable both fail closed', async () => {
    const { pool, directory, userA, userB } = await freshSchema();

    // The auto-provisioned account id is distinct from the user id.
    expect(await directory.accountOfUser(userA.id)).toBe(userA.account);
    expect(userA.account).not.toBe(userA.id);
    expect(await directory.accountOfUser('no-such-user')).toBeNull();

    // Join: userB's membership moves onto userA's account (the real redeem
    // outcome). Both subjects now derive the SAME authoritative account, and
    // the owner context stays the OWNER's, never the acting member's.
    await pool.query(`UPDATE identity_account_memberships SET account_id=$1 WHERE user_id=$2`, [
      userA.account,
      userB.id
    ]);
    expect(await directory.accountOfUser(userA.id)).toBe(userA.account);
    expect(await directory.accountOfUser(userB.id)).toBe(userA.account);
    expect(await directory.ownerContextOfAccount(userA.account)).toEqual({
      userId: userA.id,
      tenantId: 'dir-personal'
    });

    // Leave: the departed member's subject resolves to nothing; the account,
    // its owner subject and its owner context are untouched.
    await pool.query(
      `UPDATE identity_account_memberships SET status='left', left_at=now() WHERE user_id=$1`,
      [userB.id]
    );
    expect(await directory.accountOfUser(userB.id)).toBeNull();
    expect(await directory.accountOfUser(userA.id)).toBe(userA.account);
    expect(await directory.ownerContextOfAccount(userA.account)).toEqual({
      userId: userA.id,
      tenantId: 'dir-personal'
    });

    // Disabled account: every resolution path refuses.
    await pool.query(`UPDATE identity_accounts SET status='disabled' WHERE id=$1`, [userA.account]);
    expect(await directory.accountOfUser(userA.id)).toBeNull();
    expect(await directory.ownerContextOfAccount(userA.account)).toBeNull();
  });

  it('accountOfAuthentication rechecks the live account, session and credential version — stale proofs refuse', async () => {
    const { pool, directory, userA } = await freshSchema();
    // Provisioning already created the authoritative credential. A live session
    // pins its version so subsequent changes invalidate this authentication proof.
    expect(
      (
        await pool.query(
          'SELECT version::int AS version FROM identity_account_credentials WHERE account_id=$1',
          [userA.account]
        )
      ).rows
    ).toEqual([{ version: 1 }]);
    const sessionId = newEntityId();
    const insertSession = `
      INSERT INTO identity_account_sessions (id, account_id, credential_version, token_hash, expires_at)
      VALUES ($1, $2, 1, $3, now() + interval '1 hour')`;
    await pool.query(insertSession, [sessionId, userA.account, randomBytes(16).toString('hex')]);

    const proof = { kind: 'account-session' as const, accountId: userA.account, sessionId };
    expect(await directory.accountOfAuthentication(proof)).toBe(userA.account);
    // The proof is bound to ITS account: another account id does not match.
    expect(
      await directory.accountOfAuthentication({ ...proof, accountId: userA.account + 'x' })
    ).toBeNull();

    // Revoked session → refuse.
    await pool.query(`UPDATE identity_account_sessions SET revoked_at=now() WHERE id=$1`, [
      sessionId
    ]);
    expect(await directory.accountOfAuthentication(proof)).toBeNull();

    // A fresh session, then a credential rotation (version bump) → refuse.
    const sessionId2 = newEntityId();
    await pool.query(insertSession, [sessionId2, userA.account, randomBytes(16).toString('hex')]);
    const proof2 = { ...proof, sessionId: sessionId2 };
    expect(await directory.accountOfAuthentication(proof2)).toBe(userA.account);
    await pool.query(
      `UPDATE identity_account_credentials SET version=version+1 WHERE account_id=$1`,
      [userA.account]
    );
    expect(await directory.accountOfAuthentication(proof2)).toBeNull();

    // Expired session → refuse.
    await pool.query(`UPDATE identity_account_credentials SET version=1 WHERE account_id=$1`, [
      userA.account
    ]);
    await pool.query(
      `UPDATE identity_account_sessions SET expires_at=now() - interval '1 minute' WHERE id=$1`,
      [sessionId2]
    );
    expect(await directory.accountOfAuthentication(proof2)).toBeNull();

    // Disabled account → refuse even with an otherwise-live session.
    const sessionId3 = newEntityId();
    await pool.query(insertSession, [sessionId3, userA.account, randomBytes(16).toString('hex')]);
    await pool.query(`UPDATE identity_accounts SET status='disabled' WHERE id=$1`, [userA.account]);
    expect(await directory.accountOfAuthentication({ ...proof, sessionId: sessionId3 })).toBeNull();
  });
});
