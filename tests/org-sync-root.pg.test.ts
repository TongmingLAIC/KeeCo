import { afterEach, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { IdentityService } from '@keeco/identity';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { accountWorld, managementCookie } from './helpers/account-world.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const close of cleanup.splice(0).reverse()) await close();
});

it('refuses unverified DingTalk at the actual root without provider requests or persisted work', async () => {
  const w = await world(false);
  const response = await w.app.inject({
    method: 'POST',
    url: '/api/v1/org/sync/preview?provider=dingtalk',
    headers: w.headers,
    payload: { strategy: 'merge' }
  });
  expect(response.statusCode, response.body).toBe(503);
  expect(response.json().error).toMatchObject({
    code: 'org_source_verification_unavailable',
    message: '该应用的组织来源验证尚不可用。'
  });
  expect(w.requests).toEqual([]);
  for (const table of ['org_sync_snapshots', 'org_sync_operations', 'org_sync_teams'])
    expect(
      (await w.pool.query(`SELECT * FROM ${table} WHERE tenant_id=$1`, [w.tenantId])).rows
    ).toEqual([]);
}, 60000);

it.each([false, true])(
  'rolls back the actual root when %s source changes during apply and allows a clean retry',
  async (platform) => {
    const w = await world(platform);
    const preview = await w.app.inject({
      method: 'POST',
      url: '/api/v1/org/sync/preview?provider=feishu',
      headers: w.headers,
      payload: { strategy: 'merge' }
    });
    expect(preview.statusCode, preview.body).toBe(200);
    const sourceTable = platform ? 'platform_oauth_settings' : 'enterprise_auth_settings';
    await w.pool.query(`
      CREATE FUNCTION invalidate_root_org_source() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN UPDATE ${sourceTable} SET enabled=false; RETURN NEW; END $$;
      CREATE TRIGGER invalidate_root_org_source AFTER INSERT ON org_sync_operations
      FOR EACH ROW EXECUTE FUNCTION invalidate_root_org_source();
    `);
    const before = (
      await w.pool.query('SELECT * FROM teams WHERE tenant_id=$1 ORDER BY id', [w.tenantId])
    ).rows;
    const request = {
      method: 'POST' as const,
      url: '/api/v1/org/sync/apply?provider=feishu',
      headers: w.headers,
      payload: { strategy: 'merge', snapshotDigest: preview.json().snapshotDigest }
    };
    const refused = await w.app.inject(request);
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json().error.code).toBe('org_source_changed');
    expect(
      (await w.pool.query('SELECT * FROM teams WHERE tenant_id=$1 ORDER BY id', [w.tenantId])).rows
    ).toEqual(before);
    for (const table of ['org_sync_operations', 'org_sync_teams', 'org_import_runs'])
      expect(
        (await w.pool.query(`SELECT * FROM ${table} WHERE tenant_id=$1`, [w.tenantId])).rows
      ).toEqual([]);
    expect(
      (await w.pool.query(`SELECT enabled FROM ${sourceTable}`)).rows.every((row) => row.enabled)
    ).toBe(true);
    await w.pool.query('DROP TRIGGER invalidate_root_org_source ON org_sync_operations');
    const applied = await w.app.inject(request);
    expect(applied.statusCode, applied.body).toBe(200);
    expect(
      (await w.pool.query('SELECT * FROM org_sync_operations WHERE tenant_id=$1', [w.tenantId]))
        .rows
    ).toHaveLength(1);
    expect(
      (await w.pool.query('SELECT * FROM org_sync_teams WHERE tenant_id=$1', [w.tenantId])).rows
    ).toHaveLength(2);
    expect(w.requests).toHaveLength(5);
  },
  60000
);

