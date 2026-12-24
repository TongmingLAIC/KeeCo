/* global document, getComputedStyle, innerWidth, requestAnimationFrame */
// Presentation-only browser checks. All /api requests are intercepted; no business database is accessed.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { chromium } from 'playwright';
import { isolateMobileEntry } from './mobile-ui-entry.mjs';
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
    liveRun: { runId: newEntityId(), status: 'waiting' },
    lifecycle: 'open',
    updatedAt: now
  },
  {
    id: newEntityId(),
    title: '整理团队周报',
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
  const origin = process.env.MOBILE_UI_ORIGIN ?? 'http://127.0.0.1:5173';
  await isolateMobileEntry(context, origin);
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
        displayName: '界面验收',
        email: '',
        roles: [],
        productSurface: 'application',
        unavailableFeatures: ['loginPresence']
      };
    else if (path === '/api/v1/projects')
      body = { available: true, localFoldersAvailable: false, projects };
    else if (path === '/api/v1/projects/session-pages')
      body = {
        pages: route
          .request()
          .postDataJSON()
          .queries.map(({ projectIds }) => ({
            ok: true,
            sessions: sessions.filter((row) => projectIds.includes(row.projectId))
          }))
      };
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
    else if (path === '/api/v1/connectors/devices/lan/sessions-list') body = { groups: [] };
    else if (path === '/api/v1/connections') body = { connections: [] };
    else {
      report.unsupported.push(path);
      return route.fulfill({ status: 503, json: { error: 'UI acceptance: service not supplied' } });
    }
    return route.fulfill({ json: body });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror', (error) => report.errors.push(String(error)));
  await page.goto(origin);
  await page.locator('.home-mobile-header button[aria-haspopup="dialog"]').waitFor();
  const shortcuts = page.getByRole('navigation', { name: '首页快捷入口' });
  await shortcuts.waitFor();
  async function checkShortcuts() {
    const row = await shortcuts.boundingBox();
    const links = await shortcuts.getByRole('link').evaluateAll((items) =>
      items.map((item) => {
        const { x, width } = item.getBoundingClientRect();
        const icon = item.querySelector('[aria-hidden="true"]').getBoundingClientRect();
        return { href: item.getAttribute('href'), x, width, iconCenter: icon.y + icon.height / 2 };
      })
    );
    assert.deepEqual(
      links.map((item) => item.href),
      ['/projects', '/files', '/knowledge', '/market']
    );
    for (const [index, link] of links.entries()) {
      assert.ok(Math.abs(link.width - row.width / 4) < 1);
      assert.ok(Math.abs(link.x - (row.x + (index * row.width) / 4)) < 1);
      assert.ok(Math.abs(link.iconCenter - links[0].iconCenter) < 1, JSON.stringify(links));
    }
  }
  await checkShortcuts();
  const composer = page.locator('.mobile-home-composer textarea');
  await composer.fill('保留这段未发送的草稿');
  await composer.blur();
  const recent = page.getByRole('region', { name: '最近会话' });
  const waiting = recent.getByRole('button', { name: /等你确认.*1/ });
  const ordinary = recent.getByRole('link', { name: /整理团队周报/ });
  await ordinary.waitFor();
  await waiting.waitFor();
  await page.screenshot({ path: join(evidence, 'home.png') });
  report.checks.push('four home destinations share one evenly spaced row');
  await waiting.click();
  await ordinary.waitFor({ state: 'hidden' });
  await recent.locator(`a[href="/session/${session}"]`).waitFor();
  assert.equal(await waiting.getAttribute('aria-pressed'), 'true');
  await recent.getByRole('button', { name: '取消', exact: true }).click();
  await ordinary.waitFor();
  assert.equal(await composer.inputValue(), '保留这段未发送的草稿');
  report.checks.push(
    'waiting filter limits the recent list to pending confirmations and preserves the draft'
  );
  await page.locator('.mobile-home-search').click();
  await page.getByRole('dialog').waitFor();
  await page.getByRole('combobox', { name: '搜索工作空间内容' }).fill('梳理');
  await page.getByRole('option', { name: /梳理移动端首页布局/ }).waitFor();
  await page.screenshot({ path: join(evidence, 'search.png') });
  await page.getByRole('button', { name: '关闭搜索' }).click();
  assert.equal(await composer.inputValue(), '保留这段未发送的草稿');
  report.checks.push('inline search and draft retention');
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
  const projectRow = menu.getByRole('button', { name: 'KeeCo', exact: true });
  const projectLink = menu.getByRole('link', { name: '打开项目 · KeeCo', exact: true });
  assert.equal(await projectLink.getAttribute('href'), '/projects?project=' + project);
  if ((await projectRow.getAttribute('aria-expanded')) === 'true') await projectRow.click();
  assert.equal(await projectRow.getAttribute('aria-expanded'), 'false');
  await projectRow.click();
  assert.equal(await projectRow.getAttribute('aria-expanded'), 'true');
  const projectSession = menu.locator(`a.mobile-switch-session[href="/session/${session}"]`);
  await projectSession.waitFor();
  await projectRow.click();
  await projectSession.waitFor({ state: 'hidden' });
  assert.equal(await projectRow.getAttribute('aria-expanded'), 'false');
  assert.equal(await composer.inputValue(), '保留这段未发送的草稿');
  report.checks.push('sidebar project expands and collapses without discarding the home draft');
  await page.getByRole('button', { name: '应用菜单', exact: true }).click();
  await page.getByRole('menuitem', { name: '设置', exact: true }).click();
  await page.locator('.settings-layout-index').waitFor();
  await page.screenshot({ path: join(evidence, 'settings.png') });
  report.checks.push('navigation drawer and grouped settings');
  await page
    .locator('.settings-layout-index')
    .getByRole('link', { name: '常规', exact: true })
    .click();
  await page.getByRole('button', { name: '暗色', exact: true }).click();
  await page.reload();
  await page.getByRole('button', { name: '暗色', exact: true }).waitFor();
  assert.equal(
    await page.locator('html').evaluate((el) => el.classList.contains('theme-dark')),
    true
  );
  assert.notEqual(
    await page.locator('.sess-main').evaluate((el) => getComputedStyle(el).backgroundColor),
    'rgb(255, 255, 255)'
  );
  await page.screenshot({ path: join(evidence, 'settings-dark.png') });
  await page.getByRole('button', { name: '明亮', exact: true }).click();
  report.checks.push('appearance selection persists across reload and changes the actual theme');

  await page.goto(origin);
  for (const size of [
    { width: 320, height: 640 },
    { width: 844, height: 390 }
  ]) {
    await page.setViewportSize(size);
    await composer.waitFor();
    // Resize events reach the visual viewport on the next rendering frame.
    await page.evaluate(() => new Promise(requestAnimationFrame));
    await checkShortcuts();
    const bounds = await composer.boundingBox();
    assert.ok(
      bounds && bounds.y >= 0 && bounds.y + bounds.height <= size.height,
      JSON.stringify({ size, bounds })
    );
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
