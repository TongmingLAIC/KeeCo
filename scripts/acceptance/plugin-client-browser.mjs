import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { createServer as createViteServer } from 'vite';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
import { allocateLoopbackPort } from '../../apps/desktop/dist/config-bootstrap.js';
import { buildPluginTarget } from '../../packages/plugins/dist/compatibility/dsh/client-target.js';

const configPath = process.argv[process.argv.indexOf('--config') + 1];
if (!process.argv.includes('--config') || !configPath)
  throw new Error('Pass --config with explicit isolated runtimeRoot');
const settings = JSON.parse(await readFile(resolve(configPath), 'utf8'));
await mkdir(resolve(settings.runtimeRoot), { recursive: true });
const root = await mkdtemp(join(resolve(settings.runtimeRoot), 'client-browser-'));
const report = { passed: false, isolated: true, modelCalls: 0, checks: [], pageErrors: [] };
let host, browser, page, vite;
try {
  const port = await allocateLoopbackPort();
  const origin = `http://127.0.0.1:${port}`;
  const clientConfig = join(root, 'client.yaml');
  await writeFile(
    clientConfig,
    JSON.stringify({
      server: { host: '127.0.0.1', port },
      personal: { dataRoot: join(root, 'data') },
      identity: { localOrigin: origin }
    })
  );
  process.env.KEECO_DEV_API_CONFIG = clientConfig;
  vite = await createViteServer({
    root: resolve('src/client'),
    configFile: resolve('src/client/vite.config.ts'),
    cacheDir: join(root, 'vite'),
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: null }
  });
  await vite.listen();
  const cookieName = `plugin_${randomBytes(6).toString('hex')}`;
  const key = randomBytes(32);
  host = await startPersonalLocal(
    configSchema.parse({
      server: { port },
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
      identity: { mode: 'local-default', localOrigin: origin, cookieName },
      logging: { level: 'error' },
      dev: { ui: { upstream: vite.resolvedUrls.local[0].replace(/\/$/, '') } }
    }),
    {
      admissionRuns: true,
      hostKey: {
        id: 'plugin-client-acceptance',
        state: async () => 'available',
        current: async () => ({ keyId: 'plugin-client-acceptance', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const login = await context.request.post(origin + '/api/v1/auth/local-host', {
    headers: {
      origin,
      'x-keeco-local-bootstrap': '1',
      'x-keeco-local-proof': host.issueLocalBootstrapProof('desktop-session')
    }
  });
  assert.ok(login.ok(), `Local bootstrap failed: ${login.status()}`);
  const api = async (path, data) => {
    const response =
      data === undefined
        ? await context.request.get(origin + path)
        : await context.request.post(origin + path, { headers: { origin }, data });
    assert.ok(response.ok(), `${path}: ${response.status()} ${await response.text()}`);
    return response.json();
  };
  const source = [
    {
      path: 'package.json',
      content: Buffer.from(
        JSON.stringify({
          name: '@acceptance/dsh-decoration',
          version: '1.0.0',
          type: 'module',
          exports: { '.': './index.js', './client': './client.js' },
          dsh: {
            bundle: { patch: 'cordis.patch.yml' },
            client: {
              platform: 'web',
              immediately: true,
              inject: ['@deepseek-ai/dsh-client-ui-conversation']
            }
          }
        })
      )
    },
    { path: 'index.js', content: Buffer.from('export function apply() {}') },
    { path: 'cordis.patch.yml', content: Buffer.from('[]') },
    {
      path: 'client.js',
      content:
        Buffer.from(`window.__ModuleLoader__.load({id:'@acceptance/dsh-decoration',factory(require) {
      const React = require('react'); return {inject:['slots'],apply(ctx) {
        ctx.slots.inject('conversation.composer.dock',()=>ctx.slots.register({name:'conversation.composer.dock',id:'decoration'},
          ()=>React.createElement('span',{'data-testid':'dsh-client-acceptance',className:'dsh-client-acceptance'},'DSH 插件已加载')));
      }};
    },meta:()=>({stylesheets:{'style.css':{text:()=>'.dsh-client-acceptance { color: rgb(36, 123, 191); }'}}})});`)
    }
  ];
  const target = buildPluginTarget({
    files: source,
    target: 'keeco',
    name: '@acceptance/keeco-decoration',
    version: '1.0.0'
  });
  assert.deepEqual(target.findings, []);
  const { revision } = await api('/api/v1/standard-plugins/imports', {
    format: 'bundle',
    idempotencyKey: 'client-import',
    files: target.files.map((file) => ({
      path: file.path,
      contentBase64: Buffer.from(file.content).toString('base64')
    }))
  });
  let installation = await api('/api/v1/standard-plugins/installations', {
    packageId: revision.packageId,
    idempotencyKey: 'client-install'
  });
  await api(`/api/v1/standard-plugins/packages/${revision.packageId}/code-approval`, {
    digest: revision.digest,
    approved: true
  });
  const endpoint = `/api/v1/standard-plugins/installations/${installation.id}`;
  installation = await api(endpoint + '/enable', {
    expectedControlVersion: installation.controlVersion
  });
  assert.equal(installation.observedState, 'active');
  assert.ok(host.runtime.harness.installationGeneration(installation.id));
  const modules = (await api('/api/v1/ui-plugins')).modules;
  assert.equal(modules.length, 1);
  report.checks.push('import_install_approve_enable_through_personal_sqlite_api');
  page = await context.newPage();
  page.on('pageerror', (error) => report.pageErrors.push(error.message));
  const retiredRequests = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (/^\/api\/v1\/(applications|app-store)(?:\/|$)/.test(path))
      retiredRequests.push(request.method());
  });
  const pluginUpdates = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/v1/standard-plugins/updates'
  );
  await page.goto(origin + '/market/applications');
  await page.waitForURL('**/market/plugins', { timeout: 60000 });
  const updates = await pluginUpdates;
  assert.equal(updates.status(), 200);
  assert.ok(Array.isArray((await updates.json()).packageKeys));
  const categories = page.getByRole('navigation', { name: '能力分类' });
  await categories.getByRole('link', { name: '插件', exact: true }).waitFor();
  assert.deepEqual(await categories.getByRole('link').allTextContents(), [
    '协议',
    '智能体',
    '插件',
    '技能',
    'MCP'
  ]);
  for (const name of ['技能', 'MCP']) {
    await categories.getByRole('link', { name, exact: true }).click();
    await page.getByRole('heading', { name, exact: true }).first().waitFor();
  }
  await page.goto(origin + '/settings/capabilities/applications');
  await page.waitForURL('**/settings/capabilities/plugins');
  await page.getByRole('heading', { name: '已安装插件', exact: true }).first().waitFor();
  assert.deepEqual(retiredRequests, []);
  report.checks.push('retired_catalog_redirects_and_capability_tabs_use_plugins');
  await page.setViewportSize({ width: 390, height: 844 });
  const compactUpdates = [];
  const observeCompact = (request) => {
    const path = new URL(request.url()).pathname;
    if (path === '/api/v1/standard-plugins/updates' || path === '/api/v1/plugin-resources/updates')
      compactUpdates.push(path);
  };
  page.on('request', observeCompact);
  await page.goto(origin + '/market/mcp');
  await page.getByRole('heading', { name: 'MCP', exact: true }).first().waitFor();
  assert.deepEqual(compactUpdates, []);
  page.off('request', observeCompact);
  await page.setViewportSize({ width: 1280, height: 900 });
  report.checks.push('capability_update_notice_uses_visible_desktop_rail_only');
  await page.goto(origin + '/session');
  const decoration = page
    .getByRole('region', { name: '对话与协作', exact: true })
    .getByTestId('dsh-client-acceptance');
  const openDecoration = async () => {
    await page.getByRole('button', { name: '打开扩展菜单' }).click();
    const open = page.getByRole('option', { name: /打开 @acceptance\/keeco-decoration/ });
    await open.waitFor({ timeout: 10000 });
    assert.equal(await decoration.count(), 0);
    await open.click();
  };
  await openDecoration();
  await decoration.waitFor({ timeout: 60000 });
  assert.equal(
    await decoration.evaluate(
      (element) => element.ownerDocument.defaultView.getComputedStyle(element).color
    ),
    'rgb(36, 123, 191)'
  );
  report.checks.push('real_chromium_loads_integrity_pinned_factory_and_shared_react_slot');
  await page.screenshot({ path: join(root, 'client-loaded.png') });
  installation = await api(endpoint + '/disable', {
    expectedControlVersion: installation.controlVersion
  });
  assert.equal(host.runtime.harness.installationGeneration(installation.id), undefined);
  await decoration.waitFor({ state: 'detached', timeout: 10000 });
  assert.equal(
    await page
      .locator('style')
      .evaluateAll((elements) =>
        elements.some((element) => element.textContent.includes('.dsh-client-acceptance'))
      ),
    false
  );
  assert.equal((await context.request.get(origin + modules[0].assets[0].url)).status(), 404);
  report.checks.push('disable_disposes_fiber_styles_and_closes_old_asset_generation');
  installation = await api(endpoint + '/enable', {
    expectedControlVersion: installation.controlVersion
  });
  await openDecoration();
  await decoration.waitFor({ timeout: 10000 });
  await api(`/api/v1/standard-plugins/packages/${revision.packageId}/code-approval`, {
    digest: revision.digest,
    approved: false
  });
  await decoration.waitFor({ state: 'detached', timeout: 10000 });
  report.checks.push('trust_withdrawal_removes_live_browser_contribution');
  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.error = error.stack ?? String(error);
  await page?.screenshot({ path: join(root, 'failed.png') }).catch(() => {});
  process.exitCode = 1;
} finally {
  await browser?.close();
  await host?.close();
  await vite?.close();
  await rm(join(root, 'vite'), { recursive: true, force: true });
  await writeFile(join(root, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  process.stdout.write(JSON.stringify({ ...report, reportPath: join(root, 'report.json') }) + '\n');
}
