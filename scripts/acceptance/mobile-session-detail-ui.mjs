/* global document, innerWidth, innerHeight, getComputedStyle, localStorage, visualViewport -- Playwright browser callbacks. */
// Presentation-only browser checks. All /api requests are intercepted; no business database is accessed.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { URLSearchParams } from 'node:url';
import { chromium, webkit } from 'playwright';
import { isolateMobileEntry } from './mobile-ui-entry.mjs';
import { newEntityId } from '@keeco/ids';
import { projectSessionProcess } from '@keeco/session/process-projection';
const useWebkit = process.argv.includes('--webkit');
const uiOrigin = process.env.MOBILE_UI_ORIGIN ?? 'http://127.0.0.1:5173';
const evidence = resolve(`.local/mobile-session-detail-ui${useWebkit ? '-webkit' : ''}`);
await mkdir(evidence, { recursive: true });
const account = newEntityId(),
  tenant = newEntityId(),
  project = newEntityId(),
  session = newEntityId();
const now = new Date().toISOString();
const unavailableSession = newEntityId();
const remoteQuery = new URLSearchParams({
  device: newEntityId(),
  pairing: newEntityId(),
  grant: newEntityId()
});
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
    title: '简化日程并新增文本解析',
    revision: 1,
    controlRevision: 0,
    policyRevision: 1,
    stopEpoch: 0,
    mainRunId: null,
    createdAt: now,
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
let timelinePage;
const browser = await (useWebkit ? webkit : chromium).launch({ headless: true });
try {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true
  });
  await isolateMobileEntry(context, uiOrigin);
  await context.routeWebSocket('**/*', () => {});
  await context.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (!path.startsWith('/api/')) return route.continue();
    let body;
    if (path === '/api/public/v1/auth-mode') body = { mode: 'managed' };
    else if (path === '/api/self/v1/models/default')
      body = {
        defaultModelId: 'auto',
        effectiveModelId: 'ui-fixture',
        displayName: '验收模型',
        available: true
      };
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
    else if (path === '/api/v1/connectors/devices/lan/sessions-request')
      body = { status: 503, body: { error: '会话读取失败' } };
    else if (path === `/api/v1/sessions/${session}`)
      body = { session: sessions[0], role: 'owner', liveRun: null, inputs: [], eventHead: 0 };
    else if (path === `/api/v1/sessions/${session}/items`)
      body = timelinePage ??= {
        items: [
          {
            itemId: newEntityId(),
            sessionId: session,
            kind: 'user_message',
            parentItemId: null,
            revision: 1,
            throughCursor: '0',
            audience: 'members',
            payload: { text: '整理日程，并保留这次会话的记录。', inputSeq: 1 }
          },
          {
            itemId: newEntityId(),
            sessionId: session,
            kind: 'agent_message',
            parentItemId: null,
            revision: 1,
            throughCursor: '0',
            audience: 'members',
            payload: {
              text: '已整理日程，保留了原有会议记录。\n\n**当前尚未接通真实会议来源。** 授权成功后可继续同步。\n\n- 查看已有日程\n- 核对会议时间\n- 保留未完成事项\n\n长链接与代码会保留原文：https://example.com/meetings/calendar/synchronization/details?source=mobile-session-preview\n\n后续处理结果将继续显示在当前会话中。',
              phase: 'final_answer',
              agentProfile: { agentId: newEntityId(), name: '日程助手' },
              runId: newEntityId(),
              timelineAt: now,
              lastEventType: 'agent.message.committed',
              answeringInputSeq: 1
            }
          }
        ].map((item) => ({ ...item, process: projectSessionProcess(item) })),
        through: 0,
        hasMore: false,
        policyRevision: 1
      };
    else if (path === `/api/v1/sessions/${session}/events`)
      return route.fulfill({
        contentType: 'text/event-stream',
        body: ': presentation fixture\n\n'
      });
    else if (path === `/api/v1/sessions/${session}/creations`) body = { creations: [] };
    else if (path === `/api/v1/sessions/${session}/optimizations`) body = { optimizations: [] };
    else if (path === `/api/v1/sessions/${session}/members`) body = { members: [] };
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
    else if (path === '/api/v1/user-terminals/environment') body = { available: false, shells: [] };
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
  page.on('console', (entry) => {
    if (entry.type() === 'error' && !entry.text().includes('Failed to load resource')) {
      (report.consoleErrors ??= []).push(entry.text());
    }
  });
  const header = page.locator('.sess-conversation-header:has([data-mobile-heading]):visible');
  const newSession = header.getByRole('button', { name: '新建会话', exact: true });
  const navigation = header.getByRole('button', { name: '展开导航', exact: true });
  const sessionActions = header.getByRole('button', { name: '会话操作', exact: true });
  const checkHeader = async (back) => {
    await newSession.waitFor();
    assert.deepEqual(
      await header
        .locator('button')
        .evaluateAll((buttons) => buttons.map((button) => button.getAttribute('aria-label'))),
      [back, '展开导航', '新建会话', '会话操作']
    );
  };
  await page.goto(`${uiOrigin}/session/${unavailableSession}?${remoteQuery}`);
  await page.getByText('设备会话读取失败', { exact: true }).waitFor();
  await checkHeader('返回设备会话');
  await newSession.tap();
  await page.waitForURL(`${uiOrigin}/`);
  await page.locator('.mobile-new-conversation:visible').waitFor();
  const homeInput = page.locator('.mobile-home-composer textarea:visible');
  assert.equal(await homeInput.inputValue(), '');
  const homeSurface = page.locator('.mobile-home-composer .agent-input-composer:visible');
  await homeInput.blur();
  assert.equal(await homeSurface.getAttribute('data-mobile-expanded'), null);
  const compact = await homeInput.boundingBox();
  await homeInput.tap();
  assert.equal(await homeSurface.getAttribute('data-mobile-expanded'), 'true');
  assert.ok((await homeInput.boundingBox()).width > compact.width);
  await page.goto(`${uiOrigin}/session/${session}`);
  await page.getByText('已整理日程，保留了原有会议记录。', { exact: false }).waitFor();
  const composer = page.locator('.sess-composer textarea').filter({ visible: true });
  await checkHeader('返回首页');
  await newSession.tap();
  await page.waitForURL(`${uiOrigin}/session?project=${project}&compose=1`);
  await page.getByRole('heading', { name: '新的会话', exact: true }).waitFor();
  assert.equal(await composer.inputValue(), '');
  report.checks.push(
    'fresh local conversations retain the current project and leave failed remote sessions unscoped'
  );
  await page.goBack();
  await checkHeader('返回首页');
  const composerBottomGap = () =>
    page
      .locator('.sess-composer-wrap:visible')
      .last()
      .evaluate((el) => Math.abs(el.getBoundingClientRect().bottom - visualViewport.height));
  const more = page.getByRole('article').getByRole('button', { name: '更多操作', exact: true });
  const actions = page.getByRole('dialog', { name: '会话操作', exact: true });
  const historyMore = { name: sessions[0].title + ' 的更多操作', exact: true };
  const inputSurface = page
    .locator('.sess-composer .agent-input-composer')
    .filter({ visible: true });
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await composer.fill('');
    await composer.blur();
    assert.equal(await inputSurface.getAttribute('data-mobile-expanded'), 'true');
    const resting = await composer.boundingBox();
    await page.screenshot({ path: join(evidence, `composer-resting-${width}.png`) });
    await composer.tap();
    assert.equal(await inputSurface.getAttribute('data-mobile-expanded'), 'true');
    const editing = await composer.boundingBox();
    assert.ok(
      editing.width >= width - 80 && editing.width === resting.width,
      'the session toolbar stays below the full-width input'
    );
    const modelButton = inputSurface.getByRole('button', { name: '配置模型与执行偏好' });
    const sendButton = inputSurface.getByRole('button', { name: '发送', exact: true });
    for (const control of [modelButton, sendButton]) {
      const box = await control.boundingBox();
      assert.ok(
        box && box.x >= 0 && box.x + box.width <= width && box.y >= editing.y + editing.height
      );
    }
    await page.screenshot({ path: join(evidence, `composer-editing-${width}.png`) });
    await modelButton.tap();
    await page.getByRole('menu', { name: '任务偏好' }).waitFor();
    await page.getByRole('menu', { name: '任务偏好' }).locator(':focus').waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('menu', { name: '任务偏好' }).waitFor({ state: 'hidden' });
    assert.equal(await modelButton.evaluate((button) => document.activeElement === button), true);
    await composer.fill('保留草稿与光标');
    await composer.evaluate((input) => input.setSelectionRange(2, 4));
    await inputSurface.getByRole('button', { name: '选择执行权限' }).tap();
    await page.getByRole('menu', { name: '执行权限' }).waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('menu', { name: '执行权限' }).waitFor({ state: 'hidden' });
    assert.deepEqual(
      await composer.evaluate((input) => [input.selectionStart, input.selectionEnd]),
      [2, 4]
    );
    await composer.blur();
    assert.equal(await composer.inputValue(), '保留草稿与光标');
    assert.equal(await inputSurface.getAttribute('data-mobile-expanded'), 'true');
    report.checks.push(
      `${width}px: model and permission controls remain below full-width text; taps preserve caret and draft`
    );
  }
  await composer.fill('保留这段未发送的草稿');
  await composer.blur();
  for (const size of [
    { width: 390, height: 844 },
    { width: 320, height: 640 },
    { width: 844, height: 390 }
  ]) {
    await page.setViewportSize(size);
    await page.waitForFunction(() => {
      const root = document.querySelector('.unified-workspace');
      return root && Math.abs(root.getBoundingClientRect().height - innerHeight) < 2;
    });
    await header.waitFor();
    const box = await composer.boundingBox();
    assert.ok((await composerBottomGap()) < 2, 'the input follows the visible viewport');
    assert.ok(
      box && box.y >= 0 && box.y + box.height <= size.height,
      JSON.stringify({ size, box })
    );
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      false
    );
    assert.equal(await page.locator('.mobile-page-header').filter({ visible: true }).count(), 0);
    await page.screenshot({ path: join(evidence, `conversation-${size.width}.png`) });
    await checkHeader('返回首页');
    await sessionActions.click();
    const workspace = actions.getByRole('button', { name: '打开工作区', exact: true });
    await workspace.click({ trial: true });
    const menuBox = await actions.boundingBox();
    assert.ok(
      menuBox &&
        menuBox.x >= 0 &&
        menuBox.x + menuBox.width <= size.width &&
        menuBox.y + menuBox.height <= size.height,
      JSON.stringify({ size, menuBox })
    );
    await page.screenshot({ path: join(evidence, `menu-${size.width}.png`) });
    await workspace.click();
    await page.getByRole('navigation', { name: '工具快捷入口' }).waitFor();
    await page.getByRole('button', { name: '返回会话', exact: true }).click();
    assert.equal(await composer.inputValue(), '保留这段未发送的草稿');
    report.checks.push(
      `${size.width}px: one header, composer and menu inside viewport; workspace round trip keeps draft`
    );
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await navigation.click();
  const drawer = page.getByRole('complementary', { name: '主导航' });
  const projectToggle = drawer.getByRole('button', { name: projects[0].name, exact: true });
  const projectSession = drawer.locator(`a.mobile-switch-session[href="/session/${session}"]`);
  await projectSession.waitFor();
  assert.equal(await projectToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(await projectSession.getAttribute('aria-current'), 'page');
  await projectSession.press('Shift+F10');
  await page.getByRole('dialog', historyMore).waitFor();
  await page.getByRole('menuitem', { name: '重命名会话', exact: true }).click();
  await page.getByRole('dialog').waitFor();
  const renameInput = page.getByRole('textbox', { name: '会话名称' });
  await renameInput.focus();
  for (const scale of [12 / 14, 1, 18 / 14]) {
    await page.evaluate((value) => {
      document.documentElement.style.setProperty('--keeco-font-size-scale', String(value));
    }, scale);
    assert.ok(await renameInput.evaluate((el) => parseFloat(getComputedStyle(el).fontSize) >= 16));
  }
  await page.evaluate(() =>
    document.documentElement.style.removeProperty('--keeco-font-size-scale')
  );
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await projectSession.click();
  await header.waitFor();
  assert.equal(await composer.inputValue(), '保留这段未发送的草稿');
  report.checks.push('existing rename dialog opens and cancelling retains draft');
  // A fresh session has no ID yet; it still owns the single mobile toolbar.
  await page.waitForLoadState('networkidle');
  await page.goto(`${uiOrigin}/session`);
  await page.getByRole('heading', { name: '新的会话', exact: true }).waitFor();
  assert.equal(await page.locator('.mobile-page-header').filter({ visible: true }).count(), 0);
  assert.equal(await header.filter({ visible: true }).count(), 1);
  await composer.fill('新会话草稿');
  await page.getByRole('button', { name: '打开工作区', exact: true }).click();
  await page.getByRole('button', { name: '返回会话', exact: true }).click();
  assert.equal(await composer.inputValue(), '新会话草稿');
  await page.screenshot({ path: join(evidence, 'new-session.png') });
  report.checks.push('new session has one header and keeps draft across workspace switch');
  await page.waitForLoadState('networkidle');
  await page.goto(`${uiOrigin}/session/${session}`);
  await header.waitFor();
  await page.getByRole('button', { name: '返回首页', exact: true }).click();
  await page.locator('.mobile-session-home .mobile-device-trigger:visible').waitFor();
  await page.getByRole('button', { name: '展开导航', exact: true }).click();
  await drawer.getByRole('button', { name: '应用菜单', exact: true }).click();
  await page.getByRole('menuitem', { name: '设置', exact: true }).click();
  const settings = page.getByRole('navigation', { name: '设置分类' });
  await settings.getByRole('link', { name: '常规', exact: true }).click();
  assert.equal(await page.locator('.mobile-page-header').filter({ visible: true }).count(), 1);
  await page.getByRole('button', { name: '暗色', exact: true }).click();
  for (const section of ['版本与帮助', '我的设备']) {
    await page.getByRole('button', { name: '返回设置', exact: true }).click();
    await settings.getByRole('link', { name: section, exact: true }).click();
    await page.getByRole('heading', { name: section, level: 1, exact: true }).waitFor();
    const geometry = await page.locator('.settings-layout-panel').evaluate((el) => ({
      width: el.clientWidth,
      contentWidth: el.scrollWidth,
      pageWidth: document.documentElement.scrollWidth,
      viewport: innerWidth
    }));
    assert.ok(
      geometry.contentWidth <= geometry.width + 1 && geometry.pageWidth <= geometry.viewport,
      JSON.stringify(geometry)
    );
    await page.screenshot({
      path: join(evidence, 'settings-' + encodeURIComponent(section) + '.png')
    });
  }
  report.checks.push(
    'narrow Web category picker reaches about and devices without horizontal overflow'
  );
  await page.waitForLoadState('networkidle');
  await page.goto(`${uiOrigin}/session/${session}`);
  await header.waitFor();
  await composer.waitFor();
  await page.screenshot({ path: join(evidence, 'conversation-dark.png') });
  await more.click();
  await actions.waitFor();
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(evidence, 'menu-dark.png') });
  await page.keyboard.press('Escape');
  await actions.waitFor({ state: 'hidden' });
  await more.focus();
  await page.keyboard.press('Enter');
  await actions.getByRole('button', { name: '所属项目', exact: true }).waitFor();
  assert.equal(await actions.getByRole('button', { name: '浏览器交互', exact: true }).count(), 0);
  await page.keyboard.press('Escape');
  report.checks.push(
    'settings header restored after leaving session; dark theme and keyboard menu'
  );
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.locator('.sess-conversation[data-mobile-detail]').waitFor({ state: 'detached' });
  assert.equal(await page.getByRole('button', { name: '打开浏览器交互', exact: true }).count(), 0);
  const history = page.getByRole('navigation', { name: '会话历史' });
  await history
    .getByRole('link', { name: new RegExp(sessions[0].title) })
    .first()
    .hover();
  await history.getByRole('button', historyMore).first().waitFor();
  assert.equal(await page.locator('.sess-conversation[data-mobile-detail]').count(), 0);
  await page.screenshot({ path: join(evidence, 'conversation-desktop.png') });
  report.checks.push(
    'desktop toolbar keeps session actions without the retired interaction overview'
  );
  assert.equal(report.errors.length, 0, report.errors.join('\n'));
  assert.equal(report.consoleErrors?.length ?? 0, 0, report.consoleErrors?.join('\n'));
  report.passed = true;
} catch (error) {
  const failedPage = browser.contexts()[0]?.pages()[0];
  if (failedPage) {
    await failedPage.screenshot({ path: join(evidence, 'failure.png') });
    report.visibleText = await failedPage.locator('body').innerText();
  }
  report.failure = String(error.stack ?? error);
  process.exitCode = 1;
} finally {
  await browser.close();
  report.cleaned = true;
  report.unsupported = [...new Set(report.unsupported)];
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}