async function world(platform: boolean) {
  let onRead: (() => Promise<void>) | undefined;
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
    const request = new Request(url, init),
      path = new URL(request.url).pathname;
    expect(new URL(request.url).origin).toBe('https://open.feishu.cn');
    requests.push(path);
    if (path === '/open-apis/auth/v3/tenant_access_token/internal') {
      expect(await request.json()).toEqual({
        app_id: 'directory-app',
        app_secret: 'isolated-directory-secret'
      });
      return Response.json({ code: 0, tenant_access_token: 'isolated-directory-token' });
    }
    expect(request.headers.get('authorization')).toBe('Bearer isolated-directory-token');
    if (path === '/open-apis/tenant/v2/tenant/query')
      return Response.json({ code: 0, data: { tenant: { tenant_key: 'corp-bound' } } });
    if (path === '/open-apis/contact/v3/departments/0/children') {
      await onRead?.();
      return Response.json({
        code: 0,
        data: {
          has_more: false,
          items: [
            {
              open_department_id: 'dept-engineering',
              name: 'Engineering',
              parent_department_id: '0'
            }
          ]
        }
      });
    }
    if (path === '/open-apis/contact/v3/users/find_by_department')
      return Response.json({ code: 0, data: { has_more: false, items: [] } });
    throw Error('Unexpected provider URL');
  });
  const masterKey = generateMasterKey();
  const w = await accountWorld(cleanup, 'org_source_root', { secrets: { masterKey } });
  const tenantId = newEntityId(),
    hostId = newEntityId();
  await w.pool.query(
    "INSERT INTO identity_tenants(id,name,kind,status) VALUES($1,'Bound enterprise','organization','active')",
    [tenantId]
  );
  const identity = new IdentityService({ store: w.store, tenantId });
  await identity.createUser({
    email: 'org-admin@example.test',
    password: 'Isolated-directory-123',
    displayName: 'Directory administrator',
    roles: ['tenant_admin']
  });
  const login = await w.accounts.login({
    email: 'org-admin@example.test',
    password: 'Isolated-directory-123',
    ip: null,
    userAgent: null,
    rememberMe: false
  });
  if (!login) throw Error('Isolated real account login required');
  const box = new SecretsBox({ masterKey });
  const sealed = box.encrypt(
    'isolated-directory-secret',
    new TextEncoder().encode(platform ? 'platform-oauth-secret' : 'enterprise-auth-secret')
  );
  await w.pool.query(
    "INSERT INTO enterprise_auth_settings(tenant_id,provider,enabled,corp_id,client_id,client_secret_sealed) VALUES($1,'feishu',true,'corp-bound',$2,$3)",
    [tenantId, platform ? '' : 'directory-app', platform ? null : sealed]
  );
  await w.pool.query(
    "INSERT INTO platform_login_hosts(id,hostname,display_name,feishu_enabled) VALUES($1,'login.example.test','Isolated host',true)",
    [hostId]
  );
  await w.pool.query(
    "INSERT INTO platform_oauth_settings(host_id,provider,enabled,client_id,client_secret_sealed) VALUES($1,'feishu',true,'directory-app',$2)",
    [hostId, sealed]
  );
  const headers = {
    cookie: await managementCookie(
      w.app,
      `${w.config.identity.cookieName}=${login.token}`,
      'Isolated-directory-123',
      tenantId
    ),
    host: 'login.example.test',
    origin: 'http://login.example.test',
    'x-keeco-credential-audience': 'management',
    'idempotency-key': 'apply-original'
  };
  const installed = await w.app.inject({
    method: 'POST',
    url: '/api/v1/standard-plugins/builtins/feishu/install',
    headers,
    payload: {}
  });
  expect(installed.statusCode, installed.body).toBe(200);
  expect(installed.json().scopeKind).toBe('tenant');
  const enabled = await w.app.inject({
    method: 'POST',
    url: '/api/v1/standard-plugins/installations/' + installed.json().id + '/enable',
    headers,
    payload: { expectedControlVersion: installed.json().controlVersion }
  });
  expect(enabled.statusCode, enabled.body).toBe(200);
  const change = () =>
    platform
      ? w.pool.query('UPDATE platform_oauth_settings SET enabled=false WHERE host_id=$1', [hostId])
      : w.pool.query('UPDATE enterprise_auth_settings SET enabled=false WHERE tenant_id=$1', [
          tenantId
        ]);
  return {
    ...w,
    headers,
    tenantId,
    sealed,
    installation: enabled.json(),
    requests,
    change,
    duringRead: (fn: () => Promise<void>) => {
      onRead = fn;
    }
  };
}

it.each([false, true])(
  'binds the actual %s credentials through root preview and apply, retaining completed receipts',
  async (platform) => {
    const w = await world(platform);
    const preview = await w.app.inject({
      method: 'POST',
      url: '/api/v1/org/sync/preview?provider=feishu',
      headers: w.headers,
      payload: { strategy: 'merge' }
    });
    expect(preview.statusCode, preview.body).toBe(200);
    const saved = (
      await w.pool.query('SELECT snapshot FROM org_sync_snapshots WHERE tenant_id=$1', [w.tenantId])
    ).rows[0]?.snapshot;
    expect(saved?.sourceProof).toMatchObject({
      version: 'keeco-org-source-v1',
      authority: 'keeco-enterprise-directory-v1',
      tenantId: w.tenantId,
      provider: 'feishu',
      externalOrgId: 'corp-bound',
      loginHostname: 'login.example.test'
    });
    expect(JSON.stringify(saved)).not.toContain(w.sealed);
    expect(JSON.stringify(saved)).not.toContain('isolated-directory-secret');
    const payload = { strategy: 'merge', snapshotDigest: preview.json().snapshotDigest };
    const applied = await w.app.inject({
      method: 'POST',
      url: '/api/v1/org/sync/apply?provider=feishu',
      headers: w.headers,
      payload
    });
    expect(applied.statusCode, applied.body).toBe(200);
    expect(
      (await w.pool.query('SELECT * FROM org_sync_teams WHERE tenant_id=$1', [w.tenantId])).rows
    ).toHaveLength(2);
    const teamRows = (
      await w.pool.query('SELECT * FROM teams WHERE tenant_id=$1 ORDER BY id', [w.tenantId])
    ).rows;
    await w.change();
    const replay = await w.app.inject({
      method: 'POST',
      url: '/api/v1/org/sync/apply?provider=feishu',
      headers: w.headers,
      payload
    });
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json()).toEqual({ ...applied.json(), reused: true });
    const changed = await w.app.inject({
      method: 'POST',
      url: '/api/v1/org/sync/apply?provider=feishu',
      headers: { ...w.headers, 'idempotency-key': 'new-operation' },
      payload
    });
    expect(changed.statusCode, changed.body).toBe(409);
    expect(changed.json().error.code).toBe('org_source_changed');
    expect(
      (await w.pool.query('SELECT * FROM teams WHERE tenant_id=$1 ORDER BY id', [w.tenantId])).rows
    ).toEqual(teamRows);
    expect(
      (await w.pool.query('SELECT * FROM org_sync_operations WHERE tenant_id=$1', [w.tenantId]))
        .rows
    ).toHaveLength(1);
    expect(w.requests).toHaveLength(5);
  },
  60000
);

