// Isolated persistence and real browser navigation; no model calls or substitutes.
/* global document, innerWidth */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { URLSearchParams } from 'node:url';
import { chromium } from 'playwright';
import { dismissMobileWelcome, isolateMobileEntry } from './mobile-ui-entry.mjs';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';

const root = await mkdtemp(join(tmpdir(), 'keeco-mobile-recent-'));
const evidence = resolve(process.argv[2] ?? '.local/mobile-home-recent');
await mkdir(evidence, { recursive: true });
const report = {
  passed: false,
  cleaned: false,
  isolated: true,
  modelCalls: 0,
  checks: [],
  pageErrors: []
};
let host, browser, page;
try {
  const socket = createServer();
  await new Promise((done) => socket.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${socket.address().port}`;
  await new Promise((done) => socket.close(done));
  const key = randomBytes(32);
  host = await startPersonalLocal(
    configSchema.parse({
      server: { port: Number(new URL(origin).port) },
      identity: {
        mode: 'local-default',
        localOrigin: origin,
        cookieName: 'isolated_mobile_recent'
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'error' },
      dev: { ui: { upstream: 'http://127.0.0.1:5173' } }
    }),
    {
      admissionRuns: true,
      hostKey: {
        id: 'isolated-mobile-recent',
        state: async () => 'available',
        current: async () => ({ keyId: 'isolated-mobile-recent', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const boot = await context.request.post(origin + '/api/v1/auth/local-default', {
    headers: {
      origin,
      'x-keeco-local-bootstrap': '1',
      'x-keeco-local-proof': host.issueLocalBootstrapProof()
    },
    data: {}
  });
  assert.equal(boot.status(), 200);
  const post = async (path, data, status = 201) => {
    const response = await context.request.post(origin + path, { headers: { origin }, data });
    assert.equal(response.status(), status, `${path}: ${await response.text()}`);
    return response.json();
  };
  const project = (
    await post(
      '/api/v1/projects',
      { name: '最近会话验收项目', description: '', commandKey: 'mobile-recent-project' },
      200
    )
  ).project;
  const subjects = [];
  for (let index = 0; index < 5; index++)
    subjects.push({
      ...(await post('/api/v1/sessions', {
        commandKey: `mobile-recent-session-${index}`,
        title: `最近会话验收 ${index}`,
        ...(index === 4 ? { projectId: project.id } : {})
      })),
      title: `最近会话验收 ${index}`
    });
  const actual = await context.request.get(origin + '/api/v1/sessions?historyOnly=true&limit=50');
  assert.equal(actual.status(), 200);
  const expected = (await actual.json()).sessions.filter((row) =>
    subjects.some((subject) => subject.title === row.title)
  );
  assert.equal(expected.length, 5);
  assert(expected.some((row) => row.projectId === project.id));
  const requests = [];
  let blocked = false;
  await context.route('**/api/v1/sessions?*', async (route) => {
    if (blocked && route.request().method() === 'GET')
      await route.fulfill({
        status: 503,
        json: { error: { code: 'temporarily_unavailable', message: '隔离验收读取中断' } }
      });
    else await route.continue();
  });
  page = await context.newPage();
  page.setDefaultTimeout(20_000);
  page.on('pageerror', (error) => report.pageErrors.push(error.message));
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname === '/api/v1/sessions' && request.method() === 'GET')
      requests.push(url.search);
  });
  await isolateMobileEntry(context, origin);
  await page.goto(origin);
  await dismissMobileWelcome(page);
  const recent = page.getByRole('region', { name: '本机会话', exact: true });
  const row = (session) =>
    recent.locator(`a[href="/session/${session.id}"]`).filter({ hasText: session.title });
  const first = row(expected[0]);
  for (const session of expected) await row(session).waitFor();
  assert(
    !requests.some((search) => new URLSearchParams(search).get('limit') === '12'),
    'No duplicate desktop-recent request'
  );
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    const box = await first.boundingBox();
    assert(
      box && box.y >= 0 && box.y + box.height < 650,
      'Recent conversations are on the first phone screen'
    );
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await page.screenshot({ path: join(evidence, `recent-${width}.png`) });
  }
  const input = page.getByRole('textbox', { name: '消息输入' });
  await input.fill('返回后继续整理本周安排');
  const search = page.locator('.mobile-home-search');
  await search.press('Enter');
  await page.getByRole('combobox', { name: '搜索工作空间内容' }).waitFor();
  await page.getByRole('button', { name: '关闭搜索', exact: true }).press('Enter');
  assert.equal(await input.inputValue(), '返回后继续整理本周安排');
  await page.locator('.mobile-home-search:focus').waitFor();
  await first.press('Enter');
  await page.waitForURL((url) => url.pathname === '/session/' + expected[0].id);
  const conversation = page.locator('.sess-conversation:visible');
  const editor = conversation.getByRole('textbox', { name: '消息输入' });
  await editor.waitFor();
  await page.goBack();
  await search.waitFor();
  assert.equal(await input.inputValue(), '返回后继续整理本周安排');
  await page.reload();
  await first.waitFor();
  assert.equal(await input.inputValue(), '返回后继续整理本周安排');
  report.checks.push(
    '390/320 first-screen recent; includes project sessions; no duplicate read; keyboard search return; draft survives navigation and reload'
  );
  const menu = page.locator('.mobile-session-switcher');
  await page.getByRole('button', { name: '展开导航', exact: true }).press('Enter');
  const projectToggle = menu.getByRole('button', { name: project.name, exact: true });
  await projectToggle.waitFor();
  if ((await projectToggle.getAttribute('aria-expanded')) === 'true')
    await projectToggle.press('Enter');
  assert.equal(await projectToggle.getAttribute('aria-expanded'), 'false');
  const projectSession = expected.find((row) => row.projectId === project.id);
  const child = menu.locator(`a.mobile-switch-session[href="/session/${projectSession.id}"]`);
  await child.waitFor({ state: 'hidden' });
  await projectToggle.press('Enter');
  assert.equal(await projectToggle.getAttribute('aria-expanded'), 'true');
  await child.waitFor();
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  assert.equal(await input.inputValue(), '返回后继续整理本周安排');
  report.checks.push(
    'keyboard project toggle reveals its session and closing preserves the home draft'
  );
  blocked = true;
  await page.reload();
  const retry = page
    .getByRole('alert')
    .filter({ hasText: '历史记录读取失败' })
    .getByRole('button', { name: '重试', exact: true });
  await retry.waitFor({ timeout: 45_000 });
  assert.equal(await recent.getByText('还没有会话', { exact: true }).count(), 0);
  blocked = false;
  await retry.press('Enter');
  await first.waitFor();
  assert.equal(await input.inputValue(), '返回后继续整理本周安排');
  await page.screenshot({ path: join(evidence, 'recovered-320.png') });
  report.checks.push(
    'read failure distinct from empty; keyboard retry restores real records and draft'
  );
  await page.getByRole('navigation', { name: '首页快捷入口' }).locator('a[href="/files"]').click();
  await page.locator('.mobile-page-header:visible .mobile-navigation-trigger').click();
  await child.click();
  await page.waitForURL((url) => url.pathname === '/session/' + projectSession.id);
  const switcher = conversation.getByRole('button', { name: '展开导航' });
  await editor.fill('切回以后继续编辑');
  await switcher.click();
  const other = expected.find((item) => !item.projectId);
  await menu.getByPlaceholder('搜索项目或会话').fill(other.title);
  await menu.locator(`a[href="/session/${other.id}"]`).click();
  await page.waitForURL((url) => url.pathname === '/session/' + other.id);
  await switcher.click();
  const previous = menu.getByRole('link', { name: /切回/ });
  assert.equal(await previous.getAttribute('href'), '/session/' + projectSession.id);
  await previous.click();
  await page.waitForURL((url) => url.pathname === '/session/' + projectSession.id);
  await page.getByRole('button', { name: '返回项目' }).waitFor();
  assert.equal(await editor.inputValue(), '切回以后继续编辑');
  report.checks.push(
    'files to project session, search another session, switch back and restore its draft'
  );
  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.failure = String(error.stack ?? error);
  await page?.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {});
  process.exitCode = 1;
} finally {
  await browser?.close();
  await host?.close();
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
}
