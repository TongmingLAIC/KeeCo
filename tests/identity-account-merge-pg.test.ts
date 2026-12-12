import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { createPool, postgresEngine } from '@keeco/storage';
import {
  AccountMergeError,
  SqlAccountIdentityStore,
  AccountMergeStore,
  hashSessionToken,
  type AccountMergeTokenResolver
} from '@keeco/identity';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

type Pool = ReturnType<typeof createPool>;

/**
 * PostgreSQL twin of the account merge protocol (matrix R46, owner A02;
 * ruling `a01-ruling-a02-g4-g5.md` §二.2). Same judgment table, error codes,
 * state machine, receipt vocabulary and audit actions as
 * `tests/personal-local-account-merge.test.ts`; the only allowed divergence is
 * the concurrency primitive (row locks + CAS instead of `coordinate`).
 *
 * Groups mirror the SQLite anchors: I04 (nothing changes before confirmation,
 * either side cancels, cancelled plans never execute), I14 (both proofs, stale
 * and swapped refusals, no revival of a merged identity), I15 (receipted
 * steps, retired source without permission union), plus forward recovery,
 * the 16-hop resolution cap and concurrent execution under `FOR UPDATE`.
 *
 * PG-backed, sources only — never executed during development; runs in A05's
 * isolated verification against a throwaway schema. Skips silently without
 * `.local/test-database.yaml`.
 */
