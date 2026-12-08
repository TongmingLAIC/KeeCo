import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  AccountMergeError,
  openSqliteAccountIdentityStore,
  openSqliteAccountMergeStore,
  hashSessionToken,
  type AccountPrincipal,
  type SqliteOwnerDatabase,
  type SqliteOwnerStatement
} from '@keeco/identity';

/**
 * B batch (EC-03b) account merge protocol — sources only, never executed
 * during development. The default account plus one explicitly seeded side
 * account stand in for the two identities a merge reconciles (e.g. a first
 * cloud registration meeting an existing conflicting binding, I14);
 * everything runs in isolated temporary databases.
 *
 * Acceptance anchors: I04 (no merge by name; dual proofs; nothing changes
 * before confirmation; receipted steps), I14 (conflict isolation, no
 * self-reported identity, no silent id swap), I15 (the replaced entry is
 * cleaned up without merging permissions), I07 (identity only ever derives
 * from presented proofs).
 */

const metadata = (deviceKey?: string) => ({
  ip: '127.0.0.1',
  userAgent: 'keeco-merge-test',
  deviceKey
});

/**
 * Seeds a complete second account (rows + device + live session) directly in
 * the owner database — the shape a migrated/claimed identity arrives with.
 * Local account login only exists for the default; other identities carry
 * sessions created where they came from, never self-reported.
 */
async function seedAccount(db: SqliteOwnerDatabase, deviceKey: string) {
  const accountId = newEntityId();
  const deviceId = newEntityId();
  const sessionId = newEntityId();
  const token = `acs_${randomBytes(32).toString('base64url')}`;
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 60 * 60_000).toISOString();
  const statements: SqliteOwnerStatement[] = [
    {
      sql: "INSERT INTO identity_accounts(id,authentication_mode,status,created_at) VALUES (?,'account','active',?)",
      params: [accountId, now]
    },
    {
      sql: "INSERT INTO identity_account_credentials(account_id,email,display_name,password_hash,version,created_at,updated_at) VALUES (?,?,'side','unusable:side',1,?,?)",
      params: [accountId, `side.${accountId}@merge.test`, now, now]
    },
    {
      sql: 'INSERT INTO identity_login_devices(id,account_id,key_hash,user_agent,first_ip,last_ip,first_login_at,last_login_at,last_seen_at,is_primary) VALUES (?,?,?,?,?,?,?,?,?,1)',
      params: [
        deviceId,
        accountId,
        hashSessionToken(deviceKey),
        'seeded',
        null,
        null,
        now,
        now,
        now
      ]
    },
    {
      sql: "INSERT INTO identity_device_credential_generations(id,device_id,generation,key_hash,issued_at,expires_at,issued_via,retired_at) VALUES (?,?,1,?,?,NULL,'seed',NULL)",
      params: [newEntityId(), deviceId, hashSessionToken(deviceKey), now]
    },
    {
      sql: "INSERT INTO identity_account_sessions(id,account_id,credential_version,token_hash,remember_me,expires_at,ip,user_agent,device_id,authenticated_by,created_at) VALUES (?,?,1,?,0,?,?,?,?,'seed',?)",
      params: [
        sessionId,
        accountId,
        hashSessionToken(token),
        expiresAt,
        null,
        'seeded',
        deviceId,
        now
      ]
    }
  ];
  await db.transaction(statements);
  return { accountId, token };
}

