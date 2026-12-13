/** Real host/UI/SQLite/native ToolRuntime, without model or provider calls. */
import assert from 'node:assert/strict';
import { sqliteEngine } from '@keeco/storage';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { credentialKey } from '@keeco/credentials';
import { SqlConnectionCoreStore } from '@keeco/connections';
import { startPersonalLocal } from '../../apps/api/src/local-entry.js';

const arguments_ = process.argv.slice(2);
const verifyRepositories = arguments_.includes('--repositories');
const evidence = resolve(
  arguments_.find((argument) => !argument.startsWith('--')) ?? '.local/connection-migration-ui'
);
const root = await mkdtemp(join(tmpdir(), 'keeco-migration-ui-'));
await mkdir(evidence, { recursive: true });
const report = {
  passed: false,
  cleaned: false,
  realHost: true,
  realModel: false,
  modelCalls: 0,
  providerCalls: 0,
  admission: verifyRepositories
    ? 'trusted isolated legacy and native credential fixtures'
    : 'trusted isolated legacy credential fixture',
  checks: [] as string[],
  errors: [] as string[]
};
let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
try {
  const allocator = createServer();
  await new Promise<void>((done) => allocator.listen(0, '127.0.0.1', done));
  const port = (allocator.address() as { port: number }).port;
  await new Promise<void>((done) => allocator.close(() => done()));
  const origin = `http://127.0.0.1:${port}`;
  const cookieName = `isolated_connection_${randomBytes(6).toString('hex')}`;
  const key = randomBytes(32);
  const config = configSchema.parse({
    server: { port },
    identity: { mode: 'local-default', localOrigin: origin, cookieName },
    personal: { dataRoot: join(root, 'data') },
    artifacts: { directory: join(root, 'attachments') },
    logging: { level: 'silent' },
    dev: { ui: { upstream: 'http://127.0.0.1:5173' } }
  });
  host = await startPersonalLocal(config, {
    admissionRuns: true,
    hostKey: {
      id: 'isolated-connection-ui',
      state: async () => 'available',
      current: async () => ({ keyId: 'isolated', key }),
      historical: async () => null,
      close: async () => {}
    }
  });
  const bootstrap = await host.owners.bootstrap({
    ip: '127.0.0.1',
    userAgent: 'isolated-connection-ui'
  });
  const owner = bootstrap.owner;
  const id = newEntityId();
  const credentials = host.runtime.context.credentials;
  const keyRef = credentialKey('connection', id);
  const legacy = {
    connectionId: id,
    connectorId: 'http-request',
    ownerId: owner.ownerId,
    visibility: 'personal',
    accountLabel: '历史服务',
    grantedOperations: ['get'],
    status: 'active',
    connectedAt: new Date().toISOString(),
    credentialRevision: 1,
    authorizationMethod: 'bearer',
    credential: { token: 'isolated-old-token' }
  };
  await credentials.modifyRecord(owner.tenantId, keyRef, () => legacy);
  const repositoryId = newEntityId();
  const core = new SqlConnectionCoreStore(sqliteEngine(host.runtime.context.sqliteDatabase));
  if (verifyRepositories) {
    const app = await core.saveApp({
      providerId: 'github',
      appType: 'personal',
      clientType: 'public',
      clientId: 'isolated-repository-app',
      tenantId: owner.tenantId,
      owner: { kind: 'local-owner', id: owner.ownerId },
      redirectUris: []
    });
    const external = await core.upsertExternalAccount({
      providerId: 'github',
      providerAppId: app.appId,
      subject: '123',
      tenantKey: null,
      label: '隔离仓库'
    });
    await credentials.modifyRecord(
      owner.tenantId,
      credentialKey('connection', repositoryId),
      () => ({
        provider: 'github',
        token: 'isolated-repository-token',
        externalAccountId: '123',
        login: 'isolated'
      })
    );
    await core.insertConnection({
      connectionId: repositoryId,
      tenantId: owner.tenantId,
      userId: owner.userId,
      providerId: 'github',
      providerAppId: app.appId,
      externalAccountId: external.id,
      displayLabel: '隔离仓库',
      authMethod: 'secret-input',
      grantedScopes: ['repo'],
      enabledOperations: ['repositories', 'branches'],
      status: 'active',
      credentialRevision: 1,
      expiresAt: null
    });
  }
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  context.setDefaultTimeout(20_000);
  await context.addCookies([{ name: cookieName, value: bootstrap.token, url: origin }]);
  const page = await context.newPage();
  page.on('pageerror', (error) => report.errors.push(error.message));
  await page.goto(`${origin}/profile/connections`);
  if (verifyRepositories) {
    const repositoryRow = page.locator('.profile-connections-row').filter({ hasText: '隔离仓库' });
    const repositorySwitch = repositoryRow.getByRole('checkbox', {
      name: '读取可访问的仓库',
      exact: true
    });
    await repositorySwitch.waitFor();
    assert.equal(await repositorySwitch.count(), 1);
    assert.equal(
      await repositoryRow.getByRole('checkbox', { name: '读取仓库信息', exact: true }).count(),
      1
    );
    assert.equal(
      await repositoryRow.getByRole('checkbox', { name: '读取仓库分支', exact: true }).count(),
      1
    );
    for (const name of ['读取合并请求列表', '读取合并请求详情', '读取合并请求文件差异']) {
      assert.equal(await repositoryRow.getByRole('checkbox', { name, exact: true }).count(), 1);
    }
    await page.route(`**/api/v1/connections/${repositoryId}/operations`, (route) =>
      route.abort('failed')
    );
    await repositorySwitch.focus();
    await page.keyboard.press('Space');
    await page.getByText('权限保存失败，请重试。', { exact: true }).waitFor();
    assert.equal(await repositorySwitch.isChecked(), true);
    assert.deepEqual((await core.connectionOf(repositoryId))?.enabledOperations, [
      'repositories',
      'branches'
    ]);
    await page.unroute(`**/api/v1/connections/${repositoryId}/operations`);
    await repositorySwitch.focus();
    await page.keyboard.press('Space');
    await page.getByText('权限已保存', { exact: true }).waitFor();
    assert.deepEqual((await core.connectionOf(repositoryId))?.enabledOperations, ['branches']);
    await page.reload();
    await repositorySwitch.waitFor();
    assert.equal(await repositorySwitch.isChecked(), false);
    for (const width of [1440, 390, 320]) {
      await page.setViewportSize({ width, height: 1000 });
      await repositorySwitch.scrollIntoViewIfNeeded();
      const bounds = await repositorySwitch.boundingBox();
      assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width + 1);
      await page.screenshot({
        path: join(evidence, `repository-permissions-${width}.png`),
        fullPage: true,
        animations: 'disabled'
      });
    }
    report.checks.push(
      'native and legacy repository manifests share one persisted switch per operation; keyboard failure retry and reload preserve actual permissions'
    );
  }
  const row = page.locator('.profile-connections-row').filter({ hasText: '历史服务' });
  await row.getByRole('button', { name: '重新授权', exact: true }).waitFor();
  assert.equal(await row.getByText('需要重新授权').count(), 1);
  // Real transport failure, not a fabricated successful migration response.
  await page.route(`**/api/v1/connections/${id}/migrate`, (route) => route.abort('failed'));
  await row.getByRole('button', { name: '重新授权', exact: true }).click();
  await row.getByRole('alert').waitFor();
  assert.equal(await page.getByRole('dialog', { name: '连接 HTTP 服务' }).count(), 0);
  assert.deepEqual(await credentials.readRecord(owner.tenantId, keyRef), legacy);
  await page.unroute(`**/api/v1/connections/${id}/migrate`);
  report.checks.push('failed migration keeps legacy credential and visible retry');
  await row.getByRole('button', { name: '重新授权', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '连接 HTTP 服务' });
  await dialog.getByLabel('服务地址', { exact: true }).waitFor();
  assert.equal(await dialog.getByText('访问指定服务', { exact: true }).count(), 1);
  assert.deepEqual(await credentials.readRecord(owner.tenantId, keyRef), legacy);
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.screenshot({
      path: join(evidence, `reauthorize-${width}.png`),
      fullPage: true,
      animations: 'disabled'
    });
    await page.waitForFunction(() => {
      const element = document.querySelector('[role=dialog][aria-labelledby]');
      if (!element) return false;
      const bounds = element.getBoundingClientRect();
      return bounds.x >= 0 && bounds.right <= innerWidth + 1;
    });
    const bounds = await dialog.boundingBox();
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width + 1);
    assert.ok(await dialog.getByLabel('服务地址', { exact: true }).isVisible());
    assert.ok(await dialog.getByRole('button', { name: '取消', exact: true }).isVisible());
  }
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(
    await row
      .getByRole('button', { name: '重新授权', exact: true })
      .evaluate((element) => element === document.activeElement),
    true
  );
  await page.reload();
  await row.getByRole('button', { name: '重新授权', exact: true }).waitFor();
  assert.equal(await row.getByText('需要重新授权').count(), 1);
  report.checks.push(
    'migration preserves ID/credential; cancel restores row focus and reload preserves reauthorization state'
  );
  await row.getByRole('button', { name: '重新授权', exact: true }).click();
  await dialog
    .getByLabel('服务地址', { exact: true })
    .fill('https://service-one.example/path?secret=must-not-display');
  await dialog.getByLabel('访问令牌', { exact: true }).fill('isolated-new-token');
  await dialog.getByRole('button', { name: '连接', exact: true }).click();
  await dialog.getByRole('button', { name: '完成', exact: true }).click();
  const nativeRow = page
    .locator('.profile-connections-row')
    .filter({ hasText: 'https://service-one.example' });
  await nativeRow.getByText('已连接', { exact: true }).waitFor();
  await page.reload();
  await nativeRow.getByText('已连接', { exact: true }).waitFor();
  const response = await context.request.get(`${origin}/api/v1/connections`);
  assert.equal(response.status(), 200);
  const inventory = await response.json();
  const indexed = inventory.connections.find(
    (entry: { connectionId: string }) => entry.connectionId === id
  );
  assert.equal(indexed.displayLabel, 'https://service-one.example');
  assert.equal(indexed.credentialRevision, 2);
  assert.deepEqual(indexed.enabledOperations, ['get']);
  assert.deepEqual(indexed.grantedScopes, ['http.request']);
  assert.equal(JSON.stringify(inventory).includes('must-not-display'), false);
  const archive = await host.runtime.context.sqliteDatabase.query(
    'SELECT connection_id, account_label FROM connection_legacy_migrations WHERE connection_id=?',
    [id]
  );
  assert.equal(archive.rows[0]?.['account_label'], '历史服务');
  await page.screenshot({
    path: join(evidence, 'connected-320.png'),
    fullPage: true,
    animations: 'disabled'
  });
  report.checks.push(
    'real secret-input authorization updates same ID/revision/scopes/label; archive survives; reload keeps result'
  );
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.errors.push(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
} finally {
  try {
    await browser?.close();
    await host?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    report.cleaned = true;
  } catch (error) {
    report.passed = false;
    report.errors.push(`cleanup: ${String(error)}`);
    process.exitCode = 1;
  }
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}
