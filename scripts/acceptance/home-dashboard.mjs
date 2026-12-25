/* global document, innerWidth -- Evaluated only inside Playwright browser callbacks. */
// Temporary personal-local SQLite, attachments, cookie and browser; never daily user data.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { access, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
const root = await mkdtemp(join(tmpdir(), 'keeco-home-dashboard-'));
const evidence = resolve('.local/home-dashboard');
await mkdir(evidence, { recursive: true });
const socket = createServer();
await new Promise((done) => socket.listen(0, '127.0.0.1', done));
const port = socket.address().port;
await new Promise((done) => socket.close(done));
const origin = `http://127.0.0.1:${port}`,
  key = randomBytes(32);
const config = configSchema.parse({
  server: { port },
  identity: {
    mode: 'local-default',
    localOrigin: origin,
    cookieName: `home_review_${randomBytes(6).toString('hex')}`
  },
  personal: { dataRoot: join(root, 'owner') },
  artifacts: { directory: join(root, 'attachments') },
  logging: { level: 'error' }
});
const options = {
  staticRoot: resolve('dist/client'),
  admissionRuns: true,
  hostKey: {
    id: 'home-review',
    state: async () => 'available',
    current: async () => ({ keyId: 'home-review', key }),
    historical: async () => null,
    close: async () => {}
  }
};
let host, browser, page;
const report = {
  isolated: true,
  realModel: false,
  passed: false,
  cleaned: false,
  checks: [],
  errors: []
};
try {
  await access(join(options.staticRoot, 'index.html'));
  host = await startPersonalLocal(config, options);
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    hasTouch: true
  });
  await context.route(/^https?:/, (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
  );
  const boot = await context.request.post(origin + '/api/v1/auth/local-default', {
    headers: {
      origin,
      'x-keeco-local-bootstrap': '1',
      'x-keeco-local-proof': host.issueLocalBootstrapProof()
    },
    data: {}
  });
  assert.equal(boot.status(), 200);
  const api = async (path, data) => {
    const response =
      data === undefined
        ? await context.request.get(origin + path)
        : await context.request.post(origin + path, { headers: { origin }, data });
    assert.equal(response.status(), 200, `${path}: ${await response.text()}`);
    return response.json();
  };
  page = await context.newPage();
  page.setDefaultTimeout(20000);
  page.on('pageerror', (error) => report.errors.push(String(error)));
  const openHome = async () => {
    await page.goto(origin);
    await page.getByRole('heading', { name: '一念起尘埃，众念筑经纬' }).waitFor();
    const dialog = page.getByRole('dialog');
    if (await dialog.isVisible()) {
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
    }
  };
  const settings = () => page.goto(origin + '/settings?section=appearance');

  await openHome();
  assert.equal(await page.locator('.home-welcome nav, .home-welcome [role="status"]').count(), 0);
  assert.equal(await page.locator('[data-home-panel]').count(), 0);
  await page.screenshot({ path: join(evidence, 'empty.png') });
  await page.goto(origin + '/market/plugins');
  const favorite = page.getByRole('button', { name: '收藏自动化任务', exact: true });
  await favorite.focus();
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: '取消收藏自动化任务', exact: true }).waitFor();
  await openHome();
  const panel = page.getByRole('region', { name: '自动化任务概览', exact: true });
  await panel.getByRole('link', { name: '新建任务' }).waitFor();
  await page.screenshot({ path: join(evidence, 'cards-desktop.png') });
  report.checks.push('favoriting a panel by keyboard');
  await settings();
  await page.locator('.keeco-appearance-theme-card.is-dark').click();
  await openHome();
  await page.locator('.theme-dark [data-home-panel]').waitFor();
  await page.screenshot({ path: join(evidence, 'dark-desktop.png') });
  await settings();
  await page.locator('.keeco-appearance-theme-card.is-light').click();
  await openHome();
  await page.locator('.theme-light [data-home-panel]').waitFor();
  await page.reload();
  await panel.getByRole('link', { name: '新建任务' }).waitFor();
  report.checks.push('the favorited panel and light/dark appearances persist across visits');
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await page.locator('.mobile-home-shortcuts').waitFor();
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true
    );
    await page.screenshot({ path: join(evidence, `mobile-${width}.png`), animations: 'disabled' });
  }
  report.checks.push('mobile navigation fits at 390px and 320px without horizontal overflow');

  // Unsupported native history is still shown on the session page itself.
  const me = await api('/api/center/v1/me');
  const id = newEntityId();
  await host.runtime.context.personalLocalSessions.store.createSession({
    tenantId: me.tenantId,
    sessionId: id,
    workspaceId: config.runtime.workspaceId,
    ownerType: 'human',
    ownerId: me.id,
    title: '确认本周安排',
    now: new Date()
  });
  await context.route(`**/api/v1/sessions/${id}*`, async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    if (data.session)
      data.session.nativeHistory = { state: 'unsupported', messages: [], truncated: false };
    return route.fulfill({ response, json: data });
  });
  await page.goto(origin + '/session/' + id);
  const notice = page.getByText('暂不支持读取原应用会话记录', { exact: true });
  await notice.waitFor();
  const noticeBox = await notice.boundingBox();
  assert.ok(
    noticeBox && noticeBox.width > 200 && noticeBox.height < 90,
    'native history notice stays readable at 320px'
  );
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  report.checks.push('session view reports unsupported native history on a narrow display');
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.failure = String(error.stack ?? error);
  process.exitCode = 1;
  if (page) await page.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {});
} finally {
  await browser?.close();
  await host?.close();
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}
