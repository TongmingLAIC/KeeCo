/* global document, getComputedStyle */
// Reuses only this task's explicitly authorized CLI profile. No daily KeeCo database access.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, cp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, isAbsolute } from 'node:path';
import { parseArgs } from 'node:util';
import { createServer } from 'node:net';
import { chromium } from 'playwright';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
import { pluginTool } from '../lib/plugin-tools.mjs';
const { createTencentCliDriver } = await pluginTool('meeting.tencent-cli');

const { values } = parseArgs({ options: { profile: { type: 'string' } } });
if (!values.profile || !isAbsolute(values.profile))
  throw new Error('Explicit absolute --profile required.');
const root = await mkdtemp(join(tmpdir(), 'keeco-tencent-cards-'));
const evidence = resolve('.local/tencent-meeting-cards-real');
const cliRoot = join(root, 'cli');
const driver = createTencentCliDriver(cliRoot);
const report = {
  passed: false,
  cleaned: false,
  limits: [
    'Device-code grant was completed by the user separately. This isolated UI run reuses that encrypted profile at the trusted login port.',
    'Identity, official CLI download/verification, provider queries, recurring conversion, HTTP, SQLite and UI are real.',
    'No business database writes, meeting changes or recording/minute persistence. macOS arm64 only.'
  ]
};
let host, browser, page;
try {
  await mkdir(evidence, { recursive: true, mode: 0o700 });
  const socket = createServer();
  await new Promise((done) => socket.listen(0, '127.0.0.1', done));
  const port = socket.address().port;
  await new Promise((done) => socket.close(done));
  const origin = `http://127.0.0.1:${port}`,
    key = randomBytes(32);
  host = await startPersonalLocal(
    configSchema.parse({
      server: { port },
      identity: {
        mode: 'local-default',
        localOrigin: origin,
        cookieName: 'isolated_tencent_cards'
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' },
      dev: { ui: { upstream: 'http://127.0.0.1:5173' } }
    }),
    {
      hostKey: {
        id: 'isolated-tencent-cards',
        state: async () => 'available',
        current: async () => ({ keyId: 'isolated-tencent-cards', key }),
        historical: async () => null,
        close: async () => {}
      },
      agendaTencentCliDriver: {
        ...driver,
        async login(accountId, profileId, signal, onUrl) {
          // Only task-owned, already-authorized encrypted CLI files; never discover client caches.
          const target = join(cliRoot, 'owners', accountId, profileId);
          await mkdir(target, { recursive: true, mode: 0o700 });
          await cp(join(values.profile, 'auth'), join(target, 'auth'), { recursive: true });
          await cp(join(values.profile, 'data'), join(target, 'data'), { recursive: true });
          signal.throwIfAborted();
          await driver.identity(accountId, profileId, signal);
          onUrl(
            'https://meeting.tencent.com/marketplace/tencentmeeting-cli-auth.html?code=isolated_grant_reuse'
          );
        }
      }
    }
  );
  const bootstrap = await host.owners.bootstrap({
    ip: '127.0.0.1',
    userAgent: 'isolated-tencent-cards'
  });
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    timezoneId: 'Asia/Shanghai'
  });
  await context.addCookies([
    { name: 'isolated_tencent_cards', value: bootstrap.token, url: origin }
  ]);
  page = await context.newPage();
  page.setDefaultTimeout(60000);
  await page.goto(origin + '/session/agenda');
  const welcome = page.getByRole('dialog', { name: '开始使用 KeeCo' });
  await welcome.waitFor({ state: 'visible', timeout: 4000 }).catch(() => {});
  if (await welcome.isVisible())
    await welcome.getByRole('button', { name: '先看看工作台' }).click();
  await page.getByRole('tab', { name: '日程来源' }).click();
  await page.getByRole('button', { name: '连接腾讯会议' }).click();
  await page.getByRole('button', { name: '授权腾讯会议', exact: true }).waitFor();
  await page.getByRole('button', { name: '授权腾讯会议', exact: true }).click({ trial: true });
  assert.equal(await page.getByLabel('日历同步密码', { exact: true }).count(), 0);
  await page.waitForFunction(() => {
    const dialog = document.querySelector('[role="dialog"]');
    if (!dialog) return false;
    for (let node = dialog; node; node = node.parentElement) {
      if (Number(getComputedStyle(node).opacity) < 0.99) return false;
    }
    return dialog.getBoundingClientRect().width > 100;
  });
  await page.screenshot({ path: join(evidence, 'authorize-desktop.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '授权腾讯会议', exact: true }).click({ trial: true });
  assert.ok(
    await page
      .getByRole('dialog', { name: '腾讯会议', exact: true })
      .evaluate((element) => element.getBoundingClientRect().width <= 390)
  );
  await page.screenshot({ path: join(evidence, 'authorize-narrow.png') });
  await page.getByRole('button', { name: '授权腾讯会议', exact: true }).focus();
  await page.keyboard.press('Enter');
  await page
    .getByRole('dialog', { name: '腾讯会议', exact: true })
    .waitFor({ state: 'hidden', timeout: 120000 });
  await page.getByRole('tab', { name: '日程列表' }).click();
  const snapshot = await page.evaluate(async () => (await fetch('/api/v1/meeting-agenda')).json());
  assert.ok(
    snapshot.events.length >= 2,
    'Expected existing meetings, not an empty successful response.'
  );
  assert.equal(snapshot.sources[0].connection, 'connected');
  assert.ok(
    snapshot.events.every((event) => event.joinUrl?.startsWith('https://meeting.tencent.com/')),
    'Every real CLI meeting must retain its validated join link.'
  );
  assert.ok(snapshot.events.every((event) => /^[a-f0-9-]{14}7/.test(event.id)));
  report.meetings = snapshot.events.map((event) => ({
    title: event.title,
    startsAt: event.startsAt,
    endsAt: event.endsAt
  }));
  await page
    .getByRole('heading', { name: snapshot.events[0].title, exact: true })
    .first()
    .waitFor();
  await page.screenshot({ path: join(evidence, 'cards-narrow.png') });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.screenshot({ path: join(evidence, 'cards-desktop.png') });
  await page.reload();
  await page
    .getByRole('heading', { name: snapshot.events[0].title, exact: true })
    .first()
    .waitFor();
  const restored = await page.evaluate(async () => (await fetch('/api/v1/meeting-agenda')).json());
  assert.deepEqual(
    restored.events.map((event) => event.id),
    snapshot.events.map((event) => event.id)
  );
  await page.getByRole('tab', { name: '日程来源' }).click();
  await page.getByRole('button', { name: '连接腾讯会议' }).click();
  await page.getByRole('button', { name: '断开连接', exact: true }).click();
  await page.getByRole('button', { name: '授权腾讯会议', exact: true }).waitFor();
  const disconnected = await page.evaluate(async () =>
    (await fetch('/api/v1/meeting-agenda')).json()
  );
  assert.equal(disconnected.sources[0].connection, 'disconnected');
  assert.equal(disconnected.events.length, snapshot.events.length);
  report.passed = true;
} catch (error) {
  report.error = error instanceof Error ? error.message : 'Acceptance failed.';
  if (page) await page.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {});
  process.exitCode = 1;
} finally {
  await browser?.close();
  await host?.close();
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log(JSON.stringify(report));
}
