import {
  dropTestSchema,
  migrateTestSchema,
  testDatabaseConfigPath
} from './helpers/bounded-test-database.js';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, symlink, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { MonthlyBudgetService } from '@keeco/usage';

const suite = existsSync(testDatabaseConfigPath) ? describe : describe.skip;
suite('account budget additive migration (isolated TEST)', () => {
  it('preserves every historical amount and hold, attributes proven links only, and supports member-first registration', async () => {
    const config = await loadConfig(testDatabaseConfigPath);
    if (!config.database) throw Error('Independent TEST database required');
    const schema = `account_budget_upgrade_${randomBytes(8).toString('hex')}`;
    const directory = await mkdtemp(resolve(tmpdir(), 'keeco-budget-migrations-'));
    const pool = createPool({ ...config.database, schema }, () => {});
    const tenant = newEntityId(),
      account = newEntityId(),
      user = newEntityId(),
      orphan = newEntityId();
    const reservation = newEntityId(),
      quota = newEntityId();
    try {
      for (const file of await readdir('migrations')) {
        if (file.endsWith('.sql') && file < '0277_')
          await symlink(resolve('migrations', file), resolve(directory, file));
      }
      await migrate(pool, directory, schema);
      await pool.query(
        "INSERT INTO identity_tenants(id,name,kind) VALUES($1,'Upgrade','organization')",
        [tenant]
      );
      await pool.query('INSERT INTO identity_accounts(id) VALUES($1)', [account]);
      for (const id of [user, orphan])
        await pool.query(
          `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at)
        VALUES($1,$2,$3,'Upgrade','active','[]','!',now(),now())`,
          [id, tenant, `${id}@example.test`]
        );
      await pool.query(
        'INSERT INTO identity_account_memberships(user_id,tenant_id,account_id) VALUES($1,$2,$3)',
        [user, tenant, account]
      );
      await pool.query(
        'INSERT INTO tenant_quotas(tenant_id,member_monthly_token_limit,member_monthly_cost_limit) VALUES($1,100,10)',
        [tenant]
      );
      await pool.query(
        `INSERT INTO monthly_quotas(id,tenant_id,subject_type,subject_id,month,token_limit,cost_limit,used_tokens,used_cost,reserved_tokens,reserved_cost,created_at,updated_at)
        VALUES($1,$2,'user',$3,'2026-10',100,10,20,2.123456789012,30,3.000000000001,now(),now())`,
        [quota, tenant, user]
      );
      await pool.query(
        `INSERT INTO monthly_quota_reservations(id,tenant_id,user_id,request_id,state,currency,exchange_rate,estimated_tokens,estimated_cost)
        VALUES($1,$2,$3,'old','reserved','CNY',1,30,3.000000000001)`,
        [reservation, tenant, user]
      );
      await pool.query('INSERT INTO monthly_quota_reservation_subjects VALUES($1,$2)', [
        reservation,
        quota
      ]);
      await pool.query(
        `INSERT INTO usage_events(id,tenant_id,request_id,subject_user_id,model_id,protocol,status,prompt_tokens,completion_tokens,total_tokens,cost_decimal,currency)
        VALUES($1,$2,'prior',$3,'old-model','openai.chat','succeeded',10,10,20,2.123456789012,'CNY')`,
        [newEntityId(), tenant, user]
      );
      const tables = [
        'monthly_quotas',
        'monthly_quota_reservations',
        'monthly_quota_reservation_subjects',
        'usage_events',
        'tenant_quotas'
      ];
      const snapshots = new Map<string, { row: Record<string, unknown> }[]>();
      for (const table of tables)
        snapshots.set(table, (await pool.query(`SELECT to_jsonb(t) AS row FROM ${table} t`)).rows);
      await migrateTestSchema(pool, schema);
      await migrateTestSchema(pool, schema);
      await expect(
        pool.query(
          `INSERT INTO monthly_quota_reservations(id,tenant_id,user_id,request_id,state,currency,exchange_rate,estimated_tokens,estimated_cost)
        VALUES($1,$2,$3,'obsolete-worker','reserved','CNY',1,1,0)`,
          [newEntityId(), tenant, user]
        )
      ).rejects.toMatchObject({ code: '23514' });
      for (const table of tables) {
        const strip =
          table === 'monthly_quota_reservations' || table === 'usage_events'
            ? " - 'account_id' - 'funding_kind' - 'funding_owner_id' - 'billing_mode'"
            : '';
        const current = (await pool.query(`SELECT to_jsonb(t)${strip} AS row FROM ${table} t`))
          .rows;
        const previous = snapshots.get(table)!;
        expect(current).toHaveLength(previous.length);
        // Later additive migrations may add recovery metadata, but every original
        // amount, hold, identity and timestamp must remain byte-for-byte unchanged.
        expect(current).toMatchObject(previous);
      }
      expect(
        (await pool.query('SELECT user_id,account_id FROM billing_account_subjects')).rows
      ).toEqual([{ user_id: user, account_id: account }]);
      expect(
        (
          await pool.query(
            'SELECT account_id,funding_kind,funding_owner_id FROM monthly_quota_reservations'
          )
        ).rows[0]
      ).toEqual({ account_id: account, funding_kind: 'enterprise', funding_owner_id: tenant });
      const budget = new MonthlyBudgetService(pool, () => new Date('2026-10-18T08:00:00Z'));
      const req = {
        tenantId: tenant,
        userId: user,
        requestId: 'new',
        estimatedTokens: 51n,
        estimatedCost: '0',
        currency: 'CNY'
      };
      await expect(budget.reserve(req)).rejects.toMatchObject({ code: 'monthly_quota_exceeded' });
      await expect(budget.reserve({ ...req, userId: orphan })).rejects.toMatchObject({
        code: 'billing_subject_unavailable'
      });
      await pool.query(
        "UPDATE identity_account_memberships SET status='left',left_at=now() WHERE user_id=$1",
        [user]
      );
      const next = newEntityId();
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          'INSERT INTO identity_account_memberships(id,user_id,tenant_id,account_id,created_at) VALUES($1,$2,$3,$4,now())',
          [newEntityId(), next, tenant, account]
        );
        await client.query(
          `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at)
          VALUES($1,$2,'new@example.test','Replacement','active','[]','!',now(),now())`,
          [next, tenant]
        );
        await client.query('COMMIT');
      } finally {
        client.release();
      }
      expect(await budget.userView(tenant, next)).toMatchObject({
        accountId: account,
        usedTokens: 20,
        reservedTokens: '30',
        usedCost: '2.123456789012'
      });
      await budget.settle(tenant, reservation, { tokens: 25n, cost: '2.5' });
      expect(await budget.userView(tenant, next)).toMatchObject({
        usedTokens: 45,
        reservedTokens: '0',
        usedCost: '4.623456789012'
      });
    } finally {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
        await rm(directory, { recursive: true, force: true });
      }
    }
  }, 30000);
});