it.each([false, true])(
  'rejects a source change during the actual %s directory read before saving a preview',
  async (platform) => {
    const w = await world(platform);
    w.duringRead(async () => {
      await w.change();
    });
    const preview = await w.app.inject({
      method: 'POST',
      url: '/api/v1/org/sync/preview?provider=feishu',
      headers: w.headers,
      payload: { strategy: 'merge' }
    });
    expect(preview.statusCode, preview.body).toBe(409);
    expect(preview.json().error.code).toBe('org_source_changed');
    expect(
      (await w.pool.query('SELECT * FROM org_sync_snapshots WHERE tenant_id=$1', [w.tenantId])).rows
    ).toEqual([]);
    expect(
      (await w.pool.query('SELECT * FROM org_sync_operations WHERE tenant_id=$1', [w.tenantId]))
        .rows
    ).toEqual([]);
  },
  60000
);

it('rechecks directory management authority after preview and before applying Feishu changes', async () => {
  const w = await world(false);
  const call = (mode: string, payload: object) =>
    w.app.inject({
      method: 'POST',
      url: '/api/v1/org/sync/' + mode + '?provider=feishu',
      headers: w.headers,
      payload
    });
  const preview = await call('preview', { strategy: 'merge' });
  expect(preview.statusCode, preview.body).toBe(200);
  const revoked = await w.pool.query(
    `DELETE FROM identity_user_roles WHERE user_id IN
     (SELECT id FROM identity_users WHERE tenant_id=$1 AND email='org-admin@example.test')`,
    [w.tenantId]
  );
  expect(revoked.rowCount).toBeGreaterThan(0);
  const response = await call('apply', {
    strategy: 'merge',
    snapshotDigest: preview.json().snapshotDigest
  });
  expect(response.statusCode, response.body).toBe(403);
  expect(
    (await w.pool.query('SELECT 1 FROM org_sync_operations WHERE tenant_id=$1', [w.tenantId]))
      .rowCount
  ).toBe(0);
  expect(
    (await w.pool.query('SELECT 1 FROM org_sync_teams WHERE tenant_id=$1', [w.tenantId])).rowCount
  ).toBe(0);
  expect(w.requests).toHaveLength(5);
}, 60000);

it('requires a new preview after the tenant disables and re-enables Feishu', async () => {
  const w = await world(false);
  const call = (url: string, payload: object) =>
    w.app.inject({ method: 'POST', url, headers: w.headers, payload });
  const operation = '/api/v1/org/sync/';
  const path = '/api/v1/standard-plugins/installations/' + w.installation.id;
  const preview = await call(operation + 'preview?provider=feishu', { strategy: 'merge' });
  expect(preview.statusCode, preview.body).toBe(200);
  const paused = await call(path + '/disable', {
    expectedControlVersion: w.installation.controlVersion
  });
  expect(paused.statusCode, paused.body).toBe(200);
  const blocked = await call(operation + 'preview?provider=feishu', { strategy: 'merge' });
  expect(blocked.statusCode, blocked.body).toBe(503);
  const resumed = await call(path + '/enable', {
    expectedControlVersion: paused.json().controlVersion
  });
  expect(resumed.statusCode, resumed.body).toBe(200);
  const stale = await call(operation + 'apply?provider=feishu', {
    strategy: 'merge',
    snapshotDigest: preview.json().snapshotDigest
  });
  expect(stale.statusCode, stale.body).toBe(409);
  expect(
    (await w.pool.query('SELECT 1 FROM org_sync_operations WHERE tenant_id=$1', [w.tenantId]))
      .rowCount
  ).toBe(0);
  expect(w.requests).toHaveLength(5);
}, 60000);
