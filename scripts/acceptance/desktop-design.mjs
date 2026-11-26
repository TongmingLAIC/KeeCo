/* global document, innerWidth, innerHeight */
import assert from 'node:assert/strict';
import { join } from 'node:path';

const heading =
  /^(今天，想做点什么？|What would you like to do today\?|欢迎使用 KeeCo|Welcome to KeeCo)$/;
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
async function enter(page, label, value) {
  const input = page.getByRole('textbox', { name: label, exact: true });
  await input.fill(value);
  await input.press('Tab');
  return input;
}
async function capture(page, evidence, report, name) {
  await page.screenshot({ path: join(evidence, `${name}.png`), animations: 'disabled' });
  report.screenshots.push(`${name}.png`);
}
async function settledBox(locator, matches, description) {
  const end = Date.now() + 10000;
  let box;
  while (Date.now() < end) {
    box = await locator.boundingBox();
    if (box && matches(box)) return box;
    await new Promise((done) => setTimeout(done, 50));
  }
  assert.fail(`${description}: ${JSON.stringify(box)}`);
}

async function eventAfter(request, id, check) {
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    const event = (await request('/api/v1/meeting-agenda')).events.find((item) => item.id === id);
    if (event && check(event)) return event;
    await new Promise((done) => setTimeout(done, 200));
  }
  throw new Error('Saved agenda fields were not readable');
}