async function openAuthority() {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-account-merge-'));
  const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
  const accounts = await openSqliteAccountIdentityStore(db, {
    sessionTtlMs: 10 * 60_000,
    rememberMeTtlMs: 60 * 60_000
  });
  // The merge store resolves identity ONLY through the account authority.
  const resolver = async (token: string): Promise<{ accountId: string } | null> => {
    const principal: AccountPrincipal | null = await accounts.resolve(token);
    return principal ? { accountId: principal.authentication.accountId } : null;
  };
  const merges = await openSqliteAccountMergeStore(db, resolver);
  return {
    db,
    accounts,
    merges,
    seed: (deviceKey: string) => seedAccount(db, deviceKey),
    cleanup: async () => {
      try {
        await db.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  };
}

describe('data: personal local account merge protocol', () => {
  it('changes nothing before confirmation and either side may cancel (I04)', async () => {
    const ctx = await openAuthority();
    try {
      const target = await ctx.accounts.localDefault(metadata('device-a'));
      const side = await ctx.seed('side-key');
      const targetId = target.login.principal.authentication.accountId;

      const plan = await ctx.merges.propose({
        sourceProof: { token: side.token },
        targetProof: { token: target.login.token }
      });
      expect(plan.status).toBe('proposed');
      expect(plan.sourceAccountId).toBe(side.accountId);
      expect(plan.targetAccountId).toBe(targetId);
      // Proposing changed nothing: both sides still resolve and hold sessions.
      expect((await ctx.accounts.resolve(side.token))?.authentication.accountId).toBe(
        side.accountId
      );
      expect((await ctx.accounts.resolve(target.login.token))?.authentication.accountId).toBe(
        targetId
      );
      expect(await ctx.merges.resolveAccountId(side.accountId)).toBeNull();

      // Before execution, the source side alone can cancel with zero effects.
      const cancelled = await ctx.merges.cancel({
        planId: plan.planId,
        proof: { token: side.token }
      });
      expect(cancelled.status).toBe('cancelled');
      expect((await ctx.accounts.resolve(side.token))?.authentication.accountId).toBe(
        side.accountId
      );
      await expect(ctx.merges.execute({ planId: plan.planId })).rejects.toMatchObject({
        code: 'MERGE_INVALID_STATE'
      });
    } finally {
      await ctx.cleanup();
    }
  });

  it('requires both proofs to confirm and refuses stale or swapped proofs (I14)', async () => {
    const ctx = await openAuthority();
    try {
      const target = await ctx.accounts.localDefault(metadata('device-a'));
      const source = await ctx.seed('side-key');
      const other = await ctx.seed('other-key');
      const plan = await ctx.merges.propose({
        sourceProof: { token: source.token },
        targetProof: { token: target.login.token }
      });
      // A logged-out token is not a proof of anything (and logging it out must
      // not disturb the still-live source proof).
      const staleSide = await ctx.seed('stale-key');
      await ctx.accounts.logout(staleSide.token);
      await expect(
        ctx.merges.confirm({
          planId: plan.planId,
          sourceProof: { token: staleSide.token },
          targetProof: { token: target.login.token }
        })
      ).rejects.toMatchObject({ code: 'MERGE_PROOF_REQUIRED' });

      // Swapped sides are a mismatch, not an implicit direction change.
      await expect(
        ctx.merges.confirm({
          planId: plan.planId,
          sourceProof: { token: target.login.token },
          targetProof: { token: other.token }
        })
      ).rejects.toMatchObject({ code: 'MERGE_PROOF_MISMATCH' });

      const confirmed = await ctx.merges.confirm({
        planId: plan.planId,
        sourceProof: { token: source.token },
        targetProof: { token: target.login.token }
      });
      expect(confirmed.status).toBe('confirmed');
      expect(confirmed.receipts).toEqual([]);
      // Confirmation alone still changed no account rows.
      expect(await ctx.accounts.resolve(source.token)).not.toBeNull();
    } finally {
      await ctx.cleanup();
    }
  });

  it('executes receipted steps, retires the replaced entry, and merges no permissions (I15)', async () => {
    const ctx = await openAuthority();
    try {
      const target = await ctx.accounts.localDefault(metadata('target-device'));
      const targetId = target.login.principal.authentication.accountId;
      const source = await ctx.seed('source-device');

      const plan = await ctx.merges.propose({
        sourceProof: { token: source.token },
        targetProof: { token: target.login.token }
      });
      await ctx.merges.confirm({
        planId: plan.planId,
        sourceProof: { token: source.token },
        targetProof: { token: target.login.token }
      });
      const done = await ctx.merges.execute({ planId: plan.planId });
      expect(done.status).toBe('completed');
      expect(done.executed).toEqual(['history', 'retire-source', 'audit']);
      expect(done.receipts.map((receipt) => receipt.step)).toEqual([
        'history',
        'retire-source',
        'audit'
      ]);

      // The replaced entry is cleaned: no sessions, unusable credential, no
      // active device generations — but its rows survive for audit.
      expect(await ctx.accounts.resolve(source.token)).toBeNull();
      const sourceRow = (
        await ctx.db.query('SELECT status FROM identity_accounts WHERE id=?', [source.accountId])
      ).rows[0];
      expect(String(sourceRow?.['status'])).toBe('merged');
      const credential = (
        await ctx.db.query(
          'SELECT password_hash FROM identity_account_credentials WHERE account_id=?',
          [source.accountId]
        )
      ).rows[0];
      expect(String(credential?.['password_hash'])).toBe('unusable:merged');
      const liveGenerations = (
        await ctx.db.query(
          'SELECT count(*) AS n FROM identity_device_credential_generations g JOIN identity_login_devices d ON d.id=g.device_id WHERE d.account_id=? AND g.retired_at IS NULL',
          [source.accountId]
        )
      ).rows[0];
      expect(Number(liveGenerations?.['n'])).toBe(0);

      // The survivor is untouched: its session and device stand exactly as
      // before — nothing from the source bled into it.
      expect((await ctx.accounts.resolve(target.login.token))?.authentication.accountId).toBe(
        targetId
      );

      // Historical references resolve to the survivor, with the merge time.
      const resolution = await ctx.merges.resolveAccountId(source.accountId);
      expect(resolution?.accountId).toBe(targetId);
      expect(resolution?.mergedAt).toBe(done.receipts[0]?.at);
      expect(await ctx.merges.resolveAccountId(targetId)).toBeNull();

      // Re-running execute is idempotent.
      const again = await ctx.merges.execute({ planId: plan.planId });
      expect(again.status).toBe('completed');
      expect(again.executed).toEqual(['history', 'retire-source', 'audit']);
    } finally {
      await ctx.cleanup();
    }
  });

  it('refuses self-merges, unknown plans, and re-authentication of a merged identity (I14)', async () => {
    const ctx = await openAuthority();
    try {
      const target = await ctx.accounts.localDefault(metadata('device-a'));
      const source = await ctx.seed('side-key');
      await expect(
        ctx.merges.propose({
          sourceProof: { token: target.login.token },
          targetProof: { token: target.login.token }
        })
      ).rejects.toMatchObject({ code: 'MERGE_SAME_ACCOUNT' });
      expect(await ctx.merges.plan('no-such-plan')).toBeNull();
      await expect(
        ctx.merges.confirm({
          planId: 'no-such-plan',
          sourceProof: { token: source.token },
          targetProof: { token: target.login.token }
        })
      ).rejects.toBeInstanceOf(AccountMergeError);

      const plan = await ctx.merges.propose({
        sourceProof: { token: source.token },
        targetProof: { token: target.login.token }
      });
      await ctx.merges.confirm({
        planId: plan.planId,
        sourceProof: { token: source.token },
        targetProof: { token: target.login.token }
      });
      await ctx.merges.execute({ planId: plan.planId });

      // A retired entry cannot come back: even a brand-new session seeded for
      // the merged account resolves to nothing (status guard, I15), so it can
      // never again prove control of anything — no silent id revival.
      const revived = await seedSessionOnly(ctx.db, source.accountId);
      expect(await ctx.accounts.resolve(revived.token)).toBeNull();
      await expect(
        ctx.merges.propose({
          sourceProof: { token: revived.token },
          targetProof: { token: target.login.token }
        })
      ).rejects.toMatchObject({ code: 'MERGE_PROOF_REQUIRED' });
    } finally {
      await ctx.cleanup();
    }
  });
});

/** A second live session on an EXISTING account row (no new account). */
async function seedSessionOnly(db: SqliteOwnerDatabase, accountId: string) {
  const token = `acs_${randomBytes(32).toString('base64url')}`;
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 60 * 60_000).toISOString();
  await db.transaction([
    {
      sql: 'INSERT INTO identity_account_sessions(id,account_id,credential_version,token_hash,remember_me,expires_at,ip,user_agent,device_id,authenticated_by,created_at) VALUES (?,?,(SELECT version FROM identity_account_credentials WHERE account_id=?),0,?,?,NULL,?,(SELECT id FROM identity_login_devices WHERE account_id=? LIMIT 1),?,?)',
      params: [
        newEntityId(),
        accountId,
        accountId,
        hashSessionToken(token),
        expiresAt,
        'revived',
        accountId,
        'revived',
        now
      ]
    }
  ]);
  return { token };
}
