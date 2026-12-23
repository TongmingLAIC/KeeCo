/** Real isolated local composition and UI. Synthetic provider authorization and scope responses:
 * no Feishu network calls, no model calls, no shared data or credentials. */
import assert from 'node:assert/strict';
import { sqliteEngine } from '@keeco/storage';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Browser } from 'playwright';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { SqlConnectionCoreStore } from '@keeco/connections';
import { SqlCredentialStore, credentialKey } from '@keeco/credentials';
import { startPersonalLocal } from '../../apps/api/src/local-entry.js';
const evidence = resolve(process.argv[2] ?? '.local/feishu-installation-ui');
const root = await mkdtemp(join(tmpdir(), 'keeco-feishu-install-ui-'));
await mkdir(evidence, { recursive: true });
const socket = createServer();
await new Promise<void>((done) => socket.listen(0, '127.0.0.1', done));
const port = (socket.address() as { port: number }).port;
await new Promise<void>((done) => socket.close(() => done()));
const origin = `http://127.0.0.1:${port}`;
const key = randomBytes(32),
  cookieName = `feishu_install_${process.pid}`;
let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
let browser: Browser | undefined;
const report = {
  passed: false,
  cleaned: false,
  isolated: true,
  realProvider: false,
  modelCalls: 0,
  checks: [] as string[],
  pageErrors: [] as string[],
  error: ''
};
try {
  host = await startPersonalLocal(
    configSchema.parse({
      server: { port },
      identity: { mode: 'local-default', localOrigin: origin, cookieName },
      personal: {
        dataRoot: join(root, 'data'),
        externalAgents: {
          codex: null,
          claudeCode: null,
          opencode: null,
          zcode: null,
          workbuddy: null
        }
      },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' }
    }),
    {
      admissionRuns: true,
      userTerminalHome: join(root, 'home'),
      hostKey: {
        id: 'isolated-feishu',
        state: async () => 'available',
        current: async () => ({ keyId: 'isolated-feishu', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  const boot = await host.owners.bootstrap({
    ip: '127.0.0.1',
    userAgent: 'isolated-feishu-install'
  });
  const owner = (await host.owners.current())!;
  const core = new SqlConnectionCoreStore(sqliteEngine(host.runtime.context.sqliteDatabase));
  const app = await core.saveApp({
    providerId: 'feishu',
    appType: 'personal',
    clientType: 'confidential',
    clientId: 'cli_isolated_ui',
    tenantId: owner.tenantId,
    owner: { kind: 'local-owner', id: owner.ownerId },
    redirectUris: []
  });
  const account = await core.upsertExternalAccount({
    providerId: 'feishu',
    providerAppId: app.appId,
    subject: 'ou_isolated_ui',
    tenantKey: 'isolated-tenant',
    label: '隔离验收授权'
  });
  const row = await core.insertConnection({
    connectionId: newEntityId(),
    tenantId: owner.tenantId,
    userId: owner.userId,
    providerId: 'feishu',
    providerAppId: app.appId,
    externalAccountId: account.id,
    authMethod: 'oauth-pkce',
    grantedScopes: ['calendar:calendar:read'],
    enabledOperations: [],
    status: 'active',
    credentialRevision: 1,
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    displayLabel: '隔离验收授权'
  });
  const credentials = new SqlCredentialStore(
    sqliteEngine(host.runtime.context.sqliteDatabase),
    () => host!.secrets!.box()
  );
  await credentials.modifyRecord(
    owner.tenantId,
    credentialKey('connection', row.connectionId),
    () => ({ token: 'isolated-never-a-real-provider-token' })
  );
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.addCookies([{ name: cookieName, value: boot.token, url: origin }]);
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  page.on('pageerror', (e) => report.pageErrors.push(e.message));
  const resources = await page.request.get(origin + '/api/v1/standard-plugins/installations');
  assert.equal(resources.status(), 200, await resources.text());
  const feishu = (await resources.json()).find(
    (row: { revision: { packageKey: string } }) =>
      row.revision.packageKey === '@keeco/plugins/feishu'
  );
  const base = `/api/v1/plugins/installations/${feishu.installation.id}/feishu-calendar`;
  const { feishuSource } = host.runtime.context.pluginResources;
  assert.ok(feishuSource, 'Missing Feishu installation provider');
  const { item } = await feishuSource.ensure({
    kind: 'local-owner',
    id: owner.ownerId
  });
  const itemId = item.id;
  const detail = await (await page.request.get(origin + base + '/items/' + itemId)).json();
  assert.equal(detail.installAvailable, true);
  await page.goto(origin + '/settings/capabilities/plugins?plugin=%40keeco%2Fplugins%2Ffeishu', {
    waitUntil: 'domcontentloaded'
  });
  const welcome = page.getByRole('button', { name: '先看看工作台', exact: true });
  if (await welcome.isVisible()) await welcome.click();
  const openSources = () =>
    page.getByRole('button', { name: '日历来源与授权', exact: true }).click();
  await openSources();
  await page.getByRole('button', { name: '连接日历来源', exact: true }).click();
  assert.equal(await page.getByRole('textbox', { name: '日历 ID', exact: true }).count(), 0);
  // Opening/cancelling the original authorization entry keeps the install draft.
  await page.getByRole('button', { name: '授权飞书', exact: true }).click();
  const auth = page.getByRole('dialog', { name: '飞书授权', exact: true });
  await auth.waitFor();
  await auth.getByRole('alert').waitFor();
  assert.equal(await auth.getByRole('textbox').count(), 0);
  // rc-motion starts on the next animation frame; capture after its entrance completes.
  await page.waitForTimeout(500);
  await auth.screenshot({ path: join(evidence, 'authorization-dialog.png') });
  await page.screenshot({ path: join(evidence, 'authorization-1440.png') });
  await page.keyboard.press('Escape');
  await auth.waitFor({ state: 'hidden' });
  assert.equal(await page.getByRole('textbox', { name: '日历 ID', exact: true }).count(), 0);
  report.checks.push('original_authorization_entry_and_cancel_preserve_install_draft');
  // Configure only the isolated fixture through the original application authority.
  // OAuth begin constructs a real protocol URL locally; block the outbound browser request.
  const configured = await page.request.post(origin + '/api/v1/connections/apps', {
    data: {
      providerId: 'feishu',
      appType: 'personal',
      clientType: 'confidential',
      clientId: 'cli_isolated_ui',
      clientSecret: 'isolated-not-a-provider-secret',
      redirectUris: [origin + '/api/v1/connections/oauth/callback']
    }
  });
  assert.equal(configured.status(), 200, await configured.text());
  assert.equal((await configured.json()).app.appId, app.appId);
  const outbound: string[] = [];
  await context.route('https://accounts.feishu.cn/**', async (route) => {
    outbound.push(route.request().url());
    await route.abort();
  });
  await page.getByRole('button', { name: '授权飞书', exact: true }).click();
  await auth.getByRole('button', { name: '打开授权页面', exact: true }).waitFor();
  const deadline = Date.now() + 10_000;
  while (!outbound.length && Date.now() < deadline) await page.waitForTimeout(50);
  assert.equal(outbound.length, 1);
  const authorizationUrl = new URL(outbound[0]!);
  assert.equal(authorizationUrl.origin, 'https://accounts.feishu.cn');
  assert.equal(authorizationUrl.searchParams.get('client_id'), 'cli_isolated_ui');
  assert.equal(authorizationUrl.searchParams.get('response_type'), 'code');
  assert.ok(authorizationUrl.searchParams.get('state'));
  assert.equal(authorizationUrl.searchParams.has('client_secret'), false);
  assert.equal(await auth.getByRole('textbox').count(), 0);
  await page.waitForTimeout(500);
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.screenshot({ path: join(evidence, `authorization-ready-${width}.png`) });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true
    );
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.keyboard.press('Escape');
  await auth.waitFor({ state: 'hidden' });
  for (const popup of context.pages()) if (popup !== page) await popup.close();
  assert.equal(await page.getByRole('textbox', { name: '日历 ID', exact: true }).count(), 0);
  report.checks.push('configured_app_opens_original_oauth_url_without_developer_form');

  assert.equal(await page.getByRole('combobox', { name: '外部授权', exact: true }).count(), 0);
  assert.equal(await page.getByRole('button', { name: '撤销凭据引用', exact: true }).count(), 0);
  // Drive the original OAuth callback and polling with explicit provider
  // protocol responses. Account selection is returned by the provider, never
  // picked from a KeeCo credential selector or synthesized as a UI success.
  const authorizationTransport =
    host.runtime.context.connections.registry.providerOf('feishu')!.transport!;
  authorizationTransport.prepare = async () => ({
    send: async (request) => {
      const url = new URL(request.url);
      if (url.href === 'https://accounts.feishu.cn/oauth/v3/token') {
        assert.equal(request.method, 'POST');
        return Response.json({
          code: 0,
          access_token: 'isolated-oauth-token',
          token_type: 'Bearer',
          scope: 'offline_access calendar:calendar:read',
          expires_in: 600,
          refresh_token: 'isolated-oauth-refresh',
          refresh_token_expires_in: 3600
        });
      }
      assert.equal(url.href, 'https://open.feishu.cn/open-apis/authen/v1/user_info');
      assert.equal(request.headers.get('authorization'), 'Bearer isolated-oauth-token');
      return Response.json({
        code: 0,
        data: {
          open_id: 'ou_isolated_browser_choice',
          tenant_key: 'isolated-tenant',
          name: '飞书验收账号（测试）'
        }
      });
    }
  });
  const previousConsent = outbound.length;
  await page.getByRole('button', { name: '授权飞书', exact: true }).click();
  await auth.getByRole('button', { name: '打开授权页面', exact: true }).waitFor();
  const consentDeadline = Date.now() + 10_000;
  while (outbound.length === previousConsent && Date.now() < consentDeadline)
    await page.waitForTimeout(50);
  assert.ok(outbound.length > previousConsent);
  const selectedConsent = new URL(outbound.at(-1)!);
  const callback = new URL('/api/v1/connections/oauth/callback', origin);
  callback.searchParams.set('state', selectedConsent.searchParams.get('state')!);
  callback.searchParams.set('code', 'isolated-oauth-code');
  const returned = await page.request.get(callback.href, { maxRedirects: 0 });
  assert.equal(returned.status(), 302, await returned.text());
  assert.ok(returned.headers().location?.includes('state=connected'), returned.headers().location);
  await auth.waitFor({ state: 'hidden' });
  await page.getByText('飞书验收账号（测试）', { exact: true }).waitFor();
  assert.equal(await page.getByRole('combobox', { name: '外部授权', exact: true }).count(), 0);
  report.checks.push(
    'provider_callback_selects_identity_and_binds_reference_without_a_keeco_account_selector'
  );
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.screenshot({ path: join(evidence, `install-${width}.png`) });
    const overflow = await page.evaluate(() => ({
      width: innerWidth,
      document: document.documentElement.scrollWidth,
      elements: [...document.querySelectorAll('body *')]
        .filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width && r.right > innerWidth + 1;
        })
        .map((el) => ({
          tag: el.tagName,
          class: el.className,
          width: el.getBoundingClientRect().width
        }))
        .slice(-12)
    }));
    assert.equal(overflow.document > width, false, JSON.stringify(overflow));
  }
  await page.getByRole('button', { name: '检查连接配置', exact: true }).click();
  const [committed] = await Promise.all([
    page.waitForResponse(
      (response) => response.url().includes(base + '/plans/') && response.url().endsWith('/commit')
    ),
    page.getByRole('dialog').getByRole('button', { name: '确认连接', exact: true }).click()
  ]);
  assert.equal(committed.status(), 200, await committed.text());
  const installations = await (await page.request.get(origin + base + '/installations')).json();
  const installation = installations.find((entry: { itemId: string }) => entry.itemId === itemId);
  assert.ok(installation?.id);
  for (let retry = 0; retry < 20; retry++) {
    await host.runtime.context.pluginResources.feishuHost!.tick();
    const current = await host.runtime.context.pluginResources.installations.get(
      { kind: 'local-owner', id: owner.ownerId },
      installation.id
    );
    if (current?.realizationState === 'ready') break;
  }
  const ready = await host.runtime.context.pluginResources.feishuHost!.resolve(
    { kind: 'local-owner', id: owner.ownerId },
    installation.id
  );
  assert.equal(ready.plan.graph[0]!.settings.calendarIds, undefined);
  report.checks.push('public_ui_plan_commit_and_real_preparation_ready');
  await page.reload({ waitUntil: 'domcontentloaded' });
  const sourceRow = page
    .locator('details')
    .filter({ has: page.locator('summary').filter({ hasText: installation.id.slice(-8) }) });
  const openRow = async () => {
    await openSources();
    await sourceRow.locator('summary').first().click();
  };
  await openRow();
  const previousAuthorizations = outbound.length;
  const writeRequirement = page.waitForResponse((response) =>
    response.url().includes('/feishu-authorization?operation=update')
  );
  await page.getByRole('button', { name: '修改日程授权', exact: true }).focus();
  await page.keyboard.press('Enter');
  const writeRequirementResponse = await writeRequirement;
  assert.equal(writeRequirementResponse.status(), 200, await writeRequirementResponse.text());
  await auth.getByRole('button', { name: '打开授权页面', exact: true }).waitFor();
  const writeDeadline = Date.now() + 10_000;
  while (outbound.length === previousAuthorizations && Date.now() < writeDeadline)
    await page.waitForTimeout(50);
  assert.ok(outbound.length > previousAuthorizations);
  const writeAuthorization = new URL(outbound.at(-1)!);
  assert.equal(writeAuthorization.searchParams.get('client_id'), app.clientId);
  assert.ok(
    writeAuthorization.searchParams.get('scope')?.includes('calendar:calendar.event:update')
  );
  assert.equal(
    writeAuthorization.searchParams.get('scope')?.includes('calendar:calendar.event:delete'),
    false
  );
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.screenshot({ path: join(evidence, `calendar-write-authorization-${width}.png`) });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true
    );
  }
  await page.keyboard.press('Escape');
  await auth.waitFor({ state: 'hidden' });
  await sourceRow.getByRole('button', { name: '修改日程授权' }).waitFor();
  for (const popup of context.pages()) if (popup !== page) await popup.close();
  report.checks.push(
    'write_scope_reauthorization_uses_original_application_and_preserves_permission_tab_on_cancel'
  );
  await page.getByRole('button', { name: '检查平台权限', exact: true }).focus();
  await page.keyboard.press('Enter');
  await page.getByText('尚未绑定应用身份授权，平台权限未核验。', { exact: true }).waitFor();
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.screenshot({ path: join(evidence, `platform-permissions-${width}.png`) });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true
    );
  }
  await page.getByRole('button', { name: '安装设置', exact: true }).click();
  assert.equal(
    await sourceRow
      .locator('div[tabindex="-1"]')
      .evaluate((element) => document.activeElement === element),
    true
  );
  report.checks.push(
    'platform_permissions_use_real_installed_identity_and_preserve_configuration_navigation'
  );
  // Additional visual/state coverage uses protocol data at the provider transport,
  // while references, preparation, management authorization and HTTP remain real.
  const appAccount = await core.upsertExternalAccount({
    providerId: 'feishu',
    providerAppId: app.appId,
    subject: `app:${app.clientId}`,
    tenantKey: 'isolated-tenant',
    label: '隔离应用身份'
  });
  const appConnection = await core.insertConnection({
    connectionId: newEntityId(),
    tenantId: owner.tenantId,
    userId: owner.userId,
    providerId: 'feishu',
    providerAppId: app.appId,
    externalAccountId: appAccount.id,
    authMethod: 'client-credentials',
    grantedScopes: ['tenant:tenant:readonly'],
    enabledOperations: [],
    status: 'active',
    credentialRevision: 1,
    expiresAt: new Date(Date.now() + 600000).toISOString()
  });
  await credentials.modifyRecord(
    owner.tenantId,
    credentialKey('connection', appConnection.connectionId),
    () => ({
      token: 'isolated-application-token',
      subject: appAccount.subject,
      tenant: 'isolated-tenant',
      identity: { kind: 'app', clientId: app.clientId, tenantKey: 'isolated-tenant' }
    })
  );
  const command = async (path: string, data: object) => {
    const response = await page.request.post(origin + path, { headers: { origin }, data });
    assert.equal(response.status(), 200, await response.text());
    return response.json();
  };
  const applicationReference = await command(`${base}/items/${itemId}/credential-references`, {
    configurationKey: 'applicationCredential',
    externalAuthorizationId: appConnection.connectionId
  });
  const updatedPlan = await command(`${base}/plans`, {
    itemId,
    installationId: installation.id,
    versionId: detail.version.id,
    host: 'desktop',
    versionPolicy: 'fixed',
    configuration: [
      {
        itemId,
        values: {
          ...ready.plan.graph[0]!.settings,
          applicationCredential: { secretRef: applicationReference.secretRef }
        }
      }
    ]
  });
  await command(`${base}/plans/${updatedPlan.id}/commit`, {
    idempotencyKey: 'isolated-platform-grant'
  });
  for (let retry = 0; retry < 20; retry++) {
    await host.runtime.context.pluginResources.feishuHost!.tick();
    const current = await host.runtime.context.pluginResources.installations.get(
      { kind: 'local-owner', id: owner.ownerId },
      installation.id
    );
    if (current?.realizationState === 'ready') break;
  }
  const transport = host.runtime.context.connections.registry.providerOf('feishu')!.transport!;
  transport.prepare = async () => ({
    send: async (request) => {
      assert.equal(request.url, 'https://open.feishu.cn/open-apis/application/v6/scopes');
      assert.equal(request.headers.get('authorization'), 'Bearer isolated-application-token');
      return Response.json({
        code: 0,
        data: {
          scopes: Array.from({ length: 25 }, (_, index) => ({
            scope_name: `isolated:permission:long_name_for_wrapping:${index}`,
            scope_type: index % 2 ? 'tenant' : 'user',
            grant_status: index % 3 ? 1 : 2
          }))
        }
      });
    }
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await openRow();
  await page.getByRole('button', { name: '检查平台权限', exact: true }).click();
  await page.getByText(app.clientId, { exact: true }).waitFor();
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.screenshot({ path: join(evidence, `platform-scopes-${width}.png`) });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true
    );
  }
  await page.getByRole('textbox', { name: '搜索飞书权限', exact: true }).fill('wrapping:24');
  await page.getByText('isolated:permission:long_name_for_wrapping:24', { exact: true }).waitFor();
  assert.equal(await page.locator('.plugin-resource-permission-facts > div').count(), 1);
  report.checks.push('platform_scope_identity_search_and_wrapping_use_original_management_egress');
  await sourceRow.getByRole('button', { name: '停用', exact: true }).click();
  await sourceRow.getByRole('button', { name: '启用', exact: true }).click();
  await sourceRow.getByRole('button', { name: '停用', exact: true }).waitFor();
  report.checks.push('disable_and_enable_calendar_source_preserve_provider_grant');
  await sourceRow.getByRole('button', { name: '卸载', exact: true }).click();
  await page
    .getByText('此安装的本地缓存及加密密钥将被删除；飞书原始数据和外部授权保留。', { exact: true })
    .waitFor();
  await page.getByRole('button', { name: '确认卸载', exact: true }).waitFor({ state: 'visible' });
  await page.waitForTimeout(500);
  await page
    .getByRole('button', { name: '确认卸载', exact: true })
    .screenshot({ path: join(evidence, 'uninstall-action.png') });
  await page.screenshot({ path: join(evidence, 'uninstall-320.png') });
  await page.getByRole('button', { name: '确认卸载', exact: true }).click();
  await sourceRow.waitFor({ state: 'hidden' });
  await host.runtime.context.pluginResources.feishuHost!.tick();
  assert.equal(
    (
      await host.runtime.context.pluginResources.installations.get(
        { kind: 'local-owner', id: owner.ownerId },
        installation.id
      )
    )?.realizationState,
    'uninstalled'
  );
  assert.deepEqual(
    await credentials.readRecord(owner.tenantId, credentialKey('connection', row.connectionId)),
    { token: 'isolated-never-a-real-provider-token' }
  );
  report.checks.push(
    'refresh_restores_installation_and_uninstall_preserves_provider_authorization'
  );
  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.error = String(error);
  const failedPage = browser
    ?.contexts()[0]
    ?.pages()
    .find((page) => page.url().startsWith(origin));
  if (failedPage) {
    await failedPage.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {});
    await writeFile(
      join(evidence, 'failure.txt'),
      await failedPage.locator('body').innerText()
    ).catch(() => {});
  }
  process.exitCode = 1;
} finally {
  await browser?.close();
  await host?.close();
  key.fill(0);
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
}
