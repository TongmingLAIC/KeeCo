import { postgresEngine } from '@keeco/storage';
import { accountWorld, accountCookie } from './helpers/account-world.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  ACCOUNT_ERRORS,
  NotPersonalSpaceError,
  SqlIdentityStore,
  purgePersonalHostData
} from '@keeco/identity';

/**
 * D7 account deletion (slice E): the consumer deletion right — one atomic
 * purge of a whole personal space. Endpoint-level coverage runs on the
 * in-memory store; the cascade, tombstone-audit and kind-guard invariants
 * run against real PostgreSQL.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describe('personal storage deletion and account closure', () => {
  it('requires authentication for both destructive boundaries', async () => {
    const { app } = await accountWorld(cleanup, 'purge_auth');
    for (const url of ['/api/v1/account/purge', '/api/v1/account/personal-space/delete'])
      expect((await app.inject({ method: 'POST', url })).statusCode).toBe(401);
  });
  it('deletes personal storage while preserving the account and its credentials', async () => {
    const { app, pool } = await accountWorld(cleanup, 'purge_storage');
    const registered = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'storage@example.test', password: 'Sup3rSecret!' }
    });
    expect(registered.statusCode).toBe(201);
    const cookie = accountCookie(registered);
    const before = (await app.inject({ url: '/api/v1/me', headers: { cookie } })).json();
    const purged = await app.inject({
      method: 'POST',
      url: '/api/v1/account/personal-space/delete',
      headers: { cookie }
    });
    expect(purged.statusCode, purged.body).toBe(200);
    const after = (await app.inject({ url: '/api/v1/me', headers: { cookie } })).json();
    expect(after.accountId).toBe(before.accountId);
    expect(
      (
        await pool.query(
          'SELECT count(*)::int AS n FROM identity_account_credentials WHERE account_id=$1',
          [before.accountId]
        )
      ).rows[0].n
    ).toBe(1);
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'storage@example.test', password: 'Sup3rSecret!' }
    });
    expect(login.statusCode).toBe(200);
  });
  it('requires password confirmation for whole-account closure and revokes its session', async () => {
    const { app } = await accountWorld(cleanup, 'purge_closure');
    const registered = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'closure@example.test', password: 'Sup3rSecret!' }
    });
    expect(registered.statusCode).toBe(201);
    const cookie = accountCookie(registered);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/account/purge',
          headers: { cookie },
          payload: {}
        })
      ).statusCode
    ).toBe(400);
    const closed = await app.inject({
      method: 'POST',
      url: '/api/v1/account/purge',
      headers: { cookie },
      payload: { currentPassword: 'Sup3rSecret!', confirmation: 'close-account' }
    });
    expect(closed.statusCode, closed.body).toBe(200);
    expect(closed.json().closure.status).toBe('completed');
    expect((await app.inject({ url: '/api/v1/me', headers: { cookie } })).statusCode).toBe(401);
  });
});

describePg('account purge (PostgreSQL)', () => {
  const makeWorld = () => accountWorld(cleanup, 'purge_domain');

  it('cascades the whole personal space and leaves only the platform tombstone audit', async () => {
    const { pool, identity, accounts, store } = await makeWorld();
    const email = `purge-${randomBytes(4).toString('hex')}@example.com`;
    const registered = await accounts.register({
      email,
      password: 'Sup3rSecret!',
      ip: null,
      userAgent: null
    });
    const accountId = registered.login.principal.authentication.accountId;
    const user = await store.getUser(
      await accounts.ensureOwnerContext(registered.login.principal.authentication)
    );
    if (!user) throw new Error('Missing personal owner');
    const tenantId = user.tenantId;

    // Seed the identity-domain rows a lived-in personal space accumulates.
    await pool.query(
      `INSERT INTO identity_audit_log
         (tenant_id, actor_user_id, action, resource_type, resource_id, created_at)
       VALUES ($1, $2, 'user.login', 'user', $2, now())`,
      [tenantId, user.id]
    );
    await pool.query(
      `INSERT INTO identity_external_identities
         (id, identity_user_id, legacy_user_id, provider, open_id, union_id,
          email_snapshot, display_name_snapshot, external_org_id, bound_at)
       VALUES ($1, $2, $3, 'feishu', $4, '', $5, 'Purge Me', '', now())`,
      [
        `ext_${randomBytes(6).toString('hex')}`,
        user.id,
        `legacy_${user.id}`,
        randomBytes(4).toString('hex'),
        email
      ]
    );
    await pool.query(
      `INSERT INTO identity_migration_map (legacy_user_id, identity_user_id, email, action)
       VALUES ($1, $2, $3, 'migrated')`,
      [`map_${user.id}`, user.id, email]
    );
    await pool.query(
      `INSERT INTO identity_service_accounts (id, tenant_id, name, owner_user_id)
       VALUES ($1, $2, 'purge-bot', $3)`,
      [randomBytes(6).toString('hex'), tenantId, user.id]
    );
    await pool.query(`INSERT INTO tenant_quotas (tenant_id) VALUES ($1)`, [tenantId]);

    const result = await identity.purgeOwnAccount(user.id);
    expect(result).toEqual({ ok: true });

    const count = async (sql: string, params: unknown[]): Promise<number> => {
      const r = await pool.query<{ count: string }>(sql, params);
      return Number(r.rows[0]!.count);
    };
    expect(await count('SELECT count(*) FROM identity_users WHERE id = $1', [user.id])).toBe(0);
    expect(
      await count('SELECT count(*) FROM identity_sessions WHERE user_id = $1', [user.id])
    ).toBe(0);
    expect(
      await count('SELECT count(*) FROM identity_user_roles WHERE user_id = $1', [user.id])
    ).toBe(0);
    expect(
      await count('SELECT count(*) FROM identity_external_identities WHERE identity_user_id = $1', [
        user.id
      ])
    ).toBe(0);
    expect(
      await count('SELECT count(*) FROM identity_service_accounts WHERE tenant_id = $1', [tenantId])
    ).toBe(0);
    expect(await count('SELECT count(*) FROM tenant_quotas WHERE tenant_id = $1', [tenantId])).toBe(
      0
    );
    expect(await count('SELECT count(*) FROM identity_tenants WHERE id = $1', [tenantId])).toBe(0);
    // The tenant's own audit rows die with the space…
    expect(
      await count('SELECT count(*) FROM identity_audit_log WHERE tenant_id = $1', [tenantId])
    ).toBe(0);
    // …and the only trace is the platform-anchor tombstone.
    const tombstone = await pool.query(
      `SELECT action, resource_type, resource_id, payload FROM identity_audit_log
       WHERE tenant_id = '' AND action = 'personal_space.purged' AND resource_id = $1`,
      [tenantId]
    );
    expect(tombstone.rows).toHaveLength(1);
    expect(tombstone.rows[0]!.payload).toEqual({
      tenantId,
      userId: user.id,
      accountId: expect.any(String)
    });
    // The migration map keeps its audit row, detached from the purged user.
    const map = await pool.query(
      `SELECT identity_user_id FROM identity_migration_map WHERE legacy_user_id = $1`,
      [`map_${user.id}`]
    );
    expect(map.rows[0]!.identity_user_id).toBeNull();
    // Storage deletion does not delete or replace the unified account.
    const login = await accounts.login({
      email,
      password: 'Sup3rSecret!',
      ip: null,
      userAgent: null
    });
    expect(login?.principal.authentication.accountId).toBe(accountId);
    await expect(
      accounts.register({ email, password: 'Sup3rSecret!', ip: null, userAgent: null })
    ).rejects.toMatchObject({ code: 'email_already_registered' });
  });

  it('fails closed on organization tenants: NotPersonalSpaceError, nothing deleted', async () => {
    const { pool, identity } = await makeWorld();
    const runId = randomBytes(4).toString('hex');
    const org = `tnt_it_e_org_${runId}`;
    await pool.query(`INSERT INTO identity_tenants (id, name) VALUES ($1, $2)`, [
      org,
      `Org ${runId}`
    ]);
    const store = new SqlIdentityStore(postgresEngine(pool, { detached: true }), {
      purgeHost: purgePersonalHostData
    });
    const user = await store.createUser({
      id: `usr_it_e_${runId}`,
      tenantId: org,
      email: `org-${runId}@example.com`,
      displayName: 'Org Member',
      roles: ['member'],
      passwordHash: 'unusable:it'
    });
    await expect(
      store.purgePersonalSpace({
        tenantId: org,
        userId: user.id,
        purgedAt: new Date().toISOString()
      })
    ).rejects.toBeInstanceOf(NotPersonalSpaceError);
    // Nothing was deleted.
    const users = await pool.query('SELECT count(*) FROM identity_users WHERE id = $1', [user.id]);
    expect(Number(users.rows[0]!.count)).toBe(1);
    const tenants = await pool.query('SELECT count(*) FROM identity_tenants WHERE id = $1', [org]);
    expect(Number(tenants.rows[0]!.count)).toBe(1);
    const purgeResult = await identity.purgeOwnAccount(user.id);
    expect(purgeResult.ok).toBe(false);
    if (!purgeResult.ok) expect(purgeResult.code).toBe(ACCOUNT_ERRORS.notPersonalSpace);
  });
});
