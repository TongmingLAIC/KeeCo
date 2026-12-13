/* global document */
// Real local-owner host and shared UI; isolated SQLite, attachments, cookie and key.
// No model calls or substitutes. Native installation is a separate acceptance boundary.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';

const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-settings-owner-')));
const evidence = resolve(process.argv[2] || '.local/mobile-settings-owner');
const report = {
  passed: false,
  cleaned: false,
  isolated: true,
  modelCalls: 0,
  checks: [],
  pageErrors: []
};
let host, browser;
try {
  await mkdir(evidence, { recursive: true });
  const socket = createServer();
  await new Promise((done) => socket.listen(0, '127.0.0.1', done));
  const port = socket.address().port;
  await new Promise((done) => socket.close(done));
  const origin = `http://127.0.0.1:${port}`;
  const key = randomBytes(32);
  host = await startPersonalLocal(
    configSchema.parse({
      server: { host: '127.0.0.1', port },
      identity: {
        mode: 'local-default',
        localOrigin: origin,
        cookieName: `settings_owner_${process.pid}`
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' },
      dev: { ui: { upstream: 'http://127.0.0.1:5173' } }
    }),
    {
      admissionRuns: true,
      hostKey: {
        id: 'settings-owner-acceptance',
        state: async () => 'available',
        current: async () => ({ keyId: 'settings-owner-acceptance', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const bootstrap = await context.request.post(`${origin}/api/v1/auth/local-host`, {
    headers: {
      origin,
      'x-keeco-local-bootstrap': '1',
      'x-keeco-local-proof': host.issueLocalBootstrapProof()
    },
    data: {}
  });
  assert.equal(bootstrap.status(), 200);
  const me = await (await context.request.get(`${origin}/api/v1/me`)).json();
  assert.equal(me.kind, 'local-owner');
  for (const field of ['accountId', 'email', 'displayName']) assert.equal(field in me, false);
  const connection = await (
    await context.request.get(`${origin}/api/v1/account/connection`)
  ).json();
  assert.equal(connection.mode, 'local');
  assert.deepEqual(connection.connections, []);
  report.checks.push('real local owner has no account fields or remote connections');
  const page = await context.newPage();
  page.on('pageerror', (error) => report.pageErrors.push(String(error)));
  const assertNoAccount = async () => {
    for (const name of ['我的账号', '账号', '账号与设备'])
      assert.equal(await page.getByText(name, { exact: true }).count(), 0, name);
    assert.equal(await page.getByRole('button', { name: '登录 KeeCo', exact: true }).count(), 0);
    assert.equal(await page.locator('.settings-identity').count(), 0);
  };
  for (const width of [390, 320, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${origin}/settings`, { waitUntil: 'networkidle' });
    await page.getByRole('link', { name: '我的设备', exact: true }).waitFor();
    await assertNoAccount();
    const dimensions = await page.evaluate(() => ({
      client: document.documentElement.clientWidth,
      scroll: document.documentElement.scrollWidth
    }));
    assert.ok(dimensions.scroll <= dimensions.client + 1);
    await page.screenshot({
      path: join(evidence, `settings-${width}.png`),
      fullPage: true,
      animations: 'disabled'
    });
    const devices = page.getByRole('link', { name: '我的设备', exact: true });
    await devices.focus();
    await page.keyboard.press('Enter');
    await page.waitForURL('**/profile/devices');
    await page.goBack({ waitUntil: 'networkidle' });
    await assertNoAccount();
    report.checks.push({ width, dimensions, keyboardDeviceEntryAndReturn: true });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/api/v1/account/connection', (route) => route.abort());
  await page.goto(`${origin}/settings`, { waitUntil: 'networkidle' });
  await page.getByRole('link', { name: '服务连接', exact: true }).waitFor();
  await assertNoAccount();
  await page.screenshot({
    path: join(evidence, 'settings-connection-failure.png'),
    fullPage: true,
    animations: 'disabled'
  });
  await page.unroute('**/api/v1/account/connection');
  report.checks.push('connection read failure does not reveal account UI');
  for (const [path, destination] of [
    ['/profile', '/profile/devices'],
    ['/profile/card', '/profile/devices'],
    ['/profile/token', '/profile/connections'],
    ['/profile/billing', '/profile/connections'],
    ['/profile/insights', '/profile/connections'],
    ['/profile/api-keys', '/profile/connections']
  ]) {
    await page.goto(`${origin}${path}`, { waitUntil: 'networkidle' });
    await page.waitForURL(`**${destination}`);
    await assertNoAccount();
    report.checks.push({ path, destination });
  }
  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.error = String(error?.stack || error);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await host?.close();
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}
