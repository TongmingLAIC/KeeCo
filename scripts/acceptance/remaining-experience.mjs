/* global Event, document, innerWidth */
// Requires ui-system-browser.mjs and the disposable community OAuth preview.
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { pluginTool } from '../lib/plugin-tools.mjs';
const { SqlNotificationStore } = await pluginTool('notifications.store');

const fixture = JSON.parse(await readFile('.local/control-audit/browser-environment.json', 'utf8'));
const info = JSON.parse(await readFile(process.env.COMMUNITY_PREVIEW_INFO, 'utf8'));
assert.match(fixture.schema, /^ui_system_[a-f0-9]+$/);
assert.equal(new URL(fixture.personal).origin, 'http://127.0.0.1:4347');
assert.equal(info.password, 'Isolated-test-password-2026');
for (const origin of [info.adminOrigin, info.communityOrigin]) {
  assert.equal(new URL(origin).hostname, '127.0.0.1');
  assert.ok(!['5188', '5175', '8081'].includes(new URL(origin).port));
}
const evidence = resolve(
  process.env.REMAINING_EXPERIENCE_EVIDENCE || '.local/remaining-experience-acceptance'
);
await mkdir(evidence, { recursive: true });
const report = { passed: false, checks: [], pageErrors: [], schema: fixture.schema };
const baseConfig = await loadConfig('.local/test-database.yaml');
const connection = new URL(baseConfig.database.connectionString);
assert.equal(connection.hostname, '127.0.0.1');
assert.equal(connection.port, '55432');
connection.searchParams.set(
  'options',
  `-c search_path=${fixture.schema} -c transaction_timeout=30s`
);
const pool = createPool(
  { ...baseConfig.database, connectionString: connection.toString() },
  () => {}
);
const browser = await chromium.launch({ headless: true });
let latest;
const track = (page) => {
  latest = page;
  page.setDefaultTimeout(20000);
  page.on('pageerror', (e) => report.pageErrors.push(e.message));
};
const check = (name) => {
  console.log('PASS:', name);
  report.checks.push(name);
};
const screenshot = (page, name) =>
  page.screenshot({ path: resolve(evidence, name + '.png'), fullPage: true });
