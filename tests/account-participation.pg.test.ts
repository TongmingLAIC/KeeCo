import { temporaryConsoleSource } from './helpers/console-plugins.js';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { AccountParticipationService, SqlIdentityStore, hashPassword } from '@keeco/identity';
import { managementCookie } from './helpers/account-world.js';
import { buildApp } from '../apps/api/src/app.js';
import { HistoricalIdentityStore } from './helpers/historical-identity-store.js';

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;
function cookieOf(response: { headers: Record<string, unknown> }): string {
  const value = response.headers['set-cookie'];
  const cookie = (Array.isArray(value) ? value[0] : value) as string | undefined;
  if (!cookie) throw new Error('Expected authenticated session');
  return cookie.split(';')[0]!;
}

describePg('account participation with real authentication and PostgreSQL', () => {
  it('uses one session for personal and approved enterprise work, then leaves without losing personal models', async () => {
    const loaded = await loadConfig(databaseConfig);
    if (!loaded.database) throw new Error('Integration database is not configured');
    const schema = `account_context_${randomBytes(8).toString('hex')}`;
    const database = boundedTestDatabase(loaded.database, schema);
    const pool = createPool(database, () => {});
    const cleanup: (() => Promise<unknown>)[] = [];
    let app: FastifyInstance | undefined;
    try {
      await migrateTestSchema(pool, schema);
      const enterpriseId = newEntityId();
      const adminId = newEntityId();
      const identities = new SqlIdentityStore(postgresEngine(pool, { detached: true }));
      await identities.createUser({
        id: adminId,
        tenantId: enterpriseId,
        email: 'admin@example.test',
        displayName: 'Admin',
        roles: ['tenant_admin'],
        passwordHash: await hashPassword('admin-password-123')
      });
      const config = configSchema.parse({
        consolePlugins: await temporaryConsoleSource(cleanup),
        database,
        runtime: { tenantId: enterpriseId },
        logging: { level: 'silent' },
        secrets: { masterKey: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=' }
      });
      app = (await buildApp(config)).app;
      const registration = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: 'person@example.test', password: 'person-password-123' }
      });
      expect(registration.statusCode).toBe(201);
      const person = { cookie: cookieOf(registration) };
      const login = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: 'admin@example.test', password: 'admin-password-123' }
      });
      expect(login.statusCode).toBe(200);
      const admin = {
        cookie: await managementCookie(app, cookieOf(login), 'admin-password-123', enterpriseId),
        'x-keeco-credential-audience': 'management'
      };
      const initial = await app.inject({ url: '/api/v1/account/contexts', headers: person });
      expect(initial.statusCode).toBe(200);
      expect(initial.json().contexts).toHaveLength(1);
      const personalId = initial.json().contexts[0].id as string;
      const memoryScope = { kind: 'personal', id: initial.json().accountId };
      const memoryResponse = await app.inject({
        method: 'POST',
        url: '/api/v1/memory/records',
        headers: person,
        payload: {
          commandId: 'personal-language',
          expectedRevision: 0,
          scope: memoryScope,
          title: '语言',
          body: '请用中文回答',
          enabled: true,
          private: false
        }
      });
      expect(memoryResponse.statusCode, memoryResponse.body).toBe(200);
      const personalMemory = memoryResponse.json();

      const provider = await app.inject({
        method: 'POST',
        url: '/api/v1/model-providers?scope=own',
        headers: person,
        payload: {
          providerKey: 'personal',
          name: 'My model',
          baseUrl: 'https://example.invalid/v1',
          apiKey: 'fixture-only-key'
        }
      });
      expect(provider.statusCode).toBe(201);
      expect(provider.json().data.ownerUserId).toBe(personalId);
      const withoutManagement = await app.inject({
        method: 'POST',
        url: '/api/v1/enterprise-codes',
        headers: { cookie: cookieOf(login) },
        payload: { label: 'Join' }
      });
      expect(withoutManagement.statusCode).toBe(403);
      expect(withoutManagement.json().error.code).toBe('management_session_required');
      const issued = await app.inject({
        method: 'POST',
        url: '/api/v1/enterprise-codes',
        headers: admin,
        payload: { label: 'Join' }
      });
      expect(issued.statusCode, issued.body).toBe(201);
      const redeemed = await Promise.all(
        [0, 1].map(() =>
          app!.inject({
            method: 'POST',
            url: '/api/v1/enterprise-codes/redeem',
            headers: person,
            payload: { code: issued.json().code }
          })
        )
      );
      expect(redeemed.map((response) => response.statusCode).sort()).toEqual([201, 409]);
      const contexts = (
        await app.inject({ url: '/api/v1/account/contexts', headers: person })
      ).json();
      expect(contexts.accountId).toBe(initial.json().accountId);
      const joined = contexts.contexts.find(
        (item: { tenantId: string }) => item.tenantId === enterpriseId
      );
      expect(joined).toMatchObject({ state: 'invited', kind: 'organization' });
      const enterprise = person; // Membership adds resources to the same account.
      expect(
        (await app.inject({ url: '/api/v1/models/available', headers: enterprise })).json().data
      ).toEqual([]);
      const activated = await app.inject({
        method: 'POST',
        url: `/api/v1/users/restore?id=${joined.id}`,
        headers: admin
      });
      expect(activated.statusCode).toBe(200);

      const sharedProvider = await app.inject({
        method: 'POST',
        url: `/api/v1/model-providers?resourceTenantId=${enterpriseId}`,
        headers: admin,
        payload: {
          providerKey: 'company',
          name: 'Company model',
          baseUrl: 'https://example.invalid/v1'
        }
      });
      expect(sharedProvider.statusCode, sharedProvider.body).toBe(201);
      const sharedModel = await app.inject({
        method: 'POST',
        url: `/api/v1/models?resourceTenantId=${enterpriseId}`,
        headers: admin,
        payload: {
          providerId: sharedProvider.json().data.id,
          modelId: 'enterprise-model',
          upstreamModelId: 'upstream',
          name: 'Enterprise'
        }
      });
      expect(sharedModel.statusCode, sharedModel.body).toBe(201);
      const grant = await app.inject({
        method: 'POST',
        url: `/api/v1/model-grants?resourceTenantId=${enterpriseId}`,
        headers: admin,
        payload: { modelCatalogId: sharedModel.json().data.id, scope: 'user', subjectId: joined.id }
      });
      expect(grant.statusCode, grant.body).toBe(201);
      const [personalRead, enterpriseRead] = await Promise.all([
        app.inject({ url: '/api/v1/model-providers?scope=own', headers: person }),
        app.inject({ url: '/api/v1/models/available', headers: enterprise })
      ]);
      expect(personalRead.json().data).toMatchObject([
        { id: provider.json().data.id, ownerUserId: personalId }
      ]);
      expect(enterpriseRead.json().data).toMatchObject([{ modelId: 'enterprise-model' }]);
      // The personal administrator role cannot become an enterprise administrator.
      expect(
        (
          await app.inject({
            url: `/api/v1/model-providers?resourceTenantId=${enterpriseId}`,
            headers: enterprise
          })
        ).statusCode
      ).toBe(403);
      expect(
        (
          await app.inject({
            url: '/api/v1/models/available',
            headers: { ...person, 'x-keeco-context': adminId }
          })
        ).statusCode
      ).toBe(403);
      expect(
        (
          await app.inject({
            url: '/api/v1/models/available',
            headers: person
          })
        ).statusCode
      ).toBe(200);
      expect(
        (
          await app.inject({
            url: `/api/v1/models/available?workContextId=${personalId}`,
            headers: { ...person, 'x-keeco-context': joined.id }
          })
        ).statusCode
      ).toBe(403);

      for (const query of ['', `${joined.id}&workContextId=${joined.id}`]) {
        expect(
          (
            await app.inject({
              url: `/api/v1/models/available?workContextId=${query}`,
              headers: { ...person, 'x-keeco-context': joined.id }
            })
          ).statusCode
        ).toBe(403);
      }
      await pool.query("UPDATE identity_tenants SET status='suspended' WHERE id=$1", [
        enterpriseId
      ]);
      expect(
        (await app.inject({ url: '/api/v1/models/available', headers: enterprise })).json().data
      ).toEqual([]);
      expect(
        (await app.inject({ url: '/api/v1/models/available', headers: person })).statusCode
      ).toBe(200);
      await pool.query("UPDATE identity_tenants SET status='active' WHERE id=$1", [enterpriseId]);
      await pool.query("UPDATE identity_accounts SET status='disabled' WHERE id=$1", [
        initial.json().accountId
      ]);
      for (const headers of [person, enterprise]) {
        expect((await app.inject({ url: '/api/v1/models/available', headers })).statusCode).toBe(
          401
        );
      }
      await pool.query("UPDATE identity_accounts SET status='active' WHERE id=$1", [
        initial.json().accountId
      ]);
      await pool.query('UPDATE identity_tenants SET sso_required=true WHERE id=$1', [enterpriseId]);
      expect(
        (await app.inject({ url: '/api/v1/models/available', headers: enterprise })).json().data
      ).toEqual([]);
      expect(
        (await app.inject({ url: '/api/v1/model-providers?scope=own', headers: person })).statusCode
      ).toBe(200);
      await pool.query('UPDATE identity_tenants SET sso_required=false WHERE id=$1', [
        enterpriseId
      ]);
      // The legacy Collaboration WebSocket was retired. Assert its absence;
      // membership revocation is checked against the current HTTP/worker authority below.
      expect(
        (
          await app.inject({
            url: '/api/self/v1/collaboration-runtime-channel',
            headers: enterprise
          })
        ).statusCode
      ).toBe(404);
      const left = await app.inject({
        method: 'POST',
        url: '/api/v1/account/contexts/leave',
        headers: person,
        payload: { contextId: joined.id }
      });
      expect(left.statusCode).toBe(200);
      const memories = await app.inject({
        url: '/api/v1/memory/records?kind=personal&id=' + memoryScope.id,
        headers: person
      });
      expect(memories.json().records).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: personalMemory.id, revision: 1, body: '请用中文回答' })
        ])
      );
      expect(
        (await app.inject({ url: '/api/v1/models/available', headers: enterprise })).json().data
      ).toEqual([]);
      // Restoring the historical tenant row cannot silently rejoin an account
      // or resurrect worker liveness after the membership was explicitly left.
      await pool.query("UPDATE identity_users SET status='active' WHERE id=$1", [joined.id]);
      expect(await identities.isAccountSubjectActive(joined.id)).toBe(false);
      expect(
        (await app.inject({ url: '/api/v1/models/available', headers: enterprise })).json().data
      ).toEqual([]);
      const final = await app.inject({ url: '/api/v1/model-providers?scope=own', headers: person });
      expect(final.statusCode).toBe(200);
      expect(final.json().data).toMatchObject([{ id: provider.json().data.id }]);
      const audit = await pool.query(
        "SELECT actor_user_id,actor_kind,actor_subject_id FROM identity_audit_log WHERE action='account.context.leave'"
      );
      expect(audit.rows).toEqual([
        { actor_user_id: null, actor_kind: 'account', actor_subject_id: initial.json().accountId }
      ]);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/account/contexts/leave',
            headers: person,
            payload: { contextId: personalId }
          })
        ).statusCode
      ).toBe(409);

      // A historical email collision never establishes a participation link.
      await identities.createUser({
        id: 'same-email',
        tenantId: 'separate-company',
        email: 'separate-person@example.test',
        displayName: 'Someone',
        roles: ['member'],
        passwordHash: await hashPassword('another-password-123')
      });
      await pool.query(
        "UPDATE identity_users SET email='person@example.test' WHERE id='same-email'"
      );
      const service = new AccountParticipationService(pool);
      await identities.createUser({
        id: 'disabled-admin',
        tenantId: enterpriseId,
        email: 'disabled@example.test',
        displayName: 'Disabled administrator',
        roles: ['tenant_admin'],
        passwordHash: 'unusable:fixture'
      });
      await pool.query(
        "UPDATE identity_accounts SET status='disabled' WHERE id=(SELECT account_id FROM identity_account_memberships WHERE user_id='disabled-admin')"
      );
      await expect(service.leave(adminId, adminId)).rejects.toMatchObject({
        code: 'last_administrator'
      });
      await expect(service.resolve(personalId, 'same-email')).rejects.toMatchObject({
        code: 'context_unavailable'
      });
      expect((await service.list(personalId)).contexts).toHaveLength(2);
    } finally {
      try {
        await app?.close();
      } finally {
        try {
          await dropTestSchema(pool, schema);
        } finally {
          await pool.end();
          for (const close of cleanup) await close();
        }
      }
    }
  }, 60_000);

  it('backfills independent accounts without rewriting old subjects, passwords or sessions', async () => {
    const loaded = await loadConfig(databaseConfig);
    if (!loaded.database) throw new Error('Integration database is not configured');
    const schema = `account_backfill_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...loaded.database, schema }, () => {});
    const directory = await mkdtemp(join(tmpdir(), 'keeco-account-backfill-'));
    try {
      for (const name of await readdir(resolve('migrations'))) {
        if (/^\d{4}_.*\.sql$/.test(name) && name < '0079')
          await cp(resolve('migrations', name), join(directory, name));
      }
      await migrate(pool, directory, schema);
      const identities = new HistoricalIdentityStore(pool);
      for (const tenantId of ['one', 'two'])
        await identities.createUser({
          id: `old-${tenantId}`,
          tenantId,
          email: 'same@example.test',
          displayName: tenantId,
          roles: ['member'],
          passwordHash: 'opaque-legacy-hash'
        });
      // Seed the historical format before account/device tables existed.
      await pool.query(`INSERT INTO identity_sessions(id,user_id,tenant_id,token_hash,remember_me,created_at,expires_at,ip,user_agent)
        VALUES ('old-session','old-one','one','opaque-token-hash',false,now(),'2030-01-01T00:00:00Z',NULL,NULL)`);
      const before = await pool.query(
        "SELECT to_jsonb(u)-'memory' AS data FROM identity_users u ORDER BY id"
      );
      const sessionBefore = await pool.query('SELECT * FROM identity_sessions ORDER BY id');
      await migrate(pool, resolve('migrations'), schema, {
        allowUuidV7DataRewrite: true,
        allowRuntimeIdentityRename: true
      });
      expect(
        (await pool.query("SELECT to_jsonb(u)-'memory' AS data FROM identity_users u ORDER BY id"))
          .rows
      ).toEqual(before.rows);
      const sessionsAfter = (await pool.query('SELECT * FROM identity_sessions ORDER BY id')).rows;
      expect(
        sessionsAfter.map((row) =>
          Object.fromEntries(Object.keys(sessionBefore.rows[0]).map((key) => [key, row[key]]))
        )
      ).toEqual(sessionBefore.rows);
      expect(sessionsAfter[0].device_id).toBeTruthy(); // additive device migration
      const service = new AccountParticipationService(pool);
      const first = await service.list('old-one');
      const second = await service.list('old-two');
      expect(first.accountId).not.toBe(second.accountId);
      expect(first.contexts.map((item) => item.id)).toEqual(['old-one']);
      await expect(service.resolve('old-one', 'old-two')).rejects.toMatchObject({
        code: 'context_unavailable'
      });
      // A repeated run reports problems by rejecting; it returns nothing.
      await expect(migrateTestSchema(pool, schema)).resolves.toBeUndefined();
      // Historical billing binds this subject to its original account. An import
      // cannot delete and reuse its ID while that attribution exists.
      await expect(
        pool.query("DELETE FROM identity_users WHERE id='old-two'")
      ).rejects.toMatchObject({
        code: '23503',
        constraint: 'billing_account_subjects_user_id_fkey'
      });
      expect((await service.list('old-two')).accountId).toBe(second.accountId);
    } finally {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
        await rm(directory, { recursive: true, force: true });
      }
    }
  }, 60_000);
});