const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function world(): Promise<{ pool: Pool; schema: string }> {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing test database');
  const schema = `identity_account_merge_${randomBytes(8).toString('hex')}`;
  const pool = createPool({ ...config.database, schema }, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await migrateTestSchema(pool, schema);
  return { pool, schema };
}

interface Authority {
  pool: Pool;
  accounts: SqlAccountIdentityStore;
  merges: AccountMergeStore;
  seed: (deviceKey: string) => Promise<{ accountId: string; token: string; deviceId: string }>;
}

async function authority(): Promise<Authority> {
  const { pool } = await world();
  const accounts = new SqlAccountIdentityStore(postgresEngine(pool, { detached: true }), {
    sessionTtlMs: 10 * 60_000,
    rememberMeTtlMs: 60 * 60_000
  });
  // The merge store resolves identity ONLY through the account authority.
  const resolver: AccountMergeTokenResolver = async (token) => {
    const principal = await accounts.resolve(token);
    return principal ? { accountId: principal.authentication.accountId } : null;
  };
  const merges = new AccountMergeStore(postgresEngine(pool, { detached: true }), resolver);
  return { pool, accounts, merges, seed: (deviceKey: string) => seedAccount(pool, deviceKey) };
}

/**
 * Seeds a complete account (rows + device + generation + live session) — the
 * shape a migrated/claimed identity arrives with. `account` mode is what
 * `SqlAccountIdentityStore.resolve` requires; `'legacy'` is the honest
 * provenance for a pre-existing session (the twin `'claim-import'` value is
 * asserted separately against the widened CHECK).
 */
async function seedAccount(
  pool: Pool,
  deviceKey: string
): Promise<{ accountId: string; token: string; deviceId: string }> {
  const accountId = newEntityId();
  const deviceId = newEntityId();
  const token = `acs_${randomBytes(32).toString('base64url')}`;
  const now = new Date();
  const expiresAt = new Date(Date.now() + 60 * 60_000);
  await pool.query(
    `INSERT INTO identity_accounts(id,status,authentication_mode,created_at)
     VALUES ($1,'active','account',$2)`,
    [accountId, now]
  );
  await pool.query(
    `INSERT INTO identity_account_credentials
       (account_id,email,display_name,password_hash,version,created_at,updated_at)
     VALUES ($1,$2,'side','unusable:side',1,$3,$3)`,
    [accountId, `side.${accountId}@merge.pg.test`, now]
  );
  await pool.query(
    `INSERT INTO identity_login_devices
       (id,account_id,key_hash,user_agent,first_ip,last_ip,first_login_at,last_login_at,last_seen_at,is_primary)
     VALUES ($1,$2,$3,'seeded',NULL,NULL,$4,$4,$4,true)`,
    [deviceId, accountId, hashSessionToken(deviceKey), now]
  );
  await pool.query(
    `INSERT INTO identity_device_credential_generations
       (id,device_id,generation,key_hash,issued_at,expires_at,issued_via,retired_at)
     VALUES ($1,$2,1,$3,$4,NULL,'seed',NULL)`,
    [newEntityId(), deviceId, hashSessionToken(`${deviceKey}:generation`), now]
  );
  await pool.query(
    `INSERT INTO identity_account_sessions
       (id,account_id,credential_version,token_hash,remember_me,expires_at,ip,user_agent,device_id,authenticated_by,created_at)
     VALUES ($1,$2,1,$3,false,$4,NULL,'seeded',$5,'legacy',$6)`,
    [newEntityId(), accountId, hashSessionToken(token), expiresAt, deviceId, now]
  );
  return { accountId, token, deviceId };
}

/** A second live session on an EXISTING account row (no new account). */
async function seedSessionOnly(pool: Pool, accountId: string): Promise<{ token: string }> {
  const token = `acs_${randomBytes(32).toString('base64url')}`;
  const now = new Date();
  await pool.query(
    `INSERT INTO identity_account_sessions
       (id,account_id,credential_version,token_hash,remember_me,expires_at,ip,user_agent,device_id,authenticated_by,created_at)
     VALUES ($1,$2,(SELECT version FROM identity_account_credentials WHERE account_id=$2),$3,false,$4,NULL,'revived',
             (SELECT id FROM identity_login_devices WHERE account_id=$2 LIMIT 1),'legacy',$5)`,
    [newEntityId(), accountId, hashSessionToken(token), new Date(Date.now() + 60 * 60_000), now]
  );
  return { token };
}

describePg('data: account merge PG twin', () => {
  it('changes nothing before confirmation and either side may cancel (I04)', async () => {
    const ctx = await authority();
    const target = await ctx.seed('target-device');
    const side = await ctx.seed('side-key');
    const plan = await ctx.merges.propose({
      sourceProof: { token: side.token },
      targetProof: { token: target.token }
    });
    expect(plan.status).toBe('proposed');
    expect(plan.sourceAccountId).toBe(side.accountId);
    expect(plan.targetAccountId).toBe(target.accountId);
    expect(plan.receipts).toEqual([]);
    // Proposing changed nothing: both sides still resolve.
    expect((await ctx.accounts.resolve(side.token))?.authentication.accountId).toBe(side.accountId);
    expect((await ctx.accounts.resolve(target.token))?.authentication.accountId).toBe(
      target.accountId
    );
    expect(await ctx.merges.resolveAccountId(side.accountId)).toBeNull();

    // Before execution, the source side alone can cancel with zero effects.
    const cancelled = await ctx.merges.cancel({
      planId: plan.planId,
      proof: { token: side.token }
    });
    expect(cancelled.status).toBe('cancelled');
    expect((await ctx.accounts.resolve(side.token))?.authentication.accountId).toBe(side.accountId);
    await expect(ctx.merges.execute({ planId: plan.planId })).rejects.toMatchObject({
      code: 'MERGE_INVALID_STATE'
    });
    // The audit vocabulary is the twin's, verbatim — propose only, never a
    // completion for a plan that was cancelled.
    const actions = (
      await ctx.pool.query(
        `SELECT action FROM identity_audit_log WHERE resource_id=$1 ORDER BY action`,
        [plan.planId]
      )
    ).rows.map((row) => String(row['action']));
    expect(actions).toEqual(['account.merge.propose']);
  });

  it('requires both proofs to confirm and refuses stale or swapped proofs (I14)', async () => {
    const ctx = await authority();
    const target = await ctx.seed('target-device');
    const source = await ctx.seed('side-key');
    const other = await ctx.seed('other-key');
    const staleSide = await ctx.seed('stale-key');
    await ctx.accounts.logout(staleSide.token);
    const plan = await ctx.merges.propose({
      sourceProof: { token: source.token },
      targetProof: { token: target.token }
    });
    // A logged-out token is not a proof of anything.
    await expect(
      ctx.merges.confirm({
        planId: plan.planId,
        sourceProof: { token: staleSide.token },
        targetProof: { token: target.token }
      })
    ).rejects.toMatchObject({ code: 'MERGE_PROOF_REQUIRED' });
    // Swapped sides are a mismatch, not an implicit direction change.
    await expect(
      ctx.merges.confirm({
        planId: plan.planId,
        sourceProof: { token: target.token },
        targetProof: { token: other.token }
      })
    ).rejects.toMatchObject({ code: 'MERGE_PROOF_MISMATCH' });
    const confirmed = await ctx.merges.confirm({
      planId: plan.planId,
      sourceProof: { token: source.token },
      targetProof: { token: target.token }
    });
    expect(confirmed.status).toBe('confirmed');
    expect(confirmed.receipts).toEqual([]);
    expect(await ctx.accounts.resolve(source.token)).not.toBeNull();
  });

  it('executes receipted steps, retires the replaced entry, and merges no permissions (I15)', async () => {
    const ctx = await authority();
    const target = await ctx.seed('target-device');
    const source = await ctx.seed('source-device');
    const plan = await ctx.merges.propose({
      sourceProof: { token: source.token },
      targetProof: { token: target.token }
    });
    await ctx.merges.confirm({
      planId: plan.planId,
      sourceProof: { token: source.token },
      targetProof: { token: target.token }
    });
    const done = await ctx.merges.execute({ planId: plan.planId });
    expect(done.status).toBe('completed');
    expect(done.executed).toEqual(['history', 'retire-source', 'audit']);
    expect(done.receipts.map((receipt) => receipt.step)).toEqual([
      'history',
      'retire-source',
      'audit'
    ]);

    // The replaced entry is cleaned but keeps its rows for audit.
    expect(await ctx.accounts.resolve(source.token)).toBeNull();
    const status = (
      await ctx.pool.query('SELECT status FROM identity_accounts WHERE id=$1', [source.accountId])
    ).rows[0]?.['status'];
    expect(String(status)).toBe('merged');
    const credential = (
      await ctx.pool.query(
        'SELECT password_hash FROM identity_account_credentials WHERE account_id=$1',
        [source.accountId]
      )
    ).rows[0]?.['password_hash'];
    expect(String(credential)).toBe('unusable:merged');
    const liveGenerations = (
      await ctx.pool.query(
        `SELECT count(*)::int AS n FROM identity_device_credential_generations g
           JOIN identity_login_devices d ON d.id=g.device_id
          WHERE d.account_id=$1 AND g.retired_at IS NULL`,
        [source.accountId]
      )
    ).rows[0]?.['n'];
    expect(Number(liveGenerations)).toBe(0);

    // The survivor is untouched.
    expect((await ctx.accounts.resolve(target.token))?.authentication.accountId).toBe(
      target.accountId
    );

    // Historical references resolve to the survivor with the merge time.
    const resolution = await ctx.merges.resolveAccountId(source.accountId);
    expect(resolution?.accountId).toBe(target.accountId);
    expect(resolution?.mergedAt).toBe(done.receipts[0]?.at);
    expect(await ctx.merges.resolveAccountId(target.accountId)).toBeNull();

    // Re-running execute is idempotent and the plan reads back.
    const again = await ctx.merges.execute({ planId: plan.planId });
    expect(again.status).toBe('completed');
    expect(again.executed).toEqual(['history', 'retire-source', 'audit']);
    const stored = await ctx.merges.plan(plan.planId);
    expect(stored?.status).toBe('completed');
    expect(stored?.receipts).toHaveLength(3);

    // Completion audit is the twin action, once.
    const completions = (
      await ctx.pool.query(
        `SELECT count(*)::int AS n FROM identity_audit_log WHERE action='account.merge.complete'`
      )
    ).rows[0]?.['n'];
    expect(Number(completions)).toBe(1);
  });

  it('refuses self-merges, unknown plans, and re-authentication of a merged identity (I14)', async () => {
    const ctx = await authority();
    const target = await ctx.seed('target-device');
    const source = await ctx.seed('side-key');
    await expect(
      ctx.merges.propose({
        sourceProof: { token: target.token },
        targetProof: { token: target.token }
      })
    ).rejects.toMatchObject({ code: 'MERGE_SAME_ACCOUNT' });
    expect(await ctx.merges.plan(newEntityId())).toBeNull();
    await expect(
      ctx.merges.confirm({
        planId: newEntityId(),
        sourceProof: { token: source.token },
        targetProof: { token: target.token }
      })
    ).rejects.toBeInstanceOf(AccountMergeError);

    const plan = await ctx.merges.propose({
      sourceProof: { token: source.token },
      targetProof: { token: target.token }
    });
    await ctx.merges.confirm({
      planId: plan.planId,
      sourceProof: { token: source.token },
      targetProof: { token: target.token }
    });
    await ctx.merges.execute({ planId: plan.planId });

    // A retired entry cannot come back: a brand-new session on the merged
    // account resolves to nothing (status guard) and proves no control.
    const revived = await seedSessionOnly(ctx.pool, source.accountId);
    expect(await ctx.accounts.resolve(revived.token)).toBeNull();
    await expect(
      ctx.merges.propose({
        sourceProof: { token: revived.token },
        targetProof: { token: target.token }
      })
    ).rejects.toMatchObject({ code: 'MERGE_PROOF_REQUIRED' });
  });

  it('resumes forward after an interrupted step instead of repeating side effects', async () => {
    const ctx = await authority();
    const target = await ctx.seed('target-device');
    const source = await ctx.seed('side-key');
    const plan = await ctx.merges.propose({
      sourceProof: { token: source.token },
      targetProof: { token: target.token }
    });
    await ctx.merges.confirm({
      planId: plan.planId,
      sourceProof: { token: source.token },
      targetProof: { token: target.token }
    });
    // Crash after the history step: its row and receipt are already durable.
    const at = new Date().toISOString();
    await ctx.pool.query(
      `INSERT INTO identity_account_id_history(old_account_id,new_account_id,plan_id,merged_at)
       VALUES ($1,$2,$3,$4)`,
      [source.accountId, target.accountId, plan.planId, at]
    );
    await ctx.pool.query(
      `INSERT INTO identity_account_merge_receipts(plan_id,step,status,at,detail)
       VALUES ($1,'history','done',$2,'{"sourceAccountId":"resumed"}'::jsonb)`,
      [plan.planId, at]
    );

    const resumed = await ctx.merges.execute({ planId: plan.planId });
    expect(resumed.status).toBe('completed');
    expect(resumed.receipts).toHaveLength(3);
    // The skipped step kept its original receipt detail — not rewritten.
    expect(resumed.receipts[0]?.detail).toEqual({ sourceAccountId: 'resumed' });
    const historyRows = (
      await ctx.pool.query(
        'SELECT count(*)::int AS n FROM identity_account_id_history WHERE plan_id=$1',
        [plan.planId]
      )
    ).rows[0]?.['n'];
    expect(Number(historyRows)).toBe(1);
    expect(await ctx.accounts.resolve(source.token)).toBeNull();
  });

  it('walks at most 16 hops of merged ids and keeps the first merge time', async () => {
    const ctx = await authority();
    // 18 accounts ⇒ 17 history hops: enough for the cap to actually truncate.
    const chain = Array.from({ length: 18 }, () => newEntityId());
    const planId = newEntityId();
    const base = Date.parse('2026-10-18T00:00:00.000Z');
    for (const id of chain) {
      await ctx.pool.query(
        `INSERT INTO identity_accounts(id,status,authentication_mode,created_at)
         VALUES ($1,'active','account',now())`,
        [id]
      );
    }
    await ctx.pool.query(
      `INSERT INTO identity_account_merge_plans
         (id,source_account_id,target_account_id,status,proposed_at)
       VALUES ($1,$2,$3,'completed',now())`,
      [planId, chain[0], chain[1]]
    );
    for (let hop = 0; hop < chain.length - 1; hop += 1) {
      await ctx.pool.query(
        `INSERT INTO identity_account_id_history(old_account_id,new_account_id,plan_id,merged_at)
         VALUES ($1,$2,$3,$4)`,
        [chain[hop], chain[hop + 1], planId, new Date(base + hop * 1000).toISOString()]
      );
    }
    // 17 hops exist; the walk stops after 16 of them (chain[0] → chain[16])
    // and reports the FIRST hop's time, not the last.
    expect(await ctx.merges.resolveAccountId(chain[0]!)).toEqual({
      accountId: chain[16],
      mergedAt: new Date(base).toISOString()
    });
    // Exactly 16 hops still resolve fully: chain[1] → chain[17].
    expect(await ctx.merges.resolveAccountId(chain[1]!)).toEqual({
      accountId: chain[17],
      mergedAt: new Date(base + 1000).toISOString()
    });
    // One hop for the penultimate link; a live endpoint has no history.
    expect((await ctx.merges.resolveAccountId(chain[16]!))?.accountId).toBe(chain[17]);
    expect(await ctx.merges.resolveAccountId(chain[17]!)).toBeNull();
  });

  it('serializes concurrent execution under the plan row lock (one receipt per step)', async () => {
    const ctx = await authority();
    const target = await ctx.seed('target-device');
    const source = await ctx.seed('side-key');
    const plan = await ctx.merges.propose({
      sourceProof: { token: source.token },
      targetProof: { token: target.token }
    });
    await ctx.merges.confirm({
      planId: plan.planId,
      sourceProof: { token: source.token },
      targetProof: { token: target.token }
    });
    const [first, second] = await Promise.all([
      ctx.merges.execute({ planId: plan.planId }),
      ctx.merges.execute({ planId: plan.planId })
    ]);
    expect(first.status).toBe('completed');
    expect(second.status).toBe('completed');
    const receipts = (
      await ctx.pool.query(
        'SELECT step FROM identity_account_merge_receipts WHERE plan_id=$1 ORDER BY step',
        [plan.planId]
      )
    ).rows.map((row) => String(row['step']));
    expect(receipts.sort()).toEqual(['audit', 'history', 'retire-source']);
    const history = (
      await ctx.pool.query(
        'SELECT count(*)::int AS n FROM identity_account_id_history WHERE plan_id=$1',
        [plan.planId]
      )
    ).rows[0]?.['n'];
    expect(Number(history)).toBe(1);
    const completions = (
      await ctx.pool.query(
        `SELECT count(*)::int AS n FROM identity_audit_log WHERE action='account.merge.complete'`
      )
    ).rows[0]?.['n'];
    expect(Number(completions)).toBe(1);
  });

  it('accepts the widened twin vocabularies (merged status, claim-import provenance)', async () => {
    const ctx = await authority();
    const account = await ctx.seed('vocab-device');
    // `0280` widened both CHECKs additively; the values are contract, not a
    // mapping onto 'disabled'/'password'.
    await ctx.pool.query(`UPDATE identity_accounts SET status='merged' WHERE id=$1`, [
      account.accountId
    ]);
    await ctx.pool.query(
      `UPDATE identity_account_sessions SET authenticated_by='claim-import'
        WHERE account_id=$1`,
      [account.accountId]
    );
    const row = (
      await ctx.pool.query(
        `SELECT a.status AS status, s.authenticated_by AS authenticated_by
           FROM identity_accounts a JOIN identity_account_sessions s ON s.account_id=a.id
          WHERE a.id=$1`,
        [account.accountId]
      )
    ).rows[0];
    expect(String(row?.['status'])).toBe('merged');
    expect(String(row?.['authenticated_by'])).toBe('claim-import');
  });
});
