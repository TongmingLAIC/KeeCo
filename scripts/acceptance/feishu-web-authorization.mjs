/* global document, getComputedStyle */
import { URLSearchParams } from 'node:url';
// Isolated API preview for browser acceptance. Feishu HTTP is a protocol fixture;
// credentials, connector lifecycle, agenda persistence and UI are the real implementation.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
import { pluginTool } from '../lib/plugin-tools.mjs';
const { createFeishuApi } = await pluginTool('feishu.api');
const root = await mkdtemp(join(tmpdir(), 'keeco-feishu-web-'));
const evidence = resolve('.local/feishu-web-acceptance');
let runtime, browser;
let approveApplication = false,
  approveConsent = false,
  denyConsent = false;
let stopping = false;
const report = {
  passed: false,
  cleaned: false,
  protocolFixture: true,
  realProvider: false,
  pageErrors: [],
  checks: []
};
async function close() {
  if (stopping) return;
  stopping = true;
  await browser?.close();
  await runtime?.close();
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(evidence, 'cleanup.json'), JSON.stringify(report, null, 2));
  process.exit(report.error ? 1 : 0);
}
process.on('SIGINT', () => void close());
process.on('SIGTERM', () => void close());
try {
  await mkdir(evidence, { recursive: true });
  const key = randomBytes(32);
  const start = Math.floor(Date.now() / 1000) + 7200;
  const api = createFeishuApi(async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === '/oauth/v1/app/registration') {
      if (new URLSearchParams(String(init?.body)).get('action') === 'begin')
        return Response.json({
          device_code: 'isolated-application-device',
          user_code: 'isolated-application',
          expires_in: 600,
          interval: 1
        });
      return Response.json(
        approveApplication
          ? { client_id: 'cli_isolatedweb', client_secret: 'isolated-secret' }
          : { error: 'authorization_pending' }
      );
    }
    if (path === '/oauth/v1/device_authorization')
      return Response.json({
        device_code: 'isolated-consent-device',
        user_code: 'isolated-consent',
        expires_in: 600,
        interval: 1,
        verification_uri_complete:
          'https://accounts.feishu.cn/oauth/v1/device/verify?user_code=isolated-consent'
      });
    if (path === '/oauth/v3/token' && (denyConsent || !approveConsent))
      return Response.json({ error: denyConsent ? 'access_denied' : 'authorization_pending' });
    if (path.endsWith('/oauth/token') || path === '/oauth/v3/token')
      return Response.json({
        code: 0,
        access_token: 'isolated-access',
        refresh_token: 'isolated-refresh',
        expires_in: 3600,
        refresh_token_expires_in: 86400,
        scope: 'calendar:calendar:read calendar:calendar.event:read offline_access'
      });
    if (path.endsWith('/user_info'))
      return Response.json({
        code: 0,
        data: { open_id: 'isolated-person', tenant_key: 'isolated-tenant', name: '隔离验收账号' }
      });
    if (path.endsWith('/instance_view'))
      return Response.json({
        code: 0,
        data: {
          items: [
            {
              event_id: 'isolated-instance',
              summary: '连接器验收会议',
              status: 'confirmed',
              start_time: { timestamp: String(start) },
              end_time: { timestamp: String(start + 900) },
              vchat: { meeting_url: 'https://vc.feishu.cn/j/isolated' }
            }
          ]
        }
      });
    return Response.json({
      code: 0,
      data: {
        has_more: false,
        calendar_list: [
          {
            calendar_id: 'isolated-calendar',
            summary: '验收日历',
            type: 'primary',
            role: 'owner'
          }
        ]
      }
    });
  });
  runtime = await startPersonalLocal(
    configSchema.parse({
      server: { port: 24329 },
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1:24329',
        cookieName: 'isolated_feishu_web'
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' },
      dev: { ui: { upstream: 'http://127.0.0.1:5173' } }
    }),
    {
      feishuConnectionApi: api,
      hostKey: {
        id: 'isolated-feishu',
        state: async () => 'available',
        current: async () => ({ keyId: 'isolated-feishu', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  const origin = 'http://127.0.0.1:24329';
  const bootstrap = await runtime.accounts.localDefault({
    ip: '127.0.0.1',
    userAgent: 'isolated-feishu-web'
  });
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    timezoneId: 'Asia/Shanghai'
  });
  await context.addCookies([
    { name: 'isolated_feishu_web', value: bootstrap.login.token, url: origin }
  ]);
  // Browser consent is a local fixture; the production URL is validated without sending test codes externally.
  await context.route(/https:\/\/(accounts|open)\.feishu\.cn\//, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<title>Isolated consent</title>Consent fixture'
    })
  );
  const page = await context.newPage();
  page.on('pageerror', (error) => report.pageErrors.push(error.message));
  page.setDefaultTimeout(30000);
  await page.goto(origin + '/session/agenda');
  const welcome = page.getByRole('dialog', { name: '开始使用 KeeCo' });
  await welcome.waitFor({ state: 'visible', timeout: 3000 }).catch(() => {});
  if (await welcome.isVisible())
    await welcome.getByRole('button', { name: '先看看工作台' }).click();
  await page.getByRole('tab', { name: '日程来源' }).click();
  await page.getByRole('button', { name: '连接飞书会议' }).click();
  const dialog = page.getByRole('dialog', { name: '飞书日历' });
  await dialog.getByRole('button', { name: '连接飞书', exact: true }).waitFor();
  assert.equal(await dialog.getByLabel('App Secret').count(), 0);
  await page.waitForFunction(() => {
    const dialog = document.querySelector('[role="dialog"][aria-modal="true"]');
    if (!dialog) return false;
    for (let node = dialog; node; node = node.parentElement) {
      if (Number(getComputedStyle(node).opacity) < 0.99) return false;
    }
    return dialog.getBoundingClientRect().width > 100;
  });
  await page.screenshot({ path: join(evidence, 'authorize-desktop.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await dialog.evaluate((element) => element.getBoundingClientRect().width <= 390));
  await page.screenshot({ path: join(evidence, 'authorize-narrow.png'), animations: 'disabled' });
  await dialog.getByRole('button', { name: '连接飞书', exact: true }).focus();
  await page.keyboard.press('Enter');
  await dialog.getByText('等待飞书应用配置', { exact: true }).waitFor();
  assert.equal(
    await dialog.getByRole('link', { name: '前往飞书授权' }).getAttribute('href'),
    'https://open.feishu.cn/page/cli?user_code=isolated-application'
  );
  await dialog.getByRole('button', { name: '取消授权' }).click();
  await dialog.getByRole('button', { name: '连接飞书', exact: true }).waitFor();
  report.checks.push('desktop_and_390px_keyboard_start_cancel');
  await dialog.getByRole('button', { name: '连接飞书', exact: true }).click();
  await dialog.getByText('等待飞书应用配置', { exact: true }).waitFor();
  approveApplication = true;
  await dialog.getByRole('button', { name: '继续授权' }).waitFor();
  await dialog.getByRole('button', { name: '继续授权' }).click();
  await dialog.getByText('等待飞书授权', { exact: true }).waitFor();
  denyConsent = true;
  await dialog.getByText('授权未完成，请重新连接', { exact: true }).waitFor();
  denyConsent = false;
  await dialog.getByRole('button', { name: '连接飞书', exact: true }).click();
  approveConsent = true;
  await dialog.getByText('验收日历', { exact: true }).waitFor();
  assert.equal(await dialog.getByLabel('App Secret').count(), 0);
  await page.screenshot({ path: join(evidence, 'authorized-narrow.png'), animations: 'disabled' });
  await dialog.getByRole('button', { name: '同步', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByRole('tab', { name: '日程列表' }).click();
  await page.getByText('连接器验收会议', { exact: true }).waitFor();
  await page.reload();
  await page.getByText('连接器验收会议', { exact: true }).waitFor();
  report.checks.push('application_consent_denial_retry_calendar_sync_reload');
  const status = await page.evaluate(async () => (await fetch('/api/v1/connectors/feishu')).json());
  assert.equal(status.connections.length, 1);
  assert.equal(status.phase, 'complete');
  assert.ok(!JSON.stringify(status).includes('isolated-secret'));
  assert.ok(!JSON.stringify(status).includes('isolated-access'));
  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.error = String(error);
  await close();
}
await close();
