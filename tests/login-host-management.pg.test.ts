import { SqlEnterpriseAuthStore } from '../apps/api/src/storage/enterprise-auth-store.js';
import { SqlLoginHostStore } from '../apps/api/src/storage/login-host-store.js';
import { SqlBranding } from '../apps/api/src/storage/branding-store.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultProfile } from '@keeco/branding';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { SecretsBox } from '@keeco/secrets';
import { createPool, postgresEngine } from '@keeco/storage';
import { registerEnterpriseAuthRoutes } from '../apps/api/src/enterprise-auth.js';
import { registerLoginHostRoutes } from '../apps/api/src/login-hosts.js';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';

const configFile = resolve('.local/test-database.yaml');
const hosts = '/api/center/v1/settings/login-hosts';
const legacy = '/api/center/v1/settings/enterprise-auth/feishu';

describe.skipIf(!existsSync(configFile))('platform login host management', () => {
  const cleanup: (() => Promise<unknown>)[] = [];
  const historical = newEntityId();
  const secrets = new SecretsBox({ allowDevFallback: true });
  const manager = { tenantId: '', userId: 'manager' };
  let actor: typeof manager | null = manager;
  let pool: Pool;
  let app: FastifyInstance;

  beforeEach(async () => {
    const { database } = await loadConfig(configFile);
    if (!database) throw new Error('Isolated integration database required');
    const schema = 'login_host_test_' + randomBytes(8).toString('hex');
    pool = createPool(boundedTestDatabase(database, schema), () => {});
    cleanup.push(async () => {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    });
    await pool.query(`CREATE SCHEMA "${schema}"`);
    const apply = async (file: string) =>
      pool.query(await readFile(resolve('migrations', file), 'utf8'));
    await apply('0038_branding_tags.sql');
    await apply('0059_enterprise_auth_settings.sql');
    await apply('0060_login_host_settings.sql');
    await pool.query(
      "UPDATE platform_branding_profiles SET company_name='Existing brand', revision=7 WHERE host_id='default'"
    );
    await pool.query(
      "INSERT INTO platform_login_hosts(id, hostname) VALUES ($1, 'historical.example')",
      [historical]
    );
    await apply('0385_login_host_branding_profiles.sql');
    app = Fastify();
    const options = {
      pool,
      secrets,
      authorizePlatform: async (subject: typeof manager, permission: string) =>
        subject.userId === manager.userId && permission === 'tenant.manage',
      resolveActor: () => actor
    };
    registerLoginHostRoutes(app, {
      ...options,
      store: new SqlLoginHostStore(postgresEngine(pool))
    });
    registerEnterpriseAuthRoutes(app, {
      ...options,
      enterpriseAuth: new SqlEnterpriseAuthStore(postgresEngine(pool)),
      loginHosts: new SqlLoginHostStore(postgresEngine(pool)),
      authorize: async () => true
    });
    cleanup.push(() => app.close());
    await app.ready();
  });
  afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
  });

  const create = (hostname: string, extra = {}) =>
    app.inject({
      method: 'POST',
      url: hosts,
      payload: { hostname, displayName: hostname, ...extra }
    });
  const update = (hostId: string, payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: hosts + '/update?hostId=' + hostId, payload });
  const defaultHosts = async () =>
    (await pool.query('SELECT id FROM platform_login_hosts WHERE is_default')).rows.map(
      (row) => row.id
    );

  it('backfills missing brand data and preserves customized host profiles and revisions', async () => {
    const store = new SqlBranding(postgresEngine(pool, { detached: true }));
    const profile = await store.getProfile(historical);
    expect(profile).toEqual(defaultProfile(profile.updatedAt));
    expect(await store.getProfile('default')).toMatchObject({
      companyName: 'Existing brand',
      revision: 7
    });
  });

  it('requires an authenticated platform manager on all eight configuration endpoints', async () => {
    const routes = [
      ['GET', hosts],
      ['GET', hosts + '/detail?hostId=default'],
      ['POST', hosts],
      ['POST', hosts + '/update?hostId=default'],
      ['GET', hosts + '/oauth/detail?hostId=default&provider=feishu'],
      ['POST', hosts + '/oauth/update?hostId=default&provider=feishu'],
      ['GET', legacy],
      ['POST', legacy + '/update']
    ] as const;
    try {
      // Even the same platform-role holder acting within a tenant cannot manage global hosts.
      for (const subject of [
        null,
        { ...manager, tenantId: 'local' },
        { ...manager, userId: 'member' }
      ]) {
        actor = subject;
        for (const [method, url] of routes) {
          const response = await app.inject({ method, url });
          expect(response.statusCode, method + ' ' + url).toBe(subject ? 403 : 401);
        }
      }
    } finally {
      actor = manager;
    }
  });

  it('normalizes DNS and IDN hosts, rejects origins and IP aliases, and keeps the hostname immutable', async () => {
    for (const invalid of [
      'https://host.example',
      'host.example:443',
      'host.example/login',
      'a@b.example',
      'host.example?x',
      'a..b',
      '-bad.example',
      'under_score.example',
      '127.1',
      '[fe80::1%en0]',
      'a'.repeat(64) + '.example',
      Array(4).fill('a'.repeat(63)).join('.')
    ]) {
      expect((await create(invalid)).statusCode, invalid).toBe(400);
    }
    const response = await create(' BÜCHER.Example ');
    expect(response.statusCode, response.body).toBe(201);
    const { id, hostname } = response.json();
    expect(hostname).toBe('xn--bcher-kva.example');
    expect((await create(hostname)).statusCode).toBe(409);
    expect((await update(id, { hostname: 'new.example', isDefault: true })).json().error.code).toBe(
      'hostname_immutable'
    );
    expect(
      (await update(id, { hostname: 'BÜCHER.Example', displayName: 'Updated' })).statusCode
    ).toBe(200);
    await expect(
      pool.query("UPDATE platform_login_hosts SET hostname='renamed.example' WHERE id=$1", [id])
    ).rejects.toMatchObject({ code: '23514' });
    expect(
      await new SqlBranding(postgresEngine(pool, { detached: true })).getProfile(id)
    ).toMatchObject({
      companyName: 'KeeCo',
      revision: 1
    });
  });

  it('keeps one default across competing first inserts, duplicate creation, and concurrent selections', async () => {
    await pool.query('DELETE FROM platform_login_hosts');
    const firstPair = await Promise.all([create('a.example'), create('b.example')]);
    expect(firstPair.map((r) => r.statusCode)).toEqual([201, 201]);
    const firstDefault = firstPair.find((r) => r.json().isDefault)!.json().id;
    expect(await defaultHosts()).toEqual([firstDefault]);
    const duplicates = await Promise.all([
      create('c.example', { isDefault: true }),
      create('C.EXAMPLE', { isDefault: true })
    ]);
    expect(duplicates.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    const newest = duplicates.find((r) => r.statusCode === 201)!.json().id;
    expect(await defaultHosts()).toEqual([newest]);
    expect((await update(newest, { displayName: 'Keep default' })).json().isDefault).toBe(true);
    expect((await update(newest, { isDefault: false })).statusCode).toBe(409);
    const changes = await Promise.all(
      firstPair.map((r) => update(r.json().id, { isDefault: true }))
    );
    expect(changes.map((r) => r.statusCode)).toEqual([200, 200]);
    const active = await defaultHosts();
    expect(active).toHaveLength(1);
    expect(firstPair.map((r) => r.json().id)).toContain(active[0]);

    // Force the after-insert profile step to fail after clearing the previous default.
    await pool.query(
      "ALTER TABLE platform_branding_profiles ADD CONSTRAINT reject_new_profiles CHECK (company_name <> 'KeeCo') NOT VALID"
    );
    try {
      expect((await create('fail.example', { isDefault: true })).statusCode).toBe(500);
      expect(await defaultHosts()).toEqual(active);
      expect(
        (await pool.query("SELECT id FROM platform_login_hosts WHERE hostname='fail.example'"))
          .rowCount
      ).toBe(0);
    } finally {
      await pool.query(
        'ALTER TABLE platform_branding_profiles DROP CONSTRAINT reject_new_profiles'
      );
    }
  });

  it('reports Feishu readiness separately from the login switch and only for the configured host', async () => {
    const id = (await create('signin.example')).json().id;
    const save = (redirectUri: string) =>
      app.inject({
        method: 'POST',
        url: hosts + '/oauth/update?hostId=' + id + '&provider=feishu',
        payload: { enabled: true, clientId: 'test-app', clientSecret: 'test-secret', redirectUri }
      });
    const detail = async () => (await app.inject(hosts + '/detail?hostId=' + id)).json();
    for (const invalid of [
      'https://other.example/auth/callback/feishu',
      'https://signin.example/callback',
      'https://signin.example/auth/callback?provider=wecom',
      'https://signin.example/auth/callback/feishu#fragment',
      'https://signin.example/auth/callback/feishu?state=static'
    ]) {
      expect((await save(invalid)).statusCode).toBe(200);
      expect((await detail()).feishuOAuthReady).toBe(false);
    }
    expect((await save('https://signin.example/auth/callback/feishu')).statusCode).toBe(200);
    expect(await detail()).toMatchObject({ feishuEnabled: false, feishuOAuthReady: true });
    const activated = await update(id, { feishuEnabled: true });
    expect(activated.json()).toMatchObject({ feishuEnabled: true, feishuOAuthReady: true });
    const list = (await app.inject(hosts)).json().items;
    expect(list).toContainEqual(expect.objectContaining({ id, feishuOAuthReady: true }));
  });

  it('returns only saved-state flags and preserves sealed credentials on blank edits', async () => {
    const smtp = 'Qp3J-private-mail-1Xp5';
    const secret = 'Vc4N-private-client-6Kx2';
    const token = 'Mb6A-private-event-4Wp1';
    const key = 'Df8S-private-encrypt-7Rig';
    const response = await create('credentials.example', { smtpPassword: smtp });
    expect(response.statusCode, response.body).toBe(201);
    const id = response.json().id;
    const oauth = hosts + '/oauth/';
    const query = '?hostId=' + id + '&provider=feishu';
    const payload = {
      enabled: true,
      clientSecret: secret,
      eventVerificationToken: token,
      eventEncryptKey: key
    };
    const hostReads = [
      response,
      await update(id, { smtpPassword: '' }),
      await app.inject(hosts + '/detail?hostId=' + id),
      await app.inject(hosts)
    ];
    expect(hostReads[1]!.json().hasSmtpPassword).toBe(true);
    const authReads = [];
    for (const [write, read] of [
      [oauth + 'update' + query, oauth + 'detail' + query],
      [legacy + '/update', legacy]
    ] as const) {
      authReads.push(await app.inject({ method: 'POST', url: write, payload }));
      authReads.push(
        await app.inject({
          method: 'POST',
          url: write,
          payload: { clientSecret: '', eventVerificationToken: '', eventEncryptKey: '' }
        })
      );
      authReads.push(await app.inject(read));
    }
    for (const r of authReads) {
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json()).toMatchObject({
        hasClientSecret: true,
        hasEventVerificationToken: true,
        hasEventEncryptKey: true
      });
    }
    const smtpRow = (
      await pool.query('SELECT smtp_password_sealed FROM platform_login_hosts WHERE id=$1', [id])
    ).rows[0];
    expect(
      secrets.decrypt(
        smtpRow.smtp_password_sealed,
        new TextEncoder().encode('login-host-smtp-password')
      )
    ).toBe(smtp);
    const oauthRows = await pool.query(
      'SELECT client_secret_sealed, event_verification_token_sealed, event_encrypt_key_sealed FROM platform_oauth_settings WHERE host_id IN ($1,$2) AND provider=$3',
      [id, 'local', 'feishu']
    );
    expect(oauthRows.rowCount).toBe(2);
    const aad = new TextEncoder().encode('platform-oauth-secret');
    for (const row of oauthRows.rows) {
      expect(secrets.decrypt(row.client_secret_sealed, aad)).toBe(secret);
      expect(secrets.decrypt(row.event_verification_token_sealed, aad)).toBe(token);
      expect(secrets.decrypt(row.event_encrypt_key_sealed, aad)).toBe(key);
    }
    for (const r of [...hostReads, ...authReads]) {
      expect(r.body).not.toContain('Preview');
      for (const value of [smtp, secret, token, key]) {
        expect(r.body).not.toContain(value.slice(0, 4));
        expect(r.body).not.toContain(value.slice(-4));
      }
    }
  });
});
