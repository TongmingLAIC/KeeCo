/* global document, innerWidth, innerHeight */
import assert from 'node:assert/strict';
import { join } from 'node:path';

const heading =
  /^(一念起尘埃，众念筑经纬|One thought stirs the dust\. Many weave a world\.|欢迎使用 KeeCo|Welcome to KeeCo)$/;
const welcome = /^(欢迎使用 KeeCo|Welcome to KeeCo)$/;
async function dismissSetup(page) {
  const title = page.getByRole('heading', { name: welcome });
  if (await title.isVisible()) {
    await page
      .getByRole('dialog')
      .filter({ has: title })
      .getByRole('button', { name: /^(关闭|Close)$/ })
      .click();
  }
}
async function ready(page) {
  await page.waitForLoadState('domcontentloaded');
  await dismissSetup(page);
  await page.getByRole('heading', { level: 1 }).first().waitFor({ state: 'visible' });
  assert.equal(await page.getByText('页面加载出错', { exact: true }).count(), 0);
}
async function navigate(page, origin, path) {
  await page.goto(origin + path);
  await ready(page);
}
async function choose(page, label, option) {
  await page.getByRole('combobox', { name: label, exact: true }).click();
  await page.getByRole('option', { name: option, exact: true }).click();
}
async function capture(page, evidence, report, name) {
  await page.screenshot({ path: join(evidence, `${name}.png`), animations: 'disabled' });
  report.screenshots.push(`${name}.png`);
}
/** Exercise the installed renderer and real isolated storage without model or external grants. */
export async function firstLaunch({ page, origin, request, evidence, report }) {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole('heading', { name: heading }).first().waitFor({ state: 'visible' });
  await dismissSetup(page);
  await page
    .getByRole('heading', {
      name: /^(一念起尘埃，众念筑经纬|One thought stirs the dust\. Many weave a world\.)$/
    })
    .waitFor({ state: 'visible' });
  await page.getByRole('button', { name: /^(应用菜单|App menu|Application menu)$/ }).click();
  await page.getByRole('menuitem', { name: /^(设置|Settings)$/ }).click();
  const language = page.getByRole('combobox', { name: /^(界面语言|Interface language)$/ });
  await language.waitFor({ state: 'visible' });
  if ((await language.getAttribute('aria-label')) === 'Interface language') {
    await choose(page, 'Interface language', '简体中文');
  }
  await page.getByRole('combobox', { name: '消息追加方式', exact: true }).waitFor();
  await capture(page, evidence, report, 'general-settings-initial');
  await page.getByRole('button', { name: '明亮', exact: true }).click();
  await choose(page, '主题', '蓝色');
  await capture(page, evidence, report, 'appearance-light-zh');
  await page
    .getByRole('navigation', { name: '主导航' })
    .getByRole('link', { name: '会话', exact: true })
    .click();
  await page.waitForURL(origin + '/');
  await ready(page);
  await page.getByRole('heading', { name: '一念起尘埃，众念筑经纬', exact: true }).waitFor();
  assert.equal(await page.locator('.home-dashboard-grid').count(), 0);
  await capture(page, evidence, report, 'home-empty-light-zh');
  const layout = await page.evaluate(() => {
    const box = (selector) => {
      const rect = document.querySelector(selector).getBoundingClientRect();
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    };
    return {
      viewport: [innerWidth, innerHeight],
      rail: box('.workspace-rail'),
      history: box('.sess-history')
    };
  });
  assert.deepEqual(layout.viewport, [1440, 1000]);
  assert.equal(layout.rail.width, 72);
  assert.equal(layout.history.width, 260);
  report.design = {
    layout,
    modelConfiguration: 'unconfigured; no real-model calls',
    routes: [],
    checks: [
      'appearance_and_conversation_on_general_settings',
      'main_navigation_returns_home',
      'home_welcome_without_dashboard'
    ]
  };

  const fixture = await page.request.post(origin + '/api/self/v1/agent-attachments', {
    headers: { origin },
    multipart: {
      file: {
        name: 'desktop-design-fixture.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('Isolated desktop file preview fixture.')
      }
    }
  });
  assert.ok(fixture.ok(), 'Unable to seed the file preview fixture: ' + fixture.status());
  let previewFile;
  for (const [name, path] of [
    ['files', '/files'],
    ['capabilities', '/market/plugins'],
    ['automations', '/automations'],
    ['permissions', '/permission-control'],
    ['general-settings', '/settings'],
    ['conversation-preferences', '/settings?section=preferences'],
    ['voice', '/settings?section=voice'],
    ['performance', '/settings?section=performance'],
    ['devices', '/profile/devices'],
    ['connections', '/profile/connections'],
    ['notifications', '/notifications'],
    ['version-help', '/settings?section=about']
  ]) {
    if (name === 'files') {
      await page.goto(origin + path);
      await page.getByRole('link', { name: '产物', exact: true }).waitFor();
    } else {
      await navigate(page, origin, path);
    }
    if (name === 'authorizations' || name === 'connections') {
      await page.waitForURL(origin + '/settings/capabilities/plugins');
    }
    if (name === 'files') {
      const categories = page.getByRole('navigation', { name: '文件位置', exact: true });
      assert.equal(
        await categories.getByRole('link', { name: '模板', exact: true }).getAttribute('href'),
        '/files?section=templates'
      );
      const entry = page.getByRole('button', { name: 'desktop-design-fixture.txt', exact: true });
      await entry.waitFor({ state: 'visible' });
      previewFile = (
        await request('/api/v1/files?view=library&query=desktop-design-fixture')
      ).data.find((item) => item.name === 'desktop-design-fixture.txt');
      assert.ok(previewFile);
      assert.match(
        previewFile.id,
        /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      );
      report.design.checks.push('local_file_uses_backend_identity');
      await entry.click();
      await page
        .getByText('Isolated desktop file preview fixture.', { exact: true })
        .waitFor({ state: 'visible' });
      await capture(page, evidence, report, 'local-file-preview-zh');
      report.design.checks.push('local_file_preview');
      await page.getByRole('button', { name: '返回文件列表', exact: true }).click();
      await page
        .getByRole('button', { name: 'desktop-design-fixture.txt', exact: true })
        .waitFor({ state: 'visible' });
      await page.goto(origin + '/files?view=recent');
      const filters = page.getByRole('group', { name: '全部资料筛选', exact: true });
      await filters.getByRole('button', { name: '收藏', exact: true }).click();
      await filters.getByRole('button', { name: '收藏', exact: true, pressed: true }).waitFor();
      assert.equal(new URL(page.url()).searchParams.get('view'), 'favorites');
      await filters.getByRole('button', { name: '最近更新', exact: true }).click();
      await page
        .getByRole('button', { name: 'desktop-design-fixture.txt', exact: true })
        .waitFor({ state: 'visible' });
      report.design.checks.push('resource_filters_preserve_query_and_results');
      await categories.getByRole('link', { name: '产物', exact: true }).click();
    }
    await capture(page, evidence, report, `route-${name}-zh`);
    report.design.routes.push({
      name,
      path,
      title:
        name === 'files'
          ? await page
              .getByRole('navigation', { name: '文件位置', exact: true })
              .locator('a[aria-current="page"]')
              .innerText()
          : await page.getByRole('heading', { level: 1 }).first().innerText()
    });
  }
  await navigate(page, origin, '/settings?section=advanced');
  await page
    .getByRole('combobox', { name: '消息追加方式', exact: true })
    .waitFor({ state: 'visible' });
  report.design.checks.push('legacy_advanced_settings_route');
  await navigate(page, origin, '/settings?section=appearance');
  await page.getByRole('button', { name: '暗色', exact: true }).click();
  await capture(page, evidence, report, 'appearance-dark-zh');
  await choose(page, '界面语言', 'English');
  await page
    .getByRole('heading', { name: 'Appearance', exact: true })
    .waitFor({ state: 'visible' });
  await page.getByRole('combobox', { name: 'Font size', exact: true }).click();
  await page.getByRole('option', { name: /16 px/ }).click();
  await capture(page, evidence, report, 'appearance-dark-en');
  report.design.checks.push('appearance_language_theme_font_save');
  return { previewFile };
}

export async function relaunch({ page, origin, request, evidence, report, state }) {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole('heading', { name: heading }).first().waitFor({ state: 'visible' });
  await dismissSetup(page);
  const imported = await request(
    `/api/v1/files/entry?kind=${state.previewFile.kind}&id=${state.previewFile.id}`
  );
  assert.equal(imported.name, 'desktop-design-fixture.txt');
  assert.equal(imported.id, state.previewFile.id);
  report.design.checks.push('relaunch_preserves_preview_file_identity');
  await navigate(page, origin, '/settings?section=appearance');
  await page
    .getByRole('heading', { name: 'Appearance', exact: true })
    .waitFor({ state: 'visible' });
  await page.getByRole('button', { name: 'Dark', exact: true, pressed: true }).waitFor();
  assert.match(
    await page.getByRole('region', { name: 'Font size', exact: true }).innerText(),
    /16 px/
  );
  await capture(page, evidence, report, 'appearance-relaunch-en');
  report.design.checks.push('relaunch_preserves_language_theme_font');
}