async function login(page, username, password = info.password) {
  await page.goto(info.adminOrigin + '/admin/login');
  await page.getByPlaceholder('请输入用户名或邮箱').fill(username);
  await page.getByPlaceholder('请输入密码').fill(password);
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: /^登\s*录$/ }).click();
  await page.waitForURL((url) => ['/admin/publish/mine', '/admin/home'].includes(url.pathname));
}
try {
  const owner = (
    await pool.query(
      "SELECT id,tenant_id FROM identity_users WHERE email='ui-personal@example.test'"
    )
  ).rows[0];
  assert.ok(owner);
  await pool.query("DELETE FROM app_notifications WHERE user_id=$1 AND title='隔离通知恢复验收'", [
    owner.id
  ]);
  const notification = await new SqlNotificationStore(postgresEngine(pool)).create({
    tenantId: owner.tenant_id,
    userId: owner.id,
    title: '隔离通知恢复验收',
    body: '需要查看的业务记录',
    level: 'info',
    actionLabel: '查看账号',
    actionRoute: '/profile/api-keys'
  });
  const kp = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  track(kp);
  await kp.goto(fixture.personal);
  const base = new URL(fixture.personal).origin;
  await kp.goto(base + '/notifications');
  await kp.getByText(notification.title, { exact: true }).waitFor();
  const skip = kp.getByRole('button', { name: '先看看工作台', exact: true });
  await skip.waitFor();
  if (await skip.isVisible()) {
    await skip.click();
    await skip.waitFor({ state: 'hidden' });
  }
  const readPattern = '**/api/self/v1/notifications/read/update?*';
  await kp.route(readPattern, (r) =>
    r.fulfill({ status: 503, json: { error: { message: '隔离通知故障' } } })
  );
  await kp.getByRole('button', { name: '查看账号', exact: true }).click();
  await kp.getByRole('alert').filter({ hasText: '操作失败' }).waitFor();
  assert.ok(kp.url().endsWith('/notifications'));
  await kp.locator('button.ant-btn-loading').waitFor({ state: 'hidden' });
  await kp.unroute(readPattern);
  let readWrites = 0;
  await kp.route(readPattern, async (r) => {
    readWrites++;
    await new Promise((done) => setTimeout(done, 250));
    await r.continue();
  });
  await kp.getByRole('button', { name: '查看账号', exact: true }).evaluate((button) => {
    button.click();
    button.click();
  });
  await kp.waitForURL('**/profile/api-keys');
  assert.equal(readWrites, 1);
  assert.ok(
    (await pool.query('SELECT read_at FROM app_notifications WHERE id=$1', [notification.id]))
      .rows[0].read_at
  );
  check('KeeCo 通知：失败留在原页并报错，重试只写一次，真实已读后进入目标');

  const keyPath = '**/api/self/v1/gateway/api-keys*';
  await kp.route(keyPath, (r) =>
    r.request().method() === 'GET'
      ? r.fulfill({ status: 503, json: { error: { message: '隔离读取故障' } } })
      : r.continue()
  );
  await kp.reload();
  await kp.getByText('API Key 加载失败', { exact: true }).waitFor({ timeout: 45000 });
  assert.equal(await kp.getByText('暂无 API Key', { exact: true }).count(), 0);
  await kp.unroute(keyPath);
  await kp.getByRole('button', { name: '重试', exact: true }).click();
  await kp.getByText('API Key 加载失败', { exact: true }).waitFor({ state: 'hidden' });
  await kp.getByRole('button', { name: '新建 API Key', exact: true }).click();
  const dialog = kp.getByRole('dialog', { name: '新建 API Key' });
  const keyName = '隔离恢复密钥' + Date.now();
  await dialog.getByRole('textbox', { name: /名称$/ }).fill(keyName);
  const grants = dialog.getByRole('checkbox');
  await grants.first().check();
  if ((await grants.count()) > 1) await grants.nth(1).check();
  await kp.route(keyPath, (r) =>
    r.request().method() === 'POST'
      ? r.fulfill({ status: 503, json: { error: { message: '隔离创建故障' } } })
      : r.continue()
  );
  await dialog.getByRole('button', { name: '创建密钥', exact: true }).click();
  await dialog.getByRole('alert').waitFor();
  assert.equal(await dialog.getByRole('textbox', { name: /名称$/ }).inputValue(), keyName);
  await dialog.locator('button.ant-btn-loading').waitFor({ state: 'hidden' });
  await kp.unroute(keyPath);
  let keyWrites = 0;
  await kp.route(keyPath, async (r) => {
    if (r.request().method() === 'POST') {
      keyWrites++;
      await new Promise((done) => setTimeout(done, 250));
    }
    await r.continue();
  });
  await dialog.getByRole('button', { name: '创建密钥' }).evaluate((button) => {
    button.click();
    button.click();
  });
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(keyWrites, 1);
  await kp.reload();
  await kp.getByText(keyName, { exact: true }).waitFor();
  for (const width of [320, 360, 390]) {
    await kp.setViewportSize({ width, height: 844 });
    await kp.evaluate(() => document.fonts.ready);
    const row = kp.getByRole('listitem').filter({ has: kp.getByText(keyName, { exact: true }) });
    assert.ok(await kp.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    assert.ok(
      await row.locator('.gateway-key-count,time,.gateway-key-status').evaluateAll(
        (nodes) =>
          nodes.length > 0 &&
          nodes.every((el) => {
            const range = document.createRange();
            range.selectNodeContents(el);
            return range.getClientRects().length === 1 && el.scrollWidth <= el.clientWidth + 1;
          })
      )
    );
  }
  await screenshot(kp, 'keeco-api-keys-mobile');
  check('KeeCo API Key：读取失败不伪装空列表，创建失败保留输入，防重、真实保存与刷新恢复');
  await kp.goto(base + '/notifications');
  await kp.getByText(notification.title, { exact: true }).waitFor();
  await kp.getByRole('button', { name: '查看账号', exact: true }).focus();
  await kp.keyboard.press('Tab');
  await screenshot(kp, 'keeco-notifications-mobile');
  check('KeeCo 通知与 API Key：390px 与键盘可用');

  const cp = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  track(cp);
  await login(cp, 'member');
  await cp.goto(info.adminOrigin + '/admin/publish/profile');
  const username = cp.locator('#profile-username');
  const renamed = 'review_member_' + Date.now();
  await username.fill(renamed);
  await cp.getByRole('link', { name: '我的内容', exact: true }).click();
  await cp.getByRole('button', { name: '继续编辑', exact: true }).click();
  assert.equal(await username.inputValue(), renamed);
  const usernamePattern = '**/api/auth/profile/username';
  await cp.route(usernamePattern, (r) =>
    r.fulfill({ status: 503, json: { error: '隔离账号保存故障' } })
  );
  await cp.getByRole('button', { name: '保存用户名', exact: true }).click();
  await cp.getByText('隔离账号保存故障', { exact: true }).waitFor();
  assert.equal(await username.inputValue(), renamed);
  await cp.unroute(usernamePattern);
  let profileWrites = 0;
  await cp.route(usernamePattern, async (r) => {
    profileWrites++;
    await new Promise((done) => setTimeout(done, 250));
    await r.continue();
  });
  await username.locator('xpath=ancestor::form').evaluate((form) => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await cp.getByText('用户名已更新。', { exact: true }).waitFor();
  assert.equal(profileWrites, 1);
  await cp.getByRole('link', { name: '我的内容', exact: true }).click();
  await cp.waitForURL('**/admin/publish/mine');
  await cp.goto(info.adminOrigin + '/admin/publish/profile');
  assert.equal(await username.inputValue(), renamed);
  check('community 账号：取消离开保留输入、失败重试、防重复、成功解除保护及重新打开恢复');
  await cp.locator('#profile-current-password').fill('wrong-isolated-password');
  const newPassword = 'Isolated-recovery-password-2026';
  await cp.locator('#profile-new-password').fill(newPassword);
  await cp.locator('#profile-confirm-password').fill(newPassword);
  await cp.getByRole('button', { name: '修改密码', exact: true }).click();
  await cp
    .locator('form')
    .filter({ has: cp.locator('#profile-new-password') })
    .getByRole('alert')
    .waitFor();
  assert.equal(await cp.locator('#profile-new-password').inputValue(), newPassword);
  await cp.locator('#profile-current-password').fill(info.password);
  await cp.getByRole('button', { name: '修改密码', exact: true }).click();
  await cp.getByText('密码已修改。', { exact: true }).waitFor();
  assert.equal(await cp.locator('#profile-new-password').inputValue(), '');
  await cp.setViewportSize({ width: 390, height: 844 });
  assert.ok(await cp.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await screenshot(cp, 'community-profile-mobile');
  const fresh = await browser.newPage();
  track(fresh);
  await login(fresh, renamed, newPassword);
  check('community 密码：真实校验失败保留输入，成功清空，新凭据独立登录通过；390px 可用');

  const publicPage = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  track(publicPage);
  await publicPage.goto(
    info.communityOrigin + '/tools?q=推理&category=' + encodeURIComponent('模型推理')
  );
  await publicPage.locator('.project-card-link').first().waitFor();
  await publicPage.locator('.project-card-link').first().click();
  await publicPage.locator('.project-related-grid a').first().click();
  await publicPage.reload();
  await publicPage.locator('.project-breadcrumb a').nth(1).click();
  assert.equal(new URL(publicPage.url()).searchParams.get('q'), '推理');
  assert.equal(new URL(publicPage.url()).searchParams.get('category'), '模型推理');
  assert.equal(await publicPage.getByRole('searchbox', { name: '搜索项目' }).inputValue(), '推理');
  const contentPattern = '**/api/content?collection=projects*';
  await publicPage.route(contentPattern, (r) =>
    r.fulfill({ status: 503, json: { error: '隔离项目读取故障' } })
  );
  await publicPage.reload();
  await publicPage.getByRole('alert').waitFor();
  await publicPage.unroute(contentPattern);
  await publicPage.getByRole('button', { name: '重新加载', exact: true }).click();
  await publicPage.locator('.project-card-link').first().waitFor();
  assert.equal(await publicPage.getByRole('searchbox', { name: '搜索项目' }).inputValue(), '推理');
  await publicPage.setViewportSize({ width: 390, height: 844 });
  assert.ok(
    await publicPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)
  );
  await publicPage.getByRole('searchbox', { name: '搜索项目' }).focus();
  await publicPage.keyboard.press('Tab');
  await screenshot(publicPage, 'community-tools-mobile');
  check('community 技术生态：关联详情、刷新与返回保留筛选；读取失败重试后恢复；窄屏与键盘');
  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.error = String(error.stack || error);
  if (latest) {
    await screenshot(latest, 'failure').catch(() => {});
    report.lastPage = await latest
      .locator('body')
      .innerText()
      .catch(() => '');
  }
  throw error;
} finally {
  await browser.close();
  await pool.end();
  report.browserClosed = true;
  await writeFile(resolve(evidence, 'report.json'), JSON.stringify(report, null, 2));
}
