import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import Fastify from 'fastify';
import { describe, it, expect } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import type { IdentityAuthentication } from '@keeco/identity';
import { MonthlyBudgetService } from '@keeco/usage';
import { registerAccountQuotaRoutes } from '../apps/api/src/account-quotas.js';

const suite = existsSync('.local/test-database.yaml') ? describe : describe.skip;
suite('account member quotas (isolated TEST)', () => {
  it('reads the linked member allowance without switching identity, excludes revoked memberships and preserves auth boundaries', async () => {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw Error('Independent TEST database required');
    const schema = `account_quotas_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    const app = Fastify();
    try {
      await migrateTestSchema(pool, schema);
      const account = newEntityId(),
        owner = newEntityId(),
        member = newEntityId(),
        personal = newEntityId(),
        enterprise = newEntityId(),
        session = newEntityId();
      await pool.query(
        "INSERT INTO identity_tenants(id,name,kind) VALUES($1,'Personal','personal'),($2,'Enterprise','organization')",
        [personal, enterprise]
      );
      for (const [id, tenant] of [
        [owner, personal],
        [member, enterprise]
      ])
        await pool.query(
          "INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES($1,$2,'quota@example.test','Member','active','[]','!',now(),now())",
          [id, tenant]
        );
      await pool.query(
        "INSERT INTO identity_accounts(id,authentication_mode,owner_user_id) VALUES($1,'account',$2)",
        [account, owner]
      );
      await pool.query(
        "INSERT INTO identity_account_credentials(account_id,email,display_name,password_hash) VALUES($1,'quota@example.test','Member','!')",
        [account]
      );
      await pool.query(
        "INSERT INTO identity_account_sessions(id,account_id,credential_version,token_hash,expires_at) VALUES($1,$2,1,$3,now()+interval '1 hour')",
        [session, account, randomBytes(32).toString('hex')]
      );
      for (const [id, tenant] of [
        [owner, personal],
        [member, enterprise]
      ])
        await pool.query(
          'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
          [id, account, tenant]
        );
      let authentication: IdentityAuthentication | null = {
        kind: 'account-session',
        accountId: account,
        sessionId: session
      };
      let allowed = true;
      registerAccountQuotaRoutes(app, {
        pool,
        resolveAuthentication: () => authentication,
        authorize: async () => allowed
      });
      // Personal use needs no billing configuration and must not return a fake zero limit.
      await pool.query(
        "UPDATE identity_account_memberships SET status='left',left_at=now() WHERE user_id=$1",
        [member]
      );
      expect((await app.inject('/api/self/v1/account-quotas')).json()).toEqual({ data: [] });
      await pool.query(
        "UPDATE identity_account_memberships SET status='linked',left_at=NULL WHERE user_id=$1",
        [member]
      );
      await pool.query(
        'INSERT INTO tenant_quotas(tenant_id,member_monthly_cost_limit) VALUES($1,10)',
        [enterprise]
      );
      await pool.query(
        "INSERT INTO monthly_quota_policies(id,tenant_id,subject_type,subject_id,token_limit,cost_limit,warning_thresholds,overage_policy,temporary_allowance_tokens,temporary_allowance_cost,status,created_at,updated_at) VALUES($1,$2,'user',$3,0,2000,ARRAY[80,90,100],'block',0,0,'active',now(),now())",
        [newEntityId(), enterprise, member]
      );
      const budget = new MonthlyBudgetService(pool);
      const held = await budget.reserve({
        tenantId: enterprise,
        userId: member,
        requestId: 'isolated-request',
        currency: 'CNY',
        estimatedTokens: 100n,
        estimatedCost: '8'
      });
      await budget.settle(enterprise, held.id, { tokens: 100n, cost: '7.416884' });
      const read = () => app.inject('/api/self/v1/account-quotas');
      const response = await read();
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().data).toHaveLength(1);
      expect(response.json().data[0]).toMatchObject({
        tenantId: enterprise,
        tenantName: 'Enterprise',
        status: 'available',
        quota: {
          subjectType: 'account',
          subjectId: account,
          costLimitCents: 200000,
          usedCostCents: 742
        }
      });
      // Caller-supplied account/tenant IDs cannot redirect the read.
      expect(
        (await app.inject('/api/self/v1/account-quotas?accountId=other&tenantId=other')).json()
      ).toEqual(response.json());
      allowed = false;
      expect((await read()).json().data[0]).toMatchObject({ status: 'unavailable' });
      allowed = true;
      await pool.query('UPDATE identity_tenants SET sso_required=true WHERE id=$1', [enterprise]);
      expect((await read()).json().data[0]).toMatchObject({ status: 'authentication_required' });
      await pool.query('UPDATE identity_tenants SET sso_required=false WHERE id=$1', [enterprise]);
      await pool.query("UPDATE identity_users SET status='suspended' WHERE id=$1", [member]);
      expect((await read()).json()).toEqual({ data: [] });
      await pool.query("UPDATE identity_users SET status='active' WHERE id=$1", [member]);
      await pool.query('DELETE FROM tenant_quotas WHERE tenant_id=$1', [enterprise]);
      expect((await read()).json().data[0]).toMatchObject({ status: 'not_configured' });
      await pool.query('UPDATE identity_account_sessions SET revoked_at=now() WHERE id=$1', [
        session
      ]);
      expect((await read()).statusCode).toBe(403);
      authentication = null;
      expect((await read()).statusCode).toBe(401);
    } finally {
      await app.close();
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    }
  }, 60000);
});
