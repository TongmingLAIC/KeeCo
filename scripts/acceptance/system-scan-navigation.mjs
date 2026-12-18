/* global document, innerHeight, innerWidth, localStorage, window */
// Presentation-only browser checks. All /api requests are intercepted; no business database is accessed.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { chromium } from 'playwright';
import { newEntityId } from '@keeco/ids';
const evidence = resolve('.local/system-scan-navigation');
await mkdir(evidence, { recursive: true });
const account = newEntityId(),
  tenant = newEntityId(),
  project = newEntityId(),
  session = newEntityId();
const now = new Date().toISOString();
const projects = [
  {
    id: project,
    name: 'KeeCo',
    description: '',
    lifecycle: 'active',
    revision: 1,
    sessionCount: 1,
    updatedAt: now,
    createdAt: now
  },
  ...['产品设计', '每周阅读', '旅行计划'].map((name) => ({
    id: newEntityId(),
    name,
    description: '',
    lifecycle: 'active',
    revision: 1,
    sessionCount: 0,
    updatedAt: now,
    createdAt: now
  }))
];
const sessions = [
  {
    id: session,
    title: '梳理移动端首页布局',
    projectId: project,
    lifecycle: 'open',
    updatedAt: now
  }
];
const report = {
  presentationOnly: true,
  databaseAccess: false,
  checks: [],
  errors: [],
  unsupported: []
};
const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true
  });
  // Keep this mocked page on Vite even when its development entry redirects to the personal host.
  await context.route('http://127.0.0.1:5173/', async (route) => {
    const response = await route.fetch();
    const body = (await response.text()).replace(
      /<script>if \(location\.origin !== "[^"]+"\) location\.replace\([^<]*<\/script>/,
      ''
    );
    await route.fulfill({ response, body });
  });
  await context.routeWebSocket('**/*', () => {});
  await context.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (!path.startsWith('/api/')) return route.continue();
    let body;
    if (path === '/api/public/v1/auth-mode') body = { mode: 'managed' };
    else if (path.endsWith('/me'))
      body = {
        accountId: account,
        id: account,
        tenantId: tenant,
        displayName: 'Zhou Peng',
        email: '',
        roles: [],
        productSurface: 'application',
        unavailableFeatures: ['loginPresence']
      };
    else if (path === '/api/v1/projects')
      body = { available: true, localFoldersAvailable: false, projects };
    else if (path === `/api/v1/projects/${project}/sessions`) body = { sessions };
    else if (path === `/api/v1/projects/${project}`) body = { project: projects[0] };
    else if (path === '/api/v1/sessions') body = { sessions };
    else if (path === `/api/v1/sessions/${session}`) body = { session: sessions[0], items: [] };
    else if (path === '/api/v1/search/query')
      body = {
        items: [
          {
            ...sessions[0],
            kind: 'session',
            category: 'sessions',
            href: `/session/${session}`,
            excerpt: '',
            location: 'KeeCo',
            matchedField: 'title'
          }
        ],
        unavailable: [],
        hasMore: false
      };
    else if (path === '/api/v1/personal-todos') body = { todos: [] };
    else if (path === '/api/v1/meeting-agenda') body = { events: [], sources: [] };
    else if (path === '/api/v1/running-agents') body = { agents: [], originalApps: [] };
    else if (path === '/api/v1/connections') body = { connections: [] };
    else {
      report.unsupported.push(path);
      return route.fulfill({ status: 503, json: { error: 'UI acceptance: service not supplied' } });
    }
    return route.fulfill({ json: body });
  });
  await context.addInitScript(
    ({ account, tenant, session }) =>
      localStorage.setItem(`keeco.session.pins.${tenant}:${account}`, JSON.stringify([session])),
    { account, tenant, session }
  );
  await context.addInitScript(() => {
    window.__keecoCodeScanner = {
      scan: async () => ({ status: 'scanned', value: 'unsupported-isolated-code' }),
      cancel: () => {}
    };
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror', (error) => report.errors.push(String(error)));
  await page.goto('http://127.0.0.1:5173');
  await page.getByRole('heading', { name: 'KeeCo', exact: true }).waitFor();
  const composer = page.locator('.mobile-home-composer textarea');
  await composer.fill('保留这段未发送的草稿');
  await composer.blur();
  await page.screenshot({ path: join(evidence, 'home.png') });
  const add = page
    .locator('.home-mobile-header')
    .getByRole('button', { name: '添加', exact: true });
  await add.focus();
  await page.keyboard.press('Enter');
  const menu = page.getByRole('menu');
  const scan = menu.getByRole('menuitem', { name: '扫一扫' });
  await scan.click({ trial: true });
  assert.deepEqual(await menu.getByRole('menuitem').allTextContents(), [
    '扫一扫',
    '新建项目',
    '新建会话',
    '搜索'
  ]);
  await page.screenshot({ path: join(evidence, 'scan-menu.png'), animations: 'disabled' });
  const trigger = await add.boundingBox();
  const popup = await menu.boundingBox();
  assert.ok(popup.y >= trigger.y + trigger.height && popup.y < trigger.y + 2 * trigger.height);
  await scan.focus();
  await page.keyboard.press('Enter');
  await page.getByText('暂不支持此二维码', { exact: true }).waitFor();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: /Close|关闭/ })
    .click();
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '添加');
  report.checks.push('home add menu lists four actions and closing the scanner restores focus');
  await add.click();
  await menu.getByRole('menuitem', { name: '搜索', exact: true }).click();
  await page.getByRole('combobox', { name: '搜索工作空间内容' }).fill('梳理');
  await page.getByRole('option', { name: /梳理移动端首页布局/ }).waitFor();
  await page.screenshot({ path: join(evidence, 'search.png') });
  await page.getByRole('button', { name: '关闭搜索' }).click();
  assert.equal(await composer.inputValue(), '保留这段未发送的草稿');
  report.checks.push('workspace search from the add menu retains the draft');
  await page.goto('http://127.0.0.1:5173');
  for (const size of [
    { width: 320, height: 640 },
    { width: 844, height: 390 }
  ]) {
    await page.setViewportSize(size);
    await composer.waitFor();
    await page.waitForFunction(() => {
      const box = document.querySelector('.mobile-home-composer textarea')?.getBoundingClientRect();
      return box && box.bottom <= innerHeight;
    });
    const bounds = await composer.boundingBox();
    assert.ok(bounds && bounds.y + bounds.height <= size.height, JSON.stringify({ size, bounds }));
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      false
    );
    await page.screenshot({ path: join(evidence, `home-${size.width}.png`) });
  }
  report.checks.push('320px and touch landscape composer in viewport');
  assert.equal(report.errors.length, 0, report.errors.join('\n'));
} catch (error) {
  report.failure = String(error.stack ?? error);
  process.exitCode = 1;
} finally {
  await browser.close();
  report.unsupported = [...new Set(report.unsupported)];
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}
