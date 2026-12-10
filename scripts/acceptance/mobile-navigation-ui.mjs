/* global document, getComputedStyle, innerWidth, localStorage */
// Presentation-only browser checks. All /api requests are intercepted; no business database is accessed.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { chromium } from 'playwright';
import { newEntityId } from '@keeco/ids';
const evidence = resolve('.local/mobile-navigation-ui');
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
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror', (error) => report.errors.push(String(error)));
  await page.goto('http://127.0.0.1:5173');
  await page.getByRole('heading', { name: 'KeeCo', exact: true }).waitFor();
  await page.getByRole('link', { name: 'KeeCo', exact: true }).waitFor();
  const composer = page.locator('.mobile-home-composer textarea');
  await composer.fill('保留这段未发送的草稿');
  await composer.blur();
  await page.getByRole('link', { name: 'KeeCo', exact: true }).click();
  assert.equal(
    await page.getByRole('link', { name: 'KeeCo', exact: true }).getAttribute('aria-expanded'),
    'true'
  );
  await page.screenshot({ path: join(evidence, 'home.png') });
  report.checks.push('project expands in place');
  await page.getByRole('button', { name: '搜索会话', exact: true }).click();
  assert.equal(await page.getByRole('dialog').count(), 0);
  await page.getByRole('combobox', { name: '搜索工作空间内容' }).fill('梳理');
  await page.getByRole('option', { name: /梳理移动端首页布局/ }).waitFor();
  await page.screenshot({ path: join(evidence, 'search.png') });
  await page.getByRole('button', { name: '关闭搜索' }).click();
  assert.equal(await composer.inputValue(), '保留这段未发送的草稿');
  report.checks.push('inline search and draft retention');
  await page.getByRole('button', { name: '展开导航', exact: true }).click();
  await page.waitForTimeout(300);
  const offset = await page.locator('.sess-main').evaluate((el) => el.getBoundingClientRect().left);
  assert.ok(offset > 250 && offset < 390, `page offset ${offset}`);
  assert.equal(await page.getByRole('dialog').count(), 0);
  await page.screenshot({ path: join(evidence, 'sidebar.png') });
  await page.getByRole('link', { name: '设置', exact: true }).click();
  await page.locator('.settings-layout-index').waitFor();
  await page.screenshot({ path: join(evidence, 'settings.png') });
  report.checks.push('push navigation and grouped settings');
  await page.getByRole('combobox', { name: '主题模式', exact: true }).click();
  await page
    .locator('.ant-select-item-option-content')
    .filter({ hasText: /^暗色$/ })
    .click();
  await page.reload();
  await page.locator('.settings-layout-index').waitFor();
  assert.equal(
    await page.locator('html').evaluate((el) => el.classList.contains('theme-dark')),
    true
  );
  assert.notEqual(
    await page.locator('.sess-main').evaluate((el) => getComputedStyle(el).backgroundColor),
    'rgb(255, 255, 255)'
  );
  await page.screenshot({ path: join(evidence, 'settings-dark.png') });
  await page.getByRole('combobox', { name: '主题模式', exact: true }).click();
  await page
    .locator('.ant-select-item-option-content')
    .filter({ hasText: /^明亮$/ })
    .click();
  report.checks.push('appearance selection persists across reload and changes the actual theme');

  await page.goto('http://127.0.0.1:5173');
  for (const size of [
    { width: 320, height: 640 },
    { width: 844, height: 390 }
  ]) {
    await page.setViewportSize(size);
    await composer.waitFor();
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
