/* global window, document, innerWidth */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';

// This fixture intercepts every API. It never connects to a business database or daily cookies.
const require = createRequire(resolve('src/client/package.json'));
const { createServer } = await import(require.resolve('vite'));
const { default: react } = await import(require.resolve('@vitejs/plugin-react'));
const client = resolve('src/client');
const output = resolve('.local/connection-scan');
await mkdir(output, { recursive: true });
const fixture = await mkdtemp(resolve('.local/connection-scan-ui-'));
const report = { passed: false, cleaned: false, checks: [], pageErrors: [], physicalCamera: false };
let server, browser;
try {
  const entry = join(fixture, 'entry.tsx');
  const auth = join(fixture, 'auth.ts');
  const host = join(fixture, 'host.ts');
  await writeFile(
    auth,
    `export const useAuth=()=>({status:'authenticated'}); export const useAuthChallenge=()=>({requestLogin:()=>{}});`
  );
  await writeFile(host, `export const withHostFeature=C=>C;`);
  await writeFile(
    entry,
    `
import React from 'react'; import {createRoot} from 'react-dom/client';
import {MemoryRouter} from 'react-router-dom';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {ComponentsProvider, theme} from '@keeco/components/basic';
import {applyThemeToDocument} from '@keeco/shared/theme';
import {appSiteStyle,appDarkSiteStyle} from '${client}/app/siteConfig.ts';
import {setupI18n} from '${client}/shared/i18n.ts'; await setupI18n('zh-CN');
import {SystemScanDialog} from '@keeco/plugins/connections/client/SystemScanDialog';
import {MobileHomeActions} from '${client}/app/desktop/MobileHomeActions.tsx';
import {MobileTopBar} from '@keeco/components/mobile/MobileTopBar';
import '${client}/app/desktop/MobileHome.css';
import {AccountConnectionCode} from '@keeco/plugins/connections/client/AccountConnectionCode';
import DeviceAuthorizationPage from '@keeco/plugins/connections/client/DeviceAuthorizationPage';
const view=new URLSearchParams(location.search).get('view');
const dark=matchMedia('(prefers-color-scheme: dark)').matches;
applyThemeToDocument(dark?appDarkSiteStyle:appSiteStyle,dark?'dark':'light');
const home = <MemoryRouter><div className="mobile-session-home"><MobileTopBar className="home-mobile-header" title="KeeCo" actions={<MobileHomeActions/>}/></div></MemoryRouter>;
createRoot(document.getElementById('root')).render(<ComponentsProvider theme={{algorithm:dark?theme.darkAlgorithm:theme.defaultAlgorithm}}><QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}>{view==='cloud'?<AccountConnectionCode/>:view==='enterprise'?<DeviceAuthorizationPage/>:view==='menu'?home:<SystemScanDialog open startCamera={false} onClose={()=>{window.__closed=true}}/>}</QueryClientProvider></ComponentsProvider>);
`
  );
  const html = `<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;font-family:system-ui}*{box-sizing:border-box}</style></head><body><div id="root"></div><script type="module" src="/@fs/${entry}"></script></body></html>`;
  server = await createServer({
    configFile: false,
    root: client,
    cacheDir: join(fixture, 'cache'),
    plugins: [
      react(),
      {
        name: 'isolated-scan',
        configureServer(vite) {
          vite.middlewares.use('/__scan', async (_req, res) => {
            res.setHeader('Content-Type', 'text/html');
            res.end(await vite.transformIndexHtml('/__scan', html));
          });
        }
      }
    ],
    optimizeDeps: {
      entries: [entry],
      include: [
        'antd',
        '@ant-design/icons',
        'i18next',
        'react-i18next',
        'lucide-react',
        'zod',
        'web-vitals'
      ]
    },
    resolve: {
      dedupe: ['react', 'react-dom'],
      alias: [
        { find: /^@keeco\/shared\/auth$/, replacement: auth },
        { find: '@keeco/shared/host/HostFeatureBoundary', replacement: host },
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
  const code = `keeco-connect:${Buffer.from(JSON.stringify({ version: 1, origin: 'https://company.example', code: 'isolated-secret' })).toString('base64url')}`;
  browser = await chromium.launch({ headless: true });
  for (const width of [1280, 390, 320]) {
    const context = await browser.newContext({
      viewport: { width, height: 850 },
      colorScheme: width === 320 ? 'dark' : 'light'
    });
    const calls = [];
    await context.addInitScript((value) => {
      window.__keecoCodeScanner = {
        scan: async () => ({ status: 'scanned', value }),
        cancel: () => {}
      };
      Object.defineProperty(window.navigator, 'clipboard', {
        value: {
          writeText: async (text) => {
            window.__copied = text;
          }
        }
      });
    }, code);
    await context.route('**/*', async (route) => {
      const request = route.request(),
        url = new URL(request.url());
      if (url.origin !== origin) {
        await route.abort();
        return;
      }
      if (!url.pathname.startsWith('/api/')) {
        await route.continue();
        return;
      }
      const path = url.pathname;
      calls.push(path);
      const ok = (data) =>
        route.fulfill({ contentType: 'application/json', body: JSON.stringify(data) });
      if (path === '/api/v1/account/connection') return ok({ mode: 'local', connections: [] });
      if (path.endsWith('/connection/preview'))
        return ok({
          accountId: '019f5aa0-1234-7000-8000-123456789abc',
          displayName: '本人账号',
          baseUrl: 'https://company.example',
          expiresAt: '2030-01-01T00:00:00Z',
          enterprises: [{ id: 'company', name: '示例企业' }]
        });
      if (path.endsWith('/connection/connect')) return ok({ connected: true });
      if (path === '/api/v1/account/device-access')
        return ok({
          authorizationCode: code,
          invitationId: 'isolated-invitation',
          accountId: '019f5aa0-1234-7000-8000-123456789abc',
          displayName: '本人账号',
          expiresAt: '2030-01-01T00:00:00Z'
        });
      if (path.endsWith('/invitations/revoke')) return route.fulfill({ status: 204 });
      if (path.includes('/device-access/invitations/')) return ok({ state: 'pending' });
      if (path.endsWith('/enterprise-codes/resolve')) return ok({ organizationName: '示例企业' });
      if (path.endsWith('/enterprise-codes/redeem')) return ok({ status: 'invited' });
      if (path.includes('/account/device-authorization/'))
        return ok({
          accountId: '019f5aa0-1234-7000-8000-123456789abc',
          displayName: '本人账号',
          deviceName: '隔离验收设备',
          expiresAt: '2030-01-01T00:00:00Z'
        });
      return route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ error: { message: 'Unconfigured isolated API' } })
      });
    });
    const page = await context.newPage();
    page.on('pageerror', (error) => report.pageErrors.push(error.message));
    await page.goto(`${origin}/__scan?view=menu`);
    await page.getByRole('button', { name: '添加', exact: true }).click();
    const menu = page.getByRole('menu');
    const scan = menu.getByRole('menuitem', { name: '扫一扫' });
    await scan.click({ trial: true });
    assert.deepEqual(await menu.getByRole('menuitem').allTextContents(), [
      '扫一扫',
      '新建项目',
      '新建会话',
      '搜索'
    ]);
    await page.screenshot({ path: join(output, `menu-${width}.png`), animations: 'disabled' });
    await scan.click();
    const confirmation = page.getByRole('dialog', { name: '连接账号' });
    await confirmation.getByText('本人账号', { exact: true }).waitFor();
    assert.deepEqual(await confirmation.locator('dl dt').allTextContents(), [
      '账号',
      '站点',
      '企业',
      '有效至'
    ]);
    assert.equal(
      await confirmation.locator('.ant-btn-variant-text, .ant-btn-variant-link').count(),
      0
    );
    assert.equal(calls.filter((path) => path.endsWith('/connect')).length, 0);
    await page.getByRole('button', { name: '确认连接', exact: true }).hover();
    await page.screenshot({
      path: join(output, `confirm-${width}.png`),
      fullPage: true,
      animations: 'disabled'
    });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true
    );
    await page.getByRole('button', { name: '确认连接', exact: true }).focus();
    await page.keyboard.press('Enter');
    await page.getByText('账号已连接', { exact: true }).waitFor();
    assert.equal(calls.filter((path) => path.endsWith('/connect')).length, 1);
    await page.goto(`${origin}/__scan?view=cloud`);
    await page.getByRole('button', { name: '扫码连接其他设备', exact: true }).click();
    const invitation = page.getByRole('dialog', { name: '扫码连接其他设备' });
    await invitation.getByText('本人账号', { exact: true }).waitFor();
    await page.waitForFunction(() => {
      const modal = document.querySelector('.ant-modal');
      return (
        modal && window.getComputedStyle(modal).opacity === '1' && modal.querySelector('.keeco-qr')
      );
    });
    assert.deepEqual(await invitation.locator('dl dt').allTextContents(), ['账号', '有效至']);
    assert.equal(await invitation.locator('ul li').count(), 2);
    assert.equal(
      await invitation.locator('.ant-btn-variant-text, .ant-btn-variant-link').count(),
      0
    );
    assert.equal(await page.getByRole('menuitem', { name: '复制连接码' }).count(), 0);
    const centered = await invitation.locator('.connection-scan-qr').evaluate((container) => {
      const code = container.querySelector('.keeco-qr').getBoundingClientRect();
      const row = container.getBoundingClientRect();
      return Math.abs(code.left + code.width / 2 - row.left - row.width / 2) <= 1;
    });
    assert.ok(centered);
    await page.screenshot({
      path: join(output, `cloud-${width}.png`),
      fullPage: true,
      animations: 'disabled'
    });
    await invitation.getByRole('button', { name: '无法扫码' }).click();
    await page.getByRole('menuitem', { name: '复制连接码' }).click();
    await invitation.getByText('已复制', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.__copied), code);
    await page.getByRole('button', { name: '撤销连接码', exact: true }).click();
    await page.getByRole('button', { name: '生成连接二维码', exact: true }).waitFor();
    assert.equal(calls.filter((path) => path.endsWith('/invitations/revoke')).length, 1);
    await page.goto(`${origin}/__scan?view=enterprise#enterprise=ABCD-EFGH-JKMN`);
    await page.getByText('示例企业', { exact: true }).waitFor();
    assert.equal(calls.filter((path) => path.endsWith('/redeem')).length, 0);
    await page.getByRole('button', { name: '确认加入企业', exact: true }).click();
    await page.getByText(/加入申请已提交，等待企业审核/).waitFor();
    await page.goto(`${origin}/__scan?view=enterprise&flow=current`);
    await page.getByRole('heading', { name: '当前浏览器' }).waitFor();
    await page.getByText('已登录', { exact: true }).waitFor();
    assert.equal(await page.getByRole('textbox').count(), 0);
    await page.goto(`${origin}/__scan?view=enterprise&flow=approval#code=ABCD-1234-EFGH-5678`);
    const approve = page.getByRole('button', { name: '确认授权此设备', exact: true });
    await approve.waitFor();
    assert.equal(new URL(page.url()).hash, '');
    assert.equal(await page.getByRole('textbox').count(), 0);
    assert.equal(calls.filter((path) => path.endsWith('/device-authorization/inspect')).length, 1);
    assert.equal(calls.filter((path) => path.endsWith('/device-authorization/approve')).length, 0);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true
    );
    await page.screenshot({ path: join(output, `approval-${width}.png`), fullPage: true });
    await approve.focus();
    await page.keyboard.press('Enter');
    await page.getByRole('heading', { name: '授权已完成' }).waitFor();
    assert.equal(calls.filter((path) => path.endsWith('/device-authorization/approve')).length, 1);
    report.checks.push({
      width,
      scanPreview: true,
      keyboardConfirm: true,
      explicitJoin: true,
      pendingMembership: true,
      browserSignIn: true,
      automaticDevicePreview: true,
      revokeCode: true,
      outlinedActions: true,
      centeredQr: true,
      overflow: false
    });
    await context.close();
  }
  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
} finally {
  await browser?.close();
  await server?.close();
  await rm(fixture, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2));
}
console.log(JSON.stringify(report));
