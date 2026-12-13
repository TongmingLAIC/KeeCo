/** Actual Web composition, isolated PG/account/cookie/attachments and shared UI.
 * Feishu HTTP protocol is controlled; no real provider or model calls. */
import assert from 'node:assert/strict';
import { postgresIsolatedEngine } from '@keeco/storage';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { newEntityId } from '@keeco/ids';
import { credentialKey, SqlCredentialStore } from '@keeco/credentials';
import { SqlConnectionCoreStore } from '@keeco/connections';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { accountCookie, accountWorld } from '../../tests/helpers/account-world.js';

const evidence = resolve(process.argv[2] ?? '.local/feishu-migration-web');
await mkdir(evidence, { recursive: true });
const cleanup: (() => Promise<unknown>)[] = [];
const report = {
  passed: false,
  cleaned: false,
  realWeb: true,
  database: 'isolated PostgreSQL',
  realModel: false,
  modelCalls: 0,
  realProvider: false,
  providerCalls: 0,
  protocolRequests: [] as string[],
  checks: [] as string[],
  errors: [] as string[]
};
try {
  const masterKey = generateMasterKey();
  const world = await accountWorld(cleanup, 'feishu_migration_ui', {
    secrets: { masterKey },
    dev: { ui: { upstream: 'http://127.0.0.1:5173' } }
  });
  const origin = await world.app.listen({ port: 0, host: '127.0.0.1' });
  const password = 'Isolated-Migration-Password-123!';
  const email = 'migration-owner@example.test';
  const registration = await world.app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email, password }
  });
  assert.equal(registration.statusCode, 201, registration.body);
  const cookie = accountCookie(registration);
  const account = await world.accounts.login({ email, password, ip: null, userAgent: null });
  assert.ok(account);
  const userId = await world.accounts.ensureOwnerContext(account.principal.authentication);
  const user = await world.store.getUser(userId);
  assert.ok(user);
  const credentials = new SqlCredentialStore(
    postgresIsolatedEngine(world.pool),
    new SecretsBox({ masterKey })
  );
  const core = new SqlConnectionCoreStore(postgresIsolatedEngine(world.pool));
  const id = newEntityId();
  const key = credentialKey('connection', id);
  const legacy = {
    connectionId: id,
    connectorId: 'feishu-calendar',
    ownerAccountId: account.principal.authentication.accountId,
    visibility: 'personal',
    accountLabel: '历史飞书日历',
    grantedOperations: ['list-calendars'],
    status: 'active',
    authorizationMethod: 'oauth',
    connectedAt: '2026-10-20T00:00:00.000Z',
    credentialRevision: 3,
    credential: {
      clientId: 'cli_browser',
      clientSecret: 'isolated-app-secret',
      accessToken: 'isolated-original-token',
      refreshToken: 'isolated-original-refresh',
      expiresAt: 1792458000000,
      refreshExpiresAt: 1792544400000,
      subject: 'original-subject',
      tenant: 'original-tenant',
      label: '历史飞书日历',
      scopes: ['calendar:calendar:read'],
      tokenVersion: 'v3'
    }
  };
  await credentials.modifyRecord(user.tenantId, key, () => legacy);
  const originalSealed = (
    await world.pool.query(
      "SELECT sealed_payload FROM credential_records WHERE tenant_id=$1 AND scope='connection' AND record_id=$2",
      [user.tenantId, id]
    )
  ).rows[0].sealed_payload;
  const provider = world.built.runtime.context.connections.registry.providerOf('feishu');
  assert.ok(provider?.transport);
  let complete = false;
  provider.transport.prepare = async () => ({
    send: async (request) => {
      report.protocolRequests.push(request.url);
      if (request.url === 'https://accounts.feishu.cn/oauth/v1/device_authorization') {
        assert.equal(
          request.headers.get('authorization'),
          `Basic ${Buffer.from('cli_browser:isolated-app-secret').toString('base64')}`
        );
        const body = new URLSearchParams(await request.text());
        assert.equal(body.get('scope'), 'offline_access calendar:calendar:read');
        return Response.json({
          device_code: 'isolated-device-code',
          user_code: 'ABCD-EFGH',
          verification_uri_complete: 'https://accounts.feishu.cn/device?user_code=ABCD-EFGH',
          expires_in: 180,
          interval: 1
        });
      }
      if (request.url === 'https://accounts.feishu.cn/oauth/v3/token') {
        const body = new URLSearchParams(await request.text());
        assert.equal(body.get('client_secret'), 'isolated-app-secret');
        if (!complete) return Response.json({ error: 'authorization_pending' }, { status: 400 });
        return Response.json({
          code: 0,
          access_token: 'isolated-renewed-token',
          token_type: 'Bearer',
          expires_in: 3600,
          refresh_token: 'isolated-renewed-refresh',
          refresh_token_expires_in: 7200,
          scope: 'offline_access calendar:calendar:read'
        });
      }
      assert.equal(request.url, 'https://open.feishu.cn/open-apis/authen/v1/user_info');
      assert.equal(request.headers.get('authorization'), 'Bearer isolated-renewed-token');
      return Response.json({
        code: 0,
        data: { open_id: 'original-subject', tenant_key: 'original-tenant', name: '历史飞书日历' }
      });
    }
  });
  const browser = await chromium.launch({ headless: true });
  cleanup.push(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  context.setDefaultTimeout(20_000);
  const separator = cookie.indexOf('=');
  await context.addCookies([
    { name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: origin }
  ]);
  const page = await context.newPage();
  page.on('pageerror', (error) => report.errors.push(error.message));
  await page.goto(`${origin}/profile/connections`);
  const row = page.locator('.profile-connections-row').filter({ hasText: '历史飞书日历' });
  const reauthorize = row.getByRole('button', { name: '重新授权', exact: true });
  await reauthorize.waitFor();
  const inventory = await (await page.request.get(`${origin}/api/v1/connections`)).json();
  assert.equal(
    inventory.connections.some((entry: { kind?: string }) => entry.kind === 'device'),
    false,
    'Service connections must not include device authority rows'
  );
  const devicesResponse = await page.request.get(`${origin}/api/v1/account/devices`);
  assert.equal(devicesResponse.status(), 200);
  const devices = await devicesResponse.json();
  assert.ok(
    Array.isArray(devices.data) && devices.data.length > 0,
    'Device authority must retain the authenticated devices'
  );
  report.checks.push(
    'service inventory excludes device rows while the account device authority retains its records'
  );
  assert.equal(await core.connectionOf(id), null);
  await page.route(`**/api/v1/connections/${id}/migrate`, (route) => route.abort('failed'));
  await reauthorize.focus();
  await page.keyboard.press('Enter');
  await row.getByRole('alert').waitFor();
  assert.deepEqual(await credentials.readRecord(user.tenantId, key), legacy);
  assert.equal(await core.connectionOf(id), null);
  await page.unroute(`**/api/v1/connections/${id}/migrate`);
  await reauthorize.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: '连接 飞书', exact: true });
  await dialog.getByText('ABCD-EFGH', { exact: true }).waitFor();
  await dialog.getByText('离线访问（刷新令牌）、读取日历', { exact: true }).waitFor();
  const migrated = await core.connectionOf(id);
  assert.ok(migrated?.providerAppId && migrated.externalAccountId);
  assert.equal(migrated.status, 'reauth_required');
  assert.deepEqual(migrated.grantedScopes, []);
  assert.deepEqual(migrated.enabledOperations, ['list-calendars']);
  assert.deepEqual(await credentials.readRecord(user.tenantId, key), legacy);
  assert.deepEqual(
    (
      await world.pool.query(
        'SELECT source_sealed_payload FROM connection_legacy_migrations WHERE connection_id=$1',
        [id]
      )
    ).rows,
    [{ source_sealed_payload: originalSealed }]
  );
  report.checks.push(
    'keyboard network failure/retry preserves original credential; actual account policy and PG migrate same ID/app/subject/archive without grants'
  );
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    const cancel = dialog.getByRole('button', { name: '取消', exact: true });
    await cancel.scrollIntoViewIfNeeded();
    const bounds = await cancel.boundingBox();
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width + 1);
    await page.screenshot({
      path: join(evidence, `device-code-${width}.png`),
      fullPage: true,
      animations: 'disabled'
    });
  }
  await dialog.getByRole('button', { name: '取消', exact: true }).focus();
  await page.keyboard.press('Enter');
  await dialog.waitFor({ state: 'hidden' });
  await page.reload();
  await reauthorize.waitFor();
  assert.equal((await core.connectionOf(id))?.status, 'reauth_required');
  await reauthorize.focus();
  await page.keyboard.press('Enter');
  await dialog.getByText('ABCD-EFGH', { exact: true }).waitFor();
  complete = true;
  await dialog.getByRole('button', { name: '完成', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.reload();
  await row.getByText('已连接', { exact: true }).waitFor();
  const current = await core.connectionOf(id);
  assert.equal(current?.credentialRevision, 4);
  assert.equal(current?.providerAppId, migrated.providerAppId);
  assert.equal(current?.externalAccountId, migrated.externalAccountId);
  assert.deepEqual(current?.enabledOperations, ['list-calendars']);
  assert.deepEqual(current?.grantedScopes, ['offline_access', 'calendar:calendar:read']);
  assert.equal(
    ((await credentials.readRecord(user.tenantId, key)) as { refreshToken?: string }).refreshToken,
    'isolated-renewed-refresh'
  );
  assert.equal((await core.listApps({ providerId: 'feishu' })).length, 1);
  assert.equal((await world.pool.query('SELECT id FROM connections')).rows.length, 1);
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await row.scrollIntoViewIfNeeded();
    await page.screenshot({
      path: join(evidence, `connected-${width}.png`),
      fullPage: true,
      animations: 'disabled'
    });
  }
  report.checks.push(
    'cancel/reload/reopen retains migrated connection; device-code completion updates original ID/revision/external identity with original scope subset and one app'
  );
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.errors.push(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  let cleaned = true;
  for (const close of cleanup.reverse()) {
    try {
      await close();
    } catch (error) {
      cleaned = false;
      report.errors.push(`cleanup: ${String(error)}`);
      process.exitCode = 1;
    }
  }
  report.cleaned = cleaned;
  await writeFile(join(evidence, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report));
}
