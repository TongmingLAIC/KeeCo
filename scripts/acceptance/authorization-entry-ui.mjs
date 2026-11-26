/* global window, document, getComputedStyle */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';

// Real UI components with intercepted API responses. No business database, credentials,
// provider consent, host configuration, attachments or daily cookies are used.
const require = createRequire(resolve('src/client/package.json'));
const { createServer } = await import(require.resolve('vite'));
const { default: react } = await import(require.resolve('@vitejs/plugin-react'));
const client = resolve('src/client');
const output = resolve('.local/authorization-entry-ui');
await mkdir(output, { recursive: true });
const fixture = await mkdtemp(resolve('.local/authorization-ui-'));
const report = {
  passed: false,
  cleaned: false,
  checks: [],
  errors: [],
  limits: [
    'Provider consent and API responses are fixtures; no real account authorization was performed.'
  ]
};
let server, browser, currentPage;
try {
  const entry = join(fixture, 'entry.tsx');
  const mockAuth = join(fixture, 'auth.ts');
  const mockHost = join(fixture, 'host.ts');
  await writeFile(
    mockAuth,
    `export const useAuth=()=>({status:'authenticated'}); export const useAuthChallenge=()=>({requestLogin:()=>{}});`
  );
  await writeFile(mockHost, `export const withHostFeature=(Component)=>Component;`);
  await writeFile(
    entry,
    `
import React from 'react'; import {createRoot} from 'react-dom/client';
import {setupI18n} from '${client}/shared/i18n.ts'; await setupI18n('zh-CN');
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {MemoryRouter} from 'react-router-dom';
import {TencentConnectionDialog} from '${resolve('packages/plugins/src/modules/tencent-meeting/client/dialog.tsx')}';
import {CaldavConnectionDialog} from '${resolve('packages/plugins/src/modules/tencent-meeting/client/caldav-connection.tsx')}';
import {ConnectServiceForm} from '@keeco/plugins/connections/client/ConnectServiceForm';
import {LocalDeviceAuthorization} from '@keeco/plugins/connections/client/LocalDeviceAuthorization';
import DeviceAuthorizationPage from '@keeco/plugins/connections/client/DeviceAuthorizationPage';
const active=()=>{}, done=async()=>{window.__completed=(window.__completed||0)+1}, close=()=>{window.__closed=true};
const view=new URLSearchParams(location.search).get('view');
createRoot(document.getElementById('root')).render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><MemoryRouter>
{view==='tencent'?<TencentConnectionDialog assertActive={active} onClose={close} onConnected={done} onSync={done} onSelectCalendar={done}/>:view==='caldav'?<CaldavConnectionDialog open assertActive={active} onClose={close} onConnected={done} onSelectCalendar={done}/>:view==='local'?<LocalDeviceAuthorization open initialOrigin="https://enterprise.example.test" onClose={close} onConnected={done}/>:view==='device'?<DeviceAuthorizationPage/>:<main style={{maxWidth:600,margin:'24px auto',padding:16}}><ConnectServiceForm initialProvider="http-request" onConnected={done}/></main>}
</MemoryRouter></QueryClientProvider>);`
  );
  const html = `<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;font-family:system-ui}*{box-sizing:border-box}</style></head><body><div id="root"></div><script type="module" src="/@fs/${entry}"></script></body></html>`;
  server = await createServer({
    configFile: false,
    root: client,
    cacheDir: join(fixture, 'cache'),
    plugins: [
      react(),
      {
        name: 'isolated-authorization',
        configureServer(vite) {
          vite.middlewares.use('/__auth', async (_req, res) => {
            res.setHeader('Content-Type', 'text/html');
            res.end(await vite.transformIndexHtml('/__auth', html));
          });
        }
      }
    ],
    optimizeDeps: {
      entries: [entry],
      include: [
        '@ant-design/icons',
        '@noble/hashes/sha2.js',
        '@noble/hashes/utils.js',
        'antd',
        'i18next',
        'lucide-react',
        'react-i18next',
        'web-vitals',
        'zod-a2ui',
        'zod'
      ]
    },
    resolve: {
      dedupe: ['react', 'react-dom'],
      alias: [
        { find: /^@keeco\/shared\/auth$/, replacement: mockAuth },
        { find: '@keeco/shared/host/HostFeatureBoundary', replacement: mockHost },
        { find: /^@keeco\/components\/(.+)$/, replacement: `${client}/components/$1` },
        ...['api', 'branding', 'domain', 'hooks', 'sandbox', 'shell', 'telemetry', 'theme'].map(
          (name) => ({
            find: new RegExp(`^@keeco/shared/${name}$`),
            replacement: `${client}/shared/${name}/index.ts`
          })
        ),
        {
          find: '@keeco/shared/branding/provider',
          replacement: `${client}/shared/branding/provider/index.ts`
        },
        { find: /^@keeco\/shared\/(.+)$/, replacement: `${client}/shared/$1` }
      ]
    },
    server: { host: '127.0.0.1', port: 0, watch: null, fs: { allow: [resolve('.')] } }
  });
  await server.listen();
  const origin = server.resolvedUrls.local[0].replace(/\/$/, '');
  browser = await chromium.launch({ headless: true });
  for (const width of [1280, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    let phase = 'idle',
      calendarReads = 0,
      _catalogReads = 0,
      allowCatalog = false,
      connected = false,
      inspections = 0,
      approvals = 0,
      starts = 0,
      localChecks = 0;
    const calls = [];
    await context.route('**/*', async (route) => {
      const request = route.request(),
        url = new URL(request.url());
      if (url.origin !== origin) {
        await route.fulfill({
          contentType: 'text/html',
          body: '<h1>Isolated provider consent</h1>'
        });
        return;
      }
      if (!url.pathname.startsWith('/api/')) {
        await route.continue();
        return;
      }
      const body = request.postDataJSON() ?? {},
        path = url.pathname;
      calls.push({ path, body });
      const ok = (data) =>
        route.fulfill({ contentType: 'application/json', body: JSON.stringify(data) });
      const fail = (message) =>
        route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ error: { message } })
        });
      if (path === '/api/v1/connectors/tencent-meeting') {
        if (request.method() === 'POST') {
          if (body.action === 'authorize') phase = 'pending';
          if (body.action === 'cancel') phase = 'idle';
          if (body.action === 'connect-calendar') connected = true;
          return ok({ connectionId: 'fixture-connection' });
        }
        return ok({
          available: true,
          phase,
          connections: [],
          ...(phase === 'pending'
            ? {
                authorizeUrl:
                  'https://meeting.tencent.com/marketplace/tencentmeeting-cli-auth.html?code=fixture'
              }
            : {})
        });
      }
      if (path.endsWith('/calendar/calendars'))
        return ok({ calendars: [{ id: 'https://calendar.example.test/work', title: '工作日历' }] });
      if (path.endsWith('/calendar')) {
        if (++calendarReads === 1) return fail('无法读取日历连接');
        return ok({
          connections: connected
            ? [{ id: 'fixture-connection', label: '测试账号', status: 'active' }]
            : []
        });
      }
      if (path === '/api/v1/connectors') {
        _catalogReads++;
        if (!allowCatalog) return fail('目录暂不可用');
        return ok({
          connectors: [
            { connectorId: 'github', title: 'GitHub' },
            { connectorId: 'gitee', title: 'Gitee' },
            { connectorId: 'http-request', title: 'HTTP' }
          ]
        });
      }
      if (path === '/api/v1/connections') return ok({ connection: {} });
      if (path.endsWith('/authorization/start')) {
        starts++;
        return ok({
          userCode: 'ABCD-1234-EFGH-5678',
          expiresAt: new Date(Date.now() + 600000).toISOString(),
          verificationUrl: 'https://enterprise.example.test/device/authorize'
        });
      }
      if (path.endsWith('/authorization/status')) {
        if (++localChecks === 1) return fail('网络暂不可用');
        return ok({ state: 'connected' });
      }
      if (
        path.endsWith('/device-authorization/inspect') ||
        path.endsWith('/device-authorization/approve')
      ) {
        if (path.endsWith('/inspect')) inspections++;
        else approvals++;
        return ok({
          deviceName: '测试笔记本',
          accountId: '019a15af-3605-7400-91ec-ffc8191cc668',
          displayName: '测试用户',
          expiresAt: new Date(Date.now() + 600000).toISOString()
        });
      }
      report.errors.push(`Unexpected API: ${path}`);
      return fail('未配置的隔离接口');
    });
    const page = await context.newPage();
    currentPage = page;
    page.on('pageerror', (error) => report.errors.push(error.message));
    async function screenshot(name) {
      await page.waitForFunction(() => !document.querySelector('.ant-btn-loading'));
      await page.waitForFunction(() =>
        [...document.querySelectorAll('.ant-modal')].every(
          (el) => Number(getComputedStyle(el).opacity) === 1
        )
      );
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        true,
        `${name} overflow at ${width}`
      );
      await page.screenshot({ path: join(output, `${name}-${width}.png`), fullPage: true });
    }
    await page.goto(`${origin}/__auth?view=tencent`);
    const authorize = page.getByRole('button', { name: '授权腾讯会议', exact: true });
    await authorize.waitFor();
    await screenshot('tencent');
    await authorize.focus();
    await page.keyboard.press('Enter');
    await page.getByRole('link', { name: '打开腾讯会议授权' }).waitFor();
    await page.getByRole('button', { name: '取消授权' }).click();
    await authorize.waitFor();
    assert.equal(phase, 'idle');
    report.checks.push(
      `${width}: Tencent keyboard authorization and cancellation preserve the consent action and permissions`
    );
    await page.goto(`${origin}/__auth?view=caldav`);
    await page.getByRole('button', { name: '重试', exact: true }).waitFor();
    await page.getByLabel('同步账号', { exact: true }).fill('calendar-user');
    await page.getByLabel('日历同步密码', { exact: true }).fill('isolated-password');
    await screenshot('calendar-error');
    await page.getByRole('button', { name: '重试', exact: true }).click();
    await page.getByRole('alert').waitFor({ state: 'hidden' });
    assert.equal(await page.getByLabel('同步账号', { exact: true }).inputValue(), 'calendar-user');
    assert.equal(
      await page.getByLabel('日历同步密码', { exact: true }).inputValue(),
      'isolated-password'
    );
    await page.getByRole('button', { name: '连接并读取日历' }).click();
    await page.getByText('工作日历', { exact: true }).waitFor();
    assert.equal(await page.getByLabel('日历同步密码', { exact: true }).inputValue(), '');
    assert.equal(await page.getByRole('button', { name: '选择日历' }).count(), 0);
    await screenshot('calendar-selected');
    await page.getByRole('button', { name: '同步', exact: true }).click();
    await page.waitForFunction(() => window.__closed === true);
    report.checks.push(
      `${width}: calendar retry retains credentials, success clears the password and exposes sync without repeated selection`
    );
    await page.goto(`${origin}/__auth?view=service`);
    await page.getByRole('button', { name: '重试', exact: true }).waitFor();
    await page.getByLabel('账号名称', { exact: true }).fill('工作代码');
    await page.getByLabel('服务地址', { exact: true }).fill('https://api.example.test');
    await page.getByLabel('访问令牌', { exact: true }).fill('isolated-token');
    allowCatalog = true;
    await page.getByRole('button', { name: '重试', exact: true }).click();
    await page.getByRole('alert').waitFor({ state: 'hidden' });
    assert.equal(await page.getByLabel('访问令牌', { exact: true }).inputValue(), 'isolated-token');
    await screenshot('service');
    await page.getByRole('button', { name: '保存连接' }).focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__completed === 1);
    assert.equal(await page.getByLabel('访问令牌', { exact: true }).inputValue(), '');
    report.checks.push(
      `${width}: shared service form retries catalog in place and clears credentials only after successful explicit submission`
    );
    await page.goto(`${origin}/__auth?view=local`);
    await page.getByRole('button', { name: '生成设备授权码' }).click();
    await page.getByRole('button', { name: '重新核验' }).waitFor();
    await screenshot('local-device-error');
    await page.getByRole('button', { name: '重新核验' }).click();
    await page.waitForFunction(() => window.__completed === 1);
    assert.equal(starts, 1);
    report.checks.push(`${width}: device status retry retains the same challenge`);
    await page.goto(`${origin}/__auth?view=device`);
    await page.getByLabel('授权码第 1 位', { exact: true }).fill('ABCD1234EFGH5678');
    await page.getByRole('button', { name: '核验设备' }).focus();
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: '确认授权此设备' }).waitFor();
    assert.equal(inspections, 1);
    assert.equal(approvals, 0);
    await screenshot('device-confirm');
    await page.getByRole('button', { name: '确认授权此设备' }).click();
    await page.getByRole('heading', { name: '授权已完成' }).waitFor();
    assert.equal(approvals, 1);
    report.checks.push(
      `${width}: device preview keeps account, scope, cost and data boundaries with separate explicit confirmation`
    );
    await context.close();
  }
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.errors.push(error.stack ?? String(error));
  if (currentPage && !currentPage.isClosed()) {
    await currentPage.screenshot({ path: join(output, 'failure.png'), fullPage: true });
    report.failureText = await currentPage.locator('body').innerText();
  }
  process.exitCode = 1;
} finally {
  await browser?.close();
  await server?.close();
  await rm(fixture, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}
