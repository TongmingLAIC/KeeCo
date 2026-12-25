/* global document, innerWidth */
// Production UI/API, isolated SQLite/attachments/cookie, authorized real model only.
import { acceptancePath } from './acceptance-location.mjs';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { chromium } from 'playwright';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
import { allocateLoopbackPort } from '../../apps/desktop/dist/config-bootstrap.js';
import { openConnectedCodingModel } from './connected-coding-model.ts';
import { pluginTool } from '../lib/plugin-tools.mjs';
const { DesktopExternalAgentLibrary } = await pluginTool('agents.desktop');
const require = createRequire(resolve('src/client/package.json'));
const { createServer } = await import(require.resolve('vite'));
const evidence = resolve(process.argv[2] ?? '.local/first-use-model-real');
const root = await mkdtemp(join(tmpdir(), 'keeco-first-use-'));
const uiOnly = process.argv.includes('--ui-only');
const report = { passed: false, cleaned: false, realModel: !uiOnly, checks: [], errors: [] };
let host, provider, browser, vite, page;
await mkdir(evidence, { recursive: true });
acceptance: try {
  vite = await createServer({
    root: resolve('src/client'),
    configFile: resolve('src/client/vite.config.ts'),
    cacheDir: join(root, 'vite'),
    server: {
      host: '127.0.0.1',
      port: await allocateLoopbackPort(),
      strictPort: false,
      hmr: false,
      watch: null
    }
  });
  await vite.listen();
  const port = await allocateLoopbackPort(),
    origin = `http://127.0.0.1:${port}`;
  const key = randomBytes(32),
    cookieName = `first_use_${randomBytes(6).toString('hex')}`;
  host = await startPersonalLocal(
    configSchema.parse({
      server: { port },
      identity: { mode: 'local-default', localOrigin: origin, cookieName },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' },
      dev: { ui: { upstream: vite.resolvedUrls.local[0].replace(/\/$/, '') } }
    }),
    {
      admissionRuns: true,
      nativeAgentLibrary: new DesktopExternalAgentLibrary(root),
      userTerminalHome: root,
      hostKey: {
        id: 'isolated-first-use',
        state: async () => 'available',
        current: async () => ({ keyId: 'isolated-first-use', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  context.setDefaultTimeout(60_000);
  const bootstrap = await context.request.post(origin + '/api/v1/auth/local-host', {
    headers: {
      origin,
      'x-keeco-local-bootstrap': '1',
      'x-keeco-local-proof': host.issueLocalBootstrapProof()
    }
  });
  assert.equal(bootstrap.status(), 200);
  assert.equal((await bootstrap.json()).kind, 'local-owner');
  const api = async (path, body) => {
    const response =
      body === undefined
        ? await context.request.get(origin + path)
        : await context.request.post(origin + path, { headers: { origin }, data: body });
    assert.ok(response.ok(), `${path}: ${response.status()}`);
    return response.json();
  };
  assert.equal((await api('/api/v1/models/check', {})).status, 'empty');
  page = await context.newPage();
  page.on('pageerror', (e) => report.errors.push(e.message));
  report.api = [];
  page.on('response', async (response) => {
    const path = new URL(response.url()).pathname;
    if (
      response.request().method() === 'POST' &&
      (path.includes('/models') || path.includes('/maas/') || path.includes('model-preference'))
    ) {
      const result = await response.json().catch(() => ({}));
      report.api.push({
        path,
        status: response.status(),
        code: result.error?.code,
        result: result.status
      });
    }
  });
  await page.goto(origin + '/', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: '个人使用', exact: true }).waitFor();
  await page.getByRole('heading', { name: '欢迎使用 KeeCo', exact: true }).focus();
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await page.screenshot({ path: join(evidence, `choices-${width}.png`) });
  }
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: join(evidence, 'choices-dark.png') });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.keyboard.press('Escape');
  await page
    .getByRole('heading', { name: '欢迎使用 KeeCo', exact: true })
    .waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.getByRole('button', { name: '创建第一个项目', exact: true }).count(), 0);
  await page.locator('.agent-home-voice').waitFor({ state: 'visible' });
  await page.getByRole('textbox', { name: '消息输入' }).fill('保留输入草稿');
  await page.screenshot({ path: join(evidence, 'mobile-home.png') });
  await page.getByRole('button', { name: '展开导航', exact: true }).click();
  await page
    .locator('.sess-project-nav')
    .getByRole('button', { name: '新建项目', exact: true })
    .click();
  await page.getByLabel('项目名称', { exact: true }).fill('隔离首页验收');
  await page.getByRole('button', { name: '创建项目', exact: true }).click();
  await page.getByRole('dialog', { name: '新建项目', exact: true }).waitFor({ state: 'hidden' });
  await page.goto(origin);
  await page.getByRole('button', { name: '展开导航', exact: true }).click();
  await page.getByText('隔离首页验收', { exact: true }).filter({ visible: true }).first().waitFor();
  await page.screenshot({ path: join(evidence, 'mobile-project-created.png') });
  await page
    .getByRole('complementary', { name: '主导航' })
    .getByRole('button', { name: '收起导航', exact: true })
    .click();
  await page.setViewportSize({ width: 320, height: 844 });
  await page.locator('.agent-home-voice').waitFor({ state: 'visible' });
  await page.screenshot({ path: join(evidence, 'mobile-home-320.png') });
  report.checks.push(
    'mobile standard project creation persists and voice entry visible at 390/320'
  );
  await page.reload();
  await page.getByRole('textbox', { name: '消息输入' }).waitFor();
  assert.equal(await page.getByRole('heading', { name: '欢迎使用 KeeCo', exact: true }).count(), 0);
  await page.goto(origin + '/welcome');
  await page.getByRole('button', { name: '个人使用', exact: true }).waitFor();
  report.checks.push('dark_theme_dismissal_persists_and_explicit_setup_reopens');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole('button', { name: '连接企业资源', exact: true }).click();
  await page.getByRole('button', { name: '使用已有邀请' }).click();
  await page.getByLabel('连接码或企业邀请', { exact: true }).waitFor();
  await page.screenshot({ path: join(evidence, 'enterprise-desktop.png') });
  await page.getByLabel('连接码或企业邀请', { exact: true }).fill('invalid-connection');
  await page.getByRole('button', { name: '继续', exact: true }).click();
  await page
    .getByText('连接内容无效，请粘贴完整的连接码或企业邀请链接。', { exact: true })
    .waitFor();
  await page.getByRole('button', { name: '上一步' }).click();
  await page.getByRole('button', { name: '个人使用', exact: true }).focus();
  await page.keyboard.press('Enter');
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.screenshot({ path: join(evidence, 'personal-desktop.png') });
  await page.getByRole('button', { name: '连接设备', exact: true }).click();
  await page.getByLabel('连接码', { exact: true }).waitFor();
  await page.screenshot({ path: join(evidence, 'device-desktop.png') });
  await page.getByRole('button', { name: '上一步' }).click();
  await page.getByRole('button', { name: '配置模型', exact: true }).click();
  await page.getByRole('button', { name: 'DeepSeek', exact: true }).click();
  await page.getByLabel('API Key', { exact: true }).fill('draft-not-submitted');
  await page.getByRole('button', { name: '上一步' }).click();
  await page.getByRole('button', { name: '配置模型', exact: true }).click();
  assert.equal(
    await page.getByLabel('API Key', { exact: true }).inputValue(),
    'draft-not-submitted'
  );
  await page.getByRole('button', { name: '更换供应商' }).click();
  await page.getByRole('button', { name: '自定义供应商', exact: true }).click();
  await page.waitForURL('**/settings/models?tab=services&connect=custom');
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await page.screenshot({ path: join(evidence, `form-${width}.png`) });
  }
  report.checks.push(
    'empty_default_choices_keyboard_connection_entries_invalid_input_and_draft_return_1440_390_320'
  );
  if (uiOnly) {
    assert.deepEqual(report.errors, []);
    report.passed = true;
    break acceptance;
  }
  // Existing host owns credentials; no provider key is copied from daily storage.
  provider = await openConnectedCodingModel(acceptancePath(), process.argv[3]);
  report.model = provider.model.modelId;
  await page.getByLabel('API 地址', { exact: true }).fill(provider.baseUrl);
  await page.getByLabel('API Key', { exact: true }).fill(provider.apiKey);
  let interrupted = false;
  await context.route('**/api/self/v1/models/default', async (route) => {
    if (!interrupted) {
      interrupted = true;
      await route.abort('connectionfailed');
    } else await route.continue();
  });
  await page.getByRole('button', { name: '验证并开始使用', exact: true }).click();
  await page.getByRole('alert').filter({ hasText: '配置未完成' }).waitFor();
  assert.equal(await page.getByLabel('API 地址', { exact: true }).inputValue(), provider.baseUrl);
  assert.equal((await api('/api/self/v1/maas/providers')).data.length, 1);
  await page.getByRole('button', { name: '验证并开始使用', exact: true }).click();
  await page.getByRole('heading', { name: '准备好了，开始使用 KeeCo', exact: true }).waitFor();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.screenshot({ path: join(evidence, 'ready-desktop.png') });
  const defaults = await api('/api/self/v1/models/default');
  assert.equal(defaults.available, true);
  const providers = (await api('/api/self/v1/maas/providers')).data;
  const models = (await api('/api/self/v1/maas/models')).data;
  assert.equal(providers.length, 1);
  assert.equal(models.length, 1);
  assert.equal(defaults.defaultModelId, models[0].id);
  assert.equal(models[0].upstreamModelId, provider.model.modelId);
  report.checks.push('automatic_real_model_discovery_inference_retry_reuses_ids_default_bound');
  await page.getByRole('button', { name: '进入 KeeCo', exact: true }).click();
  const loaded = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/v1/models/check');
  await page.reload();
  assert.equal((await (await loaded).json()).status, 'available');
  assert.equal(await page.getByRole('heading', { name: '欢迎使用 KeeCo', exact: true }).count(), 0);
  await api(`/api/self/v1/maas/providers/update?id=${providers[0].id}`, { status: 'disabled' });
  await page.reload();
  await page.getByRole('heading', { name: '连接你的模型', exact: true }).waitFor();
  await page.getByText('默认模型暂不可用', { exact: true }).waitFor();
  await page.screenshot({ path: join(evidence, 'unavailable-recovery.png') });
  report.checks.push('reload_checks_real_default_and_disabled_provider_opens_recovery');
  await api(`/api/self/v1/maas/providers/update?id=${providers[0].id}`, { status: 'active' });
  await page.getByRole('button', { name: '选择已有模型', exact: true }).click();
  const modelRow = page.getByRole('listitem').filter({ hasText: provider.model.modelId }).first();
  await modelRow.getByRole('button').click();
  await page.getByRole('heading', { name: '准备好了，开始使用 KeeCo', exact: true }).waitFor();
  report.checks.push('existing_model_selection_verified_and_bound_in_same_setup');
  report.calls = provider.calls;
  assert.ok(
    provider.calls.filter(
      (call) => call.status === 'completed' || call.status === 'succeeded' || call.status === 'ok'
    ).length >= 2,
    JSON.stringify(provider.calls)
  );
  report.traces = (
    await host.runtime.context.sqliteDatabase.query('SELECT record FROM data_model_traces')
  ).rows.map((row) => {
    const trace = JSON.parse(row.record);
    return { status: trace.status, totalTokens: trace.totalTokens, providerId: trace.providerId };
  });
  assert.ok(report.traces.length >= 2);
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.failure = error.stack;
  await page?.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {});
  throw error;
} finally {
  report.calls = provider?.calls;
  if (host)
    report.traces = await host.runtime.context.sqliteDatabase
      .query('SELECT record FROM data_model_traces')
      .then((result) =>
        result.rows.map((row) => {
          const trace = JSON.parse(row.record);
          return {
            status: trace.status,
            errorReason: trace.errorReason,
            totalTokens: trace.totalTokens
          };
        })
      )
      .catch(() => []);
  await browser?.close();
  await host?.close();
  await provider?.close();
  await vite?.close();
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
  report.cleaned = true;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, cleaned: report.cleaned, evidence }));
}