/** Exercise the installed renderer and real isolated storage without model or external grants. */
export async function firstLaunch({ page, origin, request, evidence, report }) {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole('heading', { name: heading }).first().waitFor({ state: 'visible' });
  await dismissSetup(page);
  await page
    .getByRole('heading', { name: /^(今天，想做点什么？|What would you like to do today\?)$/ })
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
  await page.getByRole('heading', { name: '今天，想做点什么？', exact: true }).waitFor();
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

  await navigate(page, origin, '/session/agenda');
  await page.getByRole('button', { name: '新建日程', exact: true }).click();
  const form = page.getByRole('dialog', { name: '新建日程', exact: true });
  await form.getByRole('textbox', { name: '标题', exact: true }).click();
  // The opening animation scales the modal before it reaches its designed bounds.
  const formBox = await settledBox(
    form,
    (box) => Math.abs(box.width - 720) <= 1 && Math.abs(box.height - 840) <= 1,
    'Schedule form did not settle at 720×840'
  );
  await page.setViewportSize({ width: 900, height: 700 });
  const shortBox = await settledBox(
    form,
    (box) => box.height > 0 && box.height <= 652,
    'Schedule form did not fit the short viewport'
  );
  const submitBox = await settledBox(
    form.getByRole('button', { name: '创建日程', exact: true }),
    (box) => box.y >= 0 && box.y + box.height <= 700,
    'Schedule submit action was outside the short viewport'
  );
  report.design.form = { normal: formBox, short: shortBox, shortSubmit: submitBox };
  await capture(page, evidence, report, 'agenda-short-viewport-zh');
  await page.setViewportSize({ width: 1440, height: 1000 });
  report.design.checks.push('form_design_capacity_and_short_viewport_actions');
  await page.getByRole('textbox', { name: '标题', exact: true }).fill('隔离设计验收日程');
  const day = new Date();
  day.setDate(day.getDate() + 1);
  const date = [
    day.getFullYear(),
    String(day.getMonth() + 1).padStart(2, '0'),
    String(day.getDate()).padStart(2, '0')
  ].join('-');
  await enter(page, '时区', 'UTC+08:00');
  await enter(page, '开始时间', `${date} 18:00`);
  await enter(page, '结束时间', `${date} 18:30`);
  await page.getByRole('textbox', { name: '地点', exact: true }).fill('隔离会议室');
  await page.getByRole('textbox', { name: '参与人', exact: true }).fill('验收甲、验收乙');
  await page.getByRole('textbox', { name: '描述', exact: true }).fill('第一行说明\n第二行说明');
  await form.getByText('新建日程', { exact: true }).click();
  await capture(page, evidence, report, 'agenda-create-filled-zh');
  const invalid = await enter(page, '开始时间', '2026-02-30 18:00');
  await page.getByRole('button', { name: '创建日程', exact: true }).click();
  assert.equal(await invalid.inputValue(), '2026-02-30 18:00');
  assert.equal((await request('/api/v1/meeting-agenda')).events.length, 0);
  await capture(page, evidence, report, 'agenda-invalid-preserved-zh');
  await enter(page, '开始时间', `${date} 18:00`);
  await page.getByRole('button', { name: '创建日程', exact: true }).click();
  await page.getByRole('dialog', { name: '新建日程', exact: true }).waitFor({ state: 'hidden' });
  const created = (await request('/api/v1/meeting-agenda')).events.find(
    (item) => item.title === '隔离设计验收日程'
  );
  assert.ok(created);
  assert.equal(created.startsAt, `${date}T10:00:00.000Z`);
  assert.deepEqual(created.participants, ['验收甲', '验收乙']);
  assert.equal(created.description, '第一行说明\n第二行说明');
  assert.equal(created.reminderMinutesBefore, 15);
  await navigate(page, origin, `/session/agenda?event=${created.id}`);
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  const editedStart = await enter(page, '开始时间', `${date} 18:00:27`);
  assert.match(await editedStart.inputValue(), /:27$/);
  const editedEnd = await enter(page, '结束时间', `${date} 18:30:42`);
  assert.match(await editedEnd.inputValue(), /:42$/);
  await page.getByRole('textbox', { name: '地点', exact: true }).fill('');
  await page.getByRole('textbox', { name: '参与人', exact: true }).fill('验收甲');
  await page.getByRole('textbox', { name: '描述', exact: true }).fill('修改后保留的描述');
  await choose(page, '提醒', '不提醒');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  const saved = await eventAfter(
    request,
    created.id,
    (event) => event.reminderMinutesBefore === null && event.startsAt.endsWith('27.000Z')
  );
  assert.equal(saved.startsAt, `${date}T10:00:27.000Z`);
  assert.equal(saved.endsAt, `${date}T10:30:42.000Z`);
  assert.deepEqual(saved.participants, ['验收甲']);
  assert.equal(saved.description, '修改后保留的描述');
  assert.equal(saved.location, undefined);
  await page.getByText('修改后保留的描述', { exact: true }).waitFor({ state: 'visible' });
  await capture(page, evidence, report, 'agenda-detail-saved-zh');
  report.design.checks.push(
    'minute_input_and_invalid_blur_submit',
    'personal_event_details_create_edit_read',
    'seconds_and_location_clear_preserved'
  );

  const openSession = page.getByRole('button', { name: '打开会话', exact: true });
  if (await openSession.isVisible()) {
    await openSession.click();
    await page.waitForURL(/\/session\/[0-9a-f-]+/);
    await page.waitForLoadState('networkidle');
    await capture(page, evidence, report, 'agenda-shared-session-zh');
    report.design.checks.push('agenda_opens_shared_session');
  }

  await navigate(page, origin, '/?homeView=todos');
  await page.getByRole('button', { name: '新增待办', exact: true }).click();
  await page.getByRole('textbox', { name: '待办名称', exact: true }).fill('隔离设计验收待办');
  await page.getByRole('button', { name: '创建待办', exact: true }).click();
  await page
    .getByRole('button', { name: '隔离设计验收待办', exact: true })
    .waitFor({ state: 'visible' });
  const todoDetail = page.getByRole('dialog', { name: '待办详情', exact: true });
  if (await todoDetail.isVisible()) {
    await capture(page, evidence, report, 'todo-detail-created-zh');
    await todoDetail.getByRole('button', { name: /^(关闭|Close)$/ }).click();
    await todoDetail.waitFor({ state: 'hidden' });
  }
  await ready(page);
  await capture(page, evidence, report, 'todos-populated-light-zh');
  report.design.checks.push('home_todo_create');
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
    ['authorizations', '/authorizations'],
    ['general-settings', '/settings'],
    ['conversation-preferences', '/settings?section=preferences'],
    ['voice', '/settings?section=voice'],
    ['performance', '/settings?section=performance'],
    ['companion', '/settings/companion'],
    ['devices', '/profile/devices'],
    ['connections', '/profile/connections'],
    ['notifications', '/notifications'],
    ['version-help', '/settings?section=about']
  ]) {
    if (name === 'files') {
      await page.goto(origin + path);
      await page.getByRole('link', { name: '会话产物', exact: true }).waitFor();
    } else {
      await navigate(page, origin, path);
    }
    if (name === 'authorizations' || name === 'connections') {
      await page.waitForURL(origin + '/settings/capabilities/plugins');
    }
    if (name === 'files') {
      const categories = page.getByRole('navigation', { name: '资料分类', exact: true });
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
      await categories.getByRole('link', { name: '会话产物', exact: true }).click();
    }
    await capture(page, evidence, report, `route-${name}-zh`);
    report.design.routes.push({
      name,
      path,
      title:
        name === 'files'
          ? await page
              .getByRole('navigation', { name: '资料分类', exact: true })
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
  await navigate(page, origin, '/settings#settings-home-layout');
  await page.getByRole('combobox', { name: '首页布局', exact: true }).waitFor({ state: 'visible' });
  assert.equal(new URL(page.url()).hash, '#settings-home-layout');
  report.design.checks.push('legacy_settings_anchor_route');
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
  return {
    previewFile,
    event: (await request('/api/v1/meeting-agenda')).events.find((item) => item.id === saved.id)
  };
}

export async function relaunch({ page, origin, request, evidence, report, state }) {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole('heading', { name: heading }).first().waitFor({ state: 'visible' });
  await dismissSetup(page);
  const saved = (await request('/api/v1/meeting-agenda')).events.find(
    (item) => item.id === state.event.id
  );
  assert.deepEqual(saved, state.event);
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
  await navigate(page, origin, `/session/agenda?event=${state.event.id}`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  assert.equal(
    await page.getByRole('textbox', { name: 'Participants', exact: true }).inputValue(),
    '验收甲'
  );
  assert.equal(
    await page.getByRole('textbox', { name: 'Description', exact: true }).inputValue(),
    '修改后保留的描述'
  );
  await capture(page, evidence, report, 'agenda-relaunch-edit-en');
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
  report.design.checks.push(
    'relaunch_preserves_event_identity_and_all_fields',
    'relaunch_preserves_language_theme_font'
  );
}
