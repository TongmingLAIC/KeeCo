// UI and real persistence only; no model calls or model substitutes.
/* global document, innerWidth */
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { chromium } from 'playwright';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
const evidence = resolve('.local/home-shortcuts');
await mkdir(evidence, { recursive: true });
// Keep shutdown supervision outside the host event loop: a synchronous disposer
// must not prevent removal of this run's isolated database and attachments.
if (!process.env.KEECO_HOME_SHORTCUTS_CHILD) {
  const child = fork(fileURLToPath(import.meta.url), [], {
    env: { ...process.env, KEECO_HOME_SHORTCUTS_CHILD: '1' },
    stdio: ['inherit', 'inherit', 'inherit', 'ipc']
  });
  let finished, teardownTimer;
  child.on('message', (message) => {
    finished = message;
    teardownTimer = setTimeout(() => child.kill('SIGTERM'), 10000);
  });
  const outcome = await new Promise((done) =>
    child.once('exit', (code, signal) => done({ code, signal }))
  );
  clearTimeout(teardownTimer);
  if (!finished) throw new Error('UI acceptance exited before reporting its result');
  await rm(finished.root, { recursive: true, force: true });
  finished.report.cleaned = true;
  if (outcome.signal) finished.report.shutdownForced = outcome.signal;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(finished.report, null, 2));
  console.log(JSON.stringify(finished.report));
  process.exit(finished.report.passed ? 0 : 1);
}
const root = await mkdtemp(join(tmpdir(), 'keeco-home-shortcuts-'));
let host, browser, page;
const report = { passed: false, cleaned: false, modelCalls: false, checks: [], pageErrors: [] };
try {
  const socket = createServer();
  await new Promise((done) => socket.listen(0, '127.0.0.1', done));
  const port = socket.address().port;
  await new Promise((done) => socket.close(done));
  const origin = `http://127.0.0.1:${port}`,
    key = randomBytes(32);
  host = await startPersonalLocal(
    configSchema.parse({
      server: { port },
      identity: {
        mode: 'local-default',
        localOrigin: origin,
        cookieName: `home_layout_${process.pid}`
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' },
      dev: { ui: { upstream: process.env.KEECO_ACCEPTANCE_UI_ORIGIN ?? 'http://127.0.0.1:5173' } }
    }),
    {
      admissionRuns: true,
      hostKey: {
        id: 'home-layout',
        state: async () => 'available',
        current: async () => ({ keyId: 'home-layout', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  const boot = await context.request.post(origin + '/api/v1/auth/local-default', {
    headers: {
      origin,
      'x-keeco-local-bootstrap': '1',
      'x-keeco-local-proof': host.issueLocalBootstrapProof()
    },
    data: {}
  });
  assert.equal(boot.status(), 200);
  page = await context.newPage();
  page.setDefaultTimeout(20000);
  page.on('pageerror', (error) => report.pageErrors.push(error.message));
  const openHome = async () => {
    await page.goto(origin);
    await page.getByRole('heading', { name: '今天，想做点什么？' }).waitFor();
    if (await page.getByRole('dialog').isVisible()) {
      await page.keyboard.press('Escape');
      await page.getByRole('dialog').waitFor({ state: 'hidden' });
    }
  };
  const choose = async (name, label) => {
    const control = page.getByRole('combobox', { name, exact: true });
    await control.click();
    const listId = await control.getAttribute('aria-controls');
    const dropdown = page
      .locator(`[id="${listId}"]`)
      .locator('xpath=ancestor::div[contains(@class, "ant-select-dropdown")][1]');
    await dropdown
      .locator('.ant-select-item-option-content')
      .filter({ hasText: new RegExp(`^${label}$`) })
      .click();
    await page.keyboard.press('Escape');
  };
  await openHome();
  assert.equal(await page.getByRole('navigation', { name: '首页应用' }).count(), 0);
  assert.equal(await page.locator('.home-dashboard-grid, .os-recent-sessions').count(), 0);
  await page.screenshot({ path: join(evidence, 'default-desktop.png') });
  report.checks.push('default home displays welcome without app content or shortcuts');
  await page.goto(origin + '/settings?section=appearance');
  await choose('首页布局', '文件');
  await choose('首页布局', '日程');
  await choose('首页布局', '待办');
  await choose('首页布局', '自动化任务概览');
  await page.reload();
  await page.getByRole('combobox', { name: '首页布局' }).waitFor();
  await page.screenshot({ path: join(evidence, 'settings-desktop.png') });
  await openHome();
  const panel = page.getByRole('region', { name: '自动化任务概览', exact: true });
  await panel.getByRole('link', { name: '新建任务' }).waitFor();
  const shortcuts = page.getByRole('navigation', { name: '首页应用' });
  assert.equal(await shortcuts.getByRole('link').count(), 3);
  assert.equal(
    await shortcuts.getByRole('link', { name: '日程', exact: true }).getAttribute('href'),
    '/session/agenda'
  );
  await shortcuts.getByRole('link', { name: '文件', exact: true }).focus();
  await page.keyboard.press('Enter');
  await page.waitForURL(origin + '/files');
  await openHome();
  await shortcuts.getByRole('link', { name: '待办', exact: true }).click();
  await page.waitForURL(origin + '/?homeView=todos');
  await page.getByRole('region', { name: '全部待办', exact: true }).waitFor();
  report.checks.push(
    'selected app shortcuts survive reload and open via keyboard; todo deep link remains reachable'
  );
  await openHome();
  await page.screenshot({ path: join(evidence, 'cards-desktop.png') });
  await page.goto(origin + '/settings?section=appearance');
  await choose('应用排列方式', '列表');
  await openHome();
  await page.locator('.home-shortcuts-list').waitFor();
  await page.locator('.home-panels-list').waitFor();
  await page.screenshot({ path: join(evidence, 'list-desktop.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('heading', { name: '今天，想做点什么？' }).waitFor();
  assert.equal(await shortcuts.getByRole('link').count(), 3);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: join(evidence, 'list-mobile.png') });
  await page.goto(origin + '/settings?section=appearance');
  await page.getByRole('combobox', { name: '首页布局' }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(evidence, 'settings-mobile.png') });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await choose('首页布局', '资料');
  await choose('首页布局', '日程');
  await choose('首页布局', '待办');
  await choose('首页布局', '自动化任务概览');
  await openHome();
  assert.equal(await page.getByRole('navigation', { name: '首页应用' }).count(), 0);
  await page.reload();
  await page.getByRole('heading', { name: '今天，想做点什么？' }).waitFor();
  assert.equal(await page.getByRole('navigation', { name: '首页应用' }).count(), 0);
  assert.equal(await panel.count(), 0);
  await page.screenshot({ path: join(evidence, 'default-mobile.png') });
  report.checks.push(
    'list layout persists; 390px settings and shortcuts fit; clearing restores welcome after reload'
  );
  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.error = error.stack ?? String(error);
  console.error(report.error);
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  await page?.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {});
  process.exitCode = 1;
} finally {
  await browser?.close();
  process.send?.({ root, report });
  host?.app.server.closeAllConnections();
  await host?.close();
}
