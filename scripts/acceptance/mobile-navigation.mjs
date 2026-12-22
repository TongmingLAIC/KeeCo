/* global document, innerWidth, requestAnimationFrame */
// Current workspace UI, independent SQLite/attachments/cookie; never calls a model.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { dismissMobileWelcome, isolateMobileEntry } from './mobile-ui-entry.mjs';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
const root = await mkdtemp(join(tmpdir(), 'keeco-mobile-navigation-'));
const evidence = resolve('.local/mobile-navigation');
await mkdir(evidence, { recursive: true });
const socket = createServer();
await new Promise((done) => socket.listen(0, '127.0.0.1', done));
const port = socket.address().port;
await new Promise((done) => socket.close(done));
const origin = `http://127.0.0.1:${port}`;
const key = randomBytes(32);
const config = configSchema.parse({
  server: { port },
  identity: {
    mode: 'local-default',
    localOrigin: origin,
    cookieName: `mobile_review_${randomBytes(6).toString('hex')}`
  },
  personal: { dataRoot: join(root, 'owner') },
  artifacts: { directory: join(root, 'attachments') },
  dev: { ui: { upstream: 'http://127.0.0.1:5173' } },
  logging: { level: 'warn' }
});
let host, browser;
const report = { isolated: true, modelCalls: 0, checks: [], errors: [], cleaned: false };
try {
  host = await startPersonalLocal(config, {
    admissionRuns: true,
    hostKey: {
      id: 'mobile-review',
      state: async () => 'available',
      current: async () => ({ keyId: 'mobile-review', key }),
      historical: async () => null,
      close: async () => {}
    }
  });
  const boot = await fetch(origin + '/api/v1/auth/local-default', {
    method: 'POST',
    headers: {
      origin,
      'content-type': 'application/json',
      'x-keeco-local-bootstrap': '1',
      'x-keeco-local-proof': host.issueLocalBootstrapProof()
    },
    body: '{}'
  });
  assert.equal(boot.status, 200);
  const cookie = boot.headers.get('set-cookie').split(';')[0];
  async function api(path, body, status = 200) {
    const response = await fetch(origin + path, {
      method: body ? 'POST' : 'GET',
      headers: { cookie, origin, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    assert.equal(response.status, status, `${path}: ${await response.clone().text()}`);
    return response.json();
  }
  const projectReply = await api('/api/v1/projects', {
    name: '产品设计',
    description: '',
    commandKey: 'mobile-navigation-project'
  });
  const project = projectReply.project ?? projectReply.data?.project;
  assert.ok(project?.id);
  await api(
    '/api/v1/sessions',
    {
      commandKey: 'mobile-navigation-session',
      title: '梳理移动端首页布局'
    },
    201
  );
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true
  });
  await context.addCookies([
    { name: cookie.split('=')[0], value: cookie.slice(cookie.indexOf('=') + 1), url: origin }
  ]);
  const page = await context.newPage();
  page.on('pageerror', (e) => report.errors.push(String(e)));
  page.setDefaultTimeout(20000);
  await isolateMobileEntry(context, origin);
  await page.goto(origin);
  await dismissMobileWelcome(page);
  await page.locator('.home-mobile-header button[aria-haspopup="dialog"]').waitFor();
  const shortcuts = page.getByRole('navigation', { name: '首页快捷入口' });
  await shortcuts.waitFor();
  const destinations = ['/projects', '/files', '/knowledge', '/market'];
  assert.deepEqual(
    await shortcuts
      .getByRole('link')
      .evaluateAll((links) => links.map((link) => link.getAttribute('href'))),
    destinations
  );
  const composer = page.locator('.mobile-home-composer textarea');
  await composer.fill('保留这段未发送的草稿');
  await composer.blur();
  await page.screenshot({ path: join(evidence, 'home.png') });
  const header = page.locator('.mobile-page-header:visible');
  for (const path of destinations) {
    await shortcuts.locator(`a[href="${path}"]`).tap();
    await page.waitForURL((url) => url.pathname === path);
    if (path === '/knowledge') {
      const toggle = header.getByRole('button', { name: '搜索资料来源' });
      await toggle.tap();
      await page.getByPlaceholder('搜索资料来源').fill(project.name);
      await page.locator('.mobile-knowledge').getByText(project.name, { exact: true }).waitFor();
      await toggle.tap();
    }
    if (path === '/market') {
      await header.getByRole('button', { name: '搜索能力' }).tap();
      await page.getByRole('combobox', { name: '搜索工作空间内容' }).waitFor();
      await page.getByRole('button', { name: '关闭搜索' }).tap();
    }
    await header.getByRole('button', { name: '返回首页' }).tap();
    await shortcuts.waitFor();
    assert.equal(await composer.inputValue(), '保留这段未发送的草稿', path);
  }
  report.checks.push('home shortcuts, section search and return home preserve the draft');
  await page.locator('.mobile-home-search').click();
  await page.getByRole('dialog').waitFor();
  await page.getByRole('combobox', { name: '搜索工作空间内容' }).fill('梳理');
  await page.getByRole('option', { name: /梳理移动端首页布局/ }).waitFor();
  assert.equal(await page.getByText(/部分内容暂时无法搜索/).count(), 0);
  await page.screenshot({ path: join(evidence, 'search.png') });
  await page.getByRole('button', { name: '关闭搜索' }).click();
  assert.equal(await composer.inputValue(), '保留这段未发送的草稿');
  report.checks.push('workspace search and composer draft retained');
  await page.getByRole('button', { name: '展开导航', exact: true }).click();
  await page.waitForTimeout(300);
  const main = await page.locator('.sess-main').boundingBox();
  const sidebar = await page.locator('.workspace-mobile-sidebar').boundingBox();
  assert.equal(main.x, 0);
  assert.equal(main.width, 390);
  assert.ok(sidebar.x === 0 && sidebar.width > 250 && sidebar.width < main.width);
  assert.equal(
    await page.evaluate(() => document.elementFromPoint(innerWidth - 4, 100)?.className),
    'mobile-navigation-dismiss'
  );
  assert.equal(await page.getByRole('dialog').count(), 0);
  await page.screenshot({ path: join(evidence, 'sidebar.png') });
  const menu = page.getByRole('complementary', { name: '主导航' });
  const projectRow = menu.getByRole('button', { name: '产品设计', exact: true });
  const projectLink = menu.getByRole('link', { name: '打开项目 · 产品设计', exact: true });
  assert.equal(await projectLink.getAttribute('href'), '/projects?project=' + project.id);
  if ((await projectRow.getAttribute('aria-expanded')) === 'true') await projectRow.click();
  assert.equal(await projectRow.getAttribute('aria-expanded'), 'false');
  await projectRow.click();
  assert.equal(await projectRow.getAttribute('aria-expanded'), 'true');
  await projectRow.click();
  assert.equal(await projectRow.getAttribute('aria-expanded'), 'false');
  assert.equal(await composer.inputValue(), '保留这段未发送的草稿');
  report.checks.push('sidebar project expands and collapses without discarding the home draft');
  await page.getByRole('button', { name: '应用菜单', exact: true }).click();
  await page.getByRole('menuitem', { name: '设置', exact: true }).click();
  await page.locator('.settings-layout-index').waitFor();
  await page.screenshot({ path: join(evidence, 'settings.png') });
  report.checks.push('overlay navigation opens settings through shared router');
  await page.goto(origin);
  await page.getByRole('button', { name: '展开导航', exact: true }).click();
  await projectLink.click();
  await page.waitForURL(
    (url) => url.pathname === '/projects' && url.searchParams.get('project') === project.id
  );
  await page
    .locator('.mobile-project-action-bar')
    .getByRole('button', { name: '新会话', exact: true })
    .click();
  await page.waitForURL(
    (url) =>
      url.searchParams.get('project') === project.id && url.searchParams.get('compose') === '1'
  );
  await page.getByRole('button', { name: '返回项目', exact: true }).tap();
  await page.waitForURL(
    (url) => url.pathname === '/projects' && url.searchParams.get('project') === project.id
  );
  report.checks.push('project composer opens and returns to the same project');
  await page.goto(origin);
  for (const size of [
    { width: 320, height: 640 },
    { width: 844, height: 390 }
  ]) {
    await page.setViewportSize(size);
    await composer.waitFor();
    await page.evaluate(() => new Promise(requestAnimationFrame));
    const bounds = await composer.boundingBox();
    assert.ok(bounds && bounds.y + bounds.height <= size.height, JSON.stringify({ size, bounds }));
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      false
    );
  }
  report.checks.push('320px and touch landscape composer visible without horizontal overflow');
  assert.equal(report.errors.length, 0, report.errors.join('\n'));
} catch (error) {
  report.failure = String(error.stack ?? error);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await host?.close();
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}
