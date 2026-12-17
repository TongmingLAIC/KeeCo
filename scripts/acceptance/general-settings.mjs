// Current-workspace desktop UI with disposable SQLite, attachments, cookie and keychain.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { electronBinary } from '../lib/electron-binary.mjs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron } from 'playwright';
import { allocateLoopbackPort } from '../../apps/desktop/dist/config-bootstrap.js';
const root = await mkdtemp(join(tmpdir(), 'keeco-general-settings-'));
const data = join(root, 'data');
const evidence = resolve('.local/general-settings-acceptance');
const report = {
  isolated: true,
  installedPackage: false,
  checks: [],
  pageErrors: [],
  passed: false,
  cleaned: false
};
let host, page;
try {
  await mkdir(data, { recursive: true });
  await mkdir(evidence, { recursive: true });
  const port = await allocateLoopbackPort();
  const origin = `http://127.0.0.1:${port}`;
  const config = (await readFile('apps/desktop/resources/config.desktop.yaml', 'utf8'))
    .replaceAll('{{port}}', String(port))
    .replaceAll('{{dataRoot}}', data)
    .replace('cookieName: keeco_desktop', 'cookieName: keeco_general_acceptance');
  await writeFile(
    join(data, 'config.yaml'),
    config + '\ndev:\n  ui:\n    upstream: http://127.0.0.1:5173\n',
    { mode: 0o600 }
  );
  const launch = () =>
    _electron.launch({
      executablePath: electronBinary(),
      args: [
        resolve('apps/desktop'),
        `--user-data-dir=${join(root, 'browser')}`,
        '--data-root',
        data,
        '--node-binary',
        process.execPath,
        '--no-tray',
        '--acceptance',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding'
      ],
      env: { ...process.env, NODE_OPTIONS: '', ELECTRON_RUN_AS_NODE: '' },
      timeout: 60000
    });
  host = await launch();
  page = await host.firstWindow();
  await host.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().forEach((window) => window.hide())
  );
  page.setDefaultTimeout(20000);
  page.on('pageerror', (error) => report.pageErrors.push(String(error)));
  await page.waitForURL((url) => url.origin === origin, { timeout: 60000 });
  await page.goto(origin + '/settings?section=appearance');
  await page.getByRole('heading', { name: '设置', exact: true }).waitFor();
  await host.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 940));
  const choose = async (name, option) => {
    const control = page.getByRole('combobox', { name, exact: true });
    await control.scrollIntoViewIfNeeded();
    await control.click();
    const listId = await control.getAttribute('aria-controls');
    const dropdown = page
      .locator(`[id="${listId}"]`)
      .locator('xpath=ancestor::div[contains(@class, "ant-select-dropdown")][1]');
    await dropdown
      .locator('.ant-select-item-option-content')
      .filter({ hasText: new RegExp(`^${option}$`) })
      .click();
  };
  await page.getByRole('button', { name: '明亮', exact: true }).click();
  const typographyMetrics = () =>
    page.evaluate(() => {
      const measure = (selector) => {
        const element = globalThis.document.querySelector(selector);
        const style = globalThis.getComputedStyle(element);
        return { size: parseFloat(style.fontSize), family: style.fontFamily };
      };
      return {
        row: measure('.keeco-appearance-row-heading strong'),
        navigation: measure('nav[aria-label="主导航"] a'),
        document: measure('html')
      };
    });
  await choose('字体大小', '标准 · 14 px');
  const normalType = await typographyMetrics();
  await choose('字体', '宋体');
  await choose('字体大小', '超大 · 18 px');
  const largeType = await typographyMetrics();
  for (const key of Object.keys(normalType)) {
    assert.ok(
      largeType[key].size > normalType[key].size,
      JSON.stringify({ key, normalType, largeType })
    );
    assert.ok(largeType[key].family.includes('Songti'), JSON.stringify(largeType[key]));
  }
  const fontControl = page.getByRole('combobox', { name: '字体大小', exact: true });
  await fontControl.click();
  const portalType = await page
    .locator('.ant-select-dropdown:visible .ant-select-item-option-content')
    .first()
    .evaluate((element) => ({
      size: parseFloat(globalThis.getComputedStyle(element).fontSize),
      family: globalThis.getComputedStyle(element).fontFamily
    }));
  assert.equal(portalType.size, 18);
  assert.ok(portalType.family.includes('Songti'));
  await page.keyboard.press('Escape');
  await choose('执行权限', '完全访问');
  const typographyDialog = page.getByRole('dialog', { name: '启用完全访问权限' });
  const modalType = await typographyDialog.evaluate((element) => ({
    size: parseFloat(
      globalThis.getComputedStyle(element.querySelector('.ant-modal-body')).fontSize
    ),
    family: globalThis.getComputedStyle(element).fontFamily
  }));
  assert.equal(modalType.size, 18);
  assert.ok(modalType.family.includes('Songti'));
  await typographyDialog.getByRole('button', { name: '取消', exact: true }).click();
  await page.reload();
  await page.getByRole('heading', { name: '设置', exact: true }).waitFor();
  assert.deepEqual(await typographyMetrics(), largeType);
  await page.bringToFront();
  await page.screenshot({ path: join(evidence, 'typography-large.png') });
  await page.goto(origin + '/');
  await page.locator('.agent-home-send').first().waitFor();
  const composerType = await page
    .locator('.agent-home-composer [contenteditable="true"], .agent-home-composer textarea')
    .first()
    .evaluate((element) => ({
      size: parseFloat(globalThis.getComputedStyle(element).fontSize),
      family: globalThis.getComputedStyle(element).fontFamily
    }));
  assert.ok(composerType.size >= 18, JSON.stringify(composerType));
  assert.ok(composerType.family.includes('Songti'));
  report.typography = { normalType, largeType, portalType, modalType, composerType };
  report.checks.push(
    'global font and size update navigation, settings, body portals, dialog and composer; reload retains computed typography'
  );
  await page.goto(origin + '/settings');
  for (const [label, light, dark] of [
    ['琥珀色', '#b45309', '#fbbf24'],
    ['青色', '#0e7490', '#22d3ee'],
    ['粉色', '#be185d', '#f472b6'],
    ['灰蓝色', '#475569', '#94a3b8']
  ]) {
    await choose('色彩主题', label);
    assert.equal(
      await page
        .locator('.self-theme')
        .evaluate((el) => globalThis.getComputedStyle(el).getPropertyValue('--app-primary').trim()),
      light
    );
    await page.getByRole('button', { name: '暗色', exact: true }).click();
    assert.equal(
      await page
        .locator('.self-theme')
        .evaluate((el) => globalThis.getComputedStyle(el).getPropertyValue('--app-primary').trim()),
      dark
    );
    await page.reload();
    await page.getByRole('combobox', { name: '色彩主题', exact: true }).waitFor();
    assert.equal(
      await page
        .locator('.self-theme')
        .evaluate((el) => globalThis.getComputedStyle(el).getPropertyValue('--app-primary').trim()),
      dark
    );
    await page.getByRole('button', { name: '明亮', exact: true }).click();
  }
  report.checks.push('four additional accents work in both modes and persist after reload');
  await choose('字体', '微软雅黑');
  await choose('字体大小', '标准 · 14 px');
  await page.screenshot({ path: join(evidence, 'general-light.png') });
  report.checks.push('legacy appearance URL opens general settings in the native desktop');
  assert.equal(await page.getByRole('navigation', { name: '设置分类' }).count(), 0);
  for (const name of ['语音输入', '性能与存储']) {
    assert.equal((await page.getByRole('region', { name, exact: true }).count()) > 0, true);
  }
  const alignment = await page.locator('.app-settings-page-body').evaluate((el) => {
    const outer = el.parentElement.getBoundingClientRect();
    const inner = el.getBoundingClientRect();
    return Math.abs(inner.left - outer.left - (outer.right - inner.right));
  });
  assert.equal(alignment < 20, true);
  report.checks.push(
    'single centered page has no settings sidebar; authorization is in the main navigation'
  );
  await choose('执行权限', '完全访问');
  const permissionDialog = page.getByRole('dialog', { name: '启用完全访问权限' });
  await permissionDialog.waitFor();
  assert.equal(
    await permissionDialog.getByRole('button', { name: '启用完全访问', exact: true }).isEnabled(),
    false
  );
  await permissionDialog.getByRole('button', { name: '取消', exact: true }).click();
  await choose('执行权限', '请求批准');
  await choose('推理强度', '高');
  await choose('速度', '稳定');
  await page.reload();
  for (const [name, label] of [
    ['执行权限', '请求批准'],
    ['推理强度', '高'],
    ['速度', '稳定']
  ]) {
    assert.equal(
      await page.getByRole('combobox', { name, exact: true }).locator('..').getAttribute('title'),
      label
    );
  }
  assert.equal(await page.getByRole('region', { name: '账号与安全' }).count(), 0);
  assert.equal(
    await page.getByText('开发环境使用工作区代码，不安装发布更新。', { exact: true }).count(),
    0
  );
  await page.locator('#settings-about').scrollIntoViewIfNeeded();
  assert.equal(
    await page.getByRole('link', { name: '产品文档', exact: true }).getAttribute('href'),
    '/docs/app/'
  );
  assert.equal(
    await page.getByRole('link', { name: '更新记录', exact: true }).getAttribute('href'),
    '/docs/app/changelog'
  );
  await page.screenshot({ path: join(evidence, 'general-tasks-about.png') });
  report.checks.push(
    'task preferences persist in general settings with full-access confirmation and about links'
  );
  for (const section of ['preferences', 'about']) {
    await page.goto(origin + '/settings?section=' + section);
    await page.getByRole('heading', { name: '设置', exact: true }).waitFor();
    assert.equal(await page.getByRole('navigation', { name: '设置分类' }).count(), 0);
  }
  await page.goto(origin + '/permission-control');
  await page.getByRole('heading', { name: '权限许可', exact: true }).waitFor();
  await page.screenshot({ path: join(evidence, 'permission-activity.png') });
  report.checks.push('permission activity opens from its own route');
  await page.goto(origin + '/settings?section=general');
  await choose('字体大小', '大 · 16 px');
  await choose('字体', '宋体');
  await choose('消息追加方式', '立即追加');
  await choose('色彩主题', '绿色');
  await page.reload();
  await page.getByRole('heading', { name: '设置', exact: true }).waitFor();
  for (const text of ['大 · 16 px', '宋体', '立即追加', '绿色']) {
    await page.locator('.ant-select-content').filter({ hasText: text }).waitFor();
  }
  assert.equal(
    await page
      .locator('.self-theme')
      .first()
      .evaluate((el) => globalThis.getComputedStyle(el).getPropertyValue('--app-primary').trim()),
    '#15803d'
  );
  report.checks.push('font, size, accent and message preference survive a full reload');
  await choose('色彩主题', '自定义颜色');
  await page.getByRole('textbox', { name: '主题颜色 HEX 值' }).fill('#12A4EF');
  await page.getByRole('textbox', { name: '主题颜色 HEX 值' }).blur();
  await page.reload();
  await page.getByRole('textbox', { name: '主题颜色 HEX 值' }).waitFor();
  assert.equal(
    await page.getByRole('textbox', { name: '主题颜色 HEX 值' }).inputValue(),
    '#12a4ef'
  );
  report.checks.push('custom theme color normalizes and persists');
  await choose('界面语言', 'English');
  await page.getByRole('combobox', { name: 'Interface language', exact: true }).waitFor();
  await host.close();
  host = await launch();
  page = await host.firstWindow();
  await host.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().forEach((window) => window.hide())
  );
  page.setDefaultTimeout(20000);
  page.on('pageerror', (error) => report.pageErrors.push(String(error)));
  await page.waitForURL((url) => url.origin === origin, { timeout: 60000 });
  await page.goto(origin + '/settings');
  await page.getByRole('combobox', { name: 'Interface language', exact: true }).waitFor();
  assert.equal(await page.locator('html').getAttribute('lang'), 'en-US');
  await choose('Interface language', '简体中文');
  assert.equal(
    await page.getByRole('textbox', { name: '主题颜色 HEX 值' }).inputValue(),
    '#12a4ef'
  );
  await page.locator('.ant-select-content').filter({ hasText: '宋体' }).waitFor();
  await page.locator('.ant-select-content').filter({ hasText: '大 · 16 px' }).waitFor();
  for (const [name, label] of [
    ['执行权限', '请求批准'],
    ['推理强度', '高'],
    ['速度', '稳定']
  ]) {
    assert.equal(
      await page.getByRole('combobox', { name, exact: true }).locator('..').getAttribute('title'),
      label
    );
  }
  await page.goto(origin + '/');
  await page.locator('.agent-home-send').first().waitFor();
  const permission = page.getByRole('button', { name: '选择执行权限', exact: true });
  await permission.waitFor();
  assert.equal(await permission.getAttribute('title'), '请求批准');
  report.checks.push(
    'desktop and backend restart restore language, custom color, typography and task settings. The composer uses the saved permission'
  );
  await page.goto(origin + '/settings');

  await choose('色彩主题', '紫色');
  await choose('字体', '微软雅黑');
  await choose('字体大小', '标准 · 14 px');
  await page.getByRole('button', { name: '暗色', exact: true }).click();
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(evidence, 'general-dark.png') });
  await choose('界面语言', 'English');
  await page.getByRole('combobox', { name: 'Interface language', exact: true }).waitFor();
  await choose('Interface language', '简体中文');
  report.checks.push('dark mode and language switching use shared controls');
  await page.getByRole('button', { name: '明亮', exact: true }).click();
  await host.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setMinimumSize(360, 600)
  );
  await host.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(390, 844));
  // Theme and dropdown exit transitions must settle before measuring resized layout.
  await page.waitForTimeout(500);
  await choose('字体大小', '超大 · 18 px');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(evidence, 'general-narrow.png') });
  report.narrowLayout = await page.evaluate(() => ({
    width: globalThis.innerWidth,
    scroll: globalThis.document.documentElement.scrollWidth
  }));
  assert.equal(report.narrowLayout.scroll <= report.narrowLayout.width, true);
  await choose('色彩主题', '深蓝色');
  report.checks.push('390px layout and dropdown remain usable without horizontal overflow');
  await host.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 940));
  await page.goto(origin + '/');
  await page.locator('.agent-home-send').first().waitFor();
  const sendColor = await page
    .locator('.agent-home-send')
    .first()
    .evaluate((el) => globalThis.getComputedStyle(el).backgroundColor);
  report.sendColor = sendColor;
  assert.ok(
    sendColor.includes('3, 105, 161') || sendColor.includes('0.0117647 0.411765 0.631373'),
    sendColor
  );
  await page.screenshot({ path: join(evidence, 'composer-accent.png') });
  report.checks.push('shared composer send button follows the selected accent');
  await page.goto(origin + '/market/skills');
  await page.locator('.catalog-item__icon').first().waitFor();
  report.avatarColor = await page
    .locator('.catalog-item__icon')
    .first()
    .evaluate((el) => globalThis.getComputedStyle(el).backgroundColor);
  await page.screenshot({ path: join(evidence, 'catalog-accent.png') });
  assert.equal(report.avatarColor, sendColor);
  report.checks.push('catalog resource avatar shares the composer theme accent');
  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.error = error.stack;
  await page?.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {});
  process.exitCode = 1;
} finally {
  await host?.close();
  await rm(root, { recursive: true, force: true });
  const name = `KeeCo Acceptance ${createHash('sha256').update(data).digest('hex').slice(0, 16)}`;
  const removed = spawnSync('security', ['delete-generic-password', '-s', `${name} Safe Storage`]);
  report.cleaned = removed.status === 0 || removed.status === 44;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
}
