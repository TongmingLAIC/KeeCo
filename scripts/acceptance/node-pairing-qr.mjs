/* global document, window, getComputedStyle */
// Isolated console fixture: endpoint revoke/register, shared-device ledger,
// node-pairing issue, expiry, revoke, and a real image decode of the QR payload.
// No business database, credentials, or model calls.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { nodePairingQrValue, readNodePairingQr } from '@keeco/contracts';

const client = resolve('src/client');
const tenantPages = resolve('packages/plugins/src/modules/tenant-console/client/pages/tenant');
const require = createRequire(join(client, 'package.json'));
const { createServer } = await import(require.resolve('vite'));
const output = resolve(process.argv[2] || '.local/node-pairing-qr');
await mkdir(output, { recursive: true });
const fixture = await mkdtemp(resolve('.local/node-pairing-qr-fixture-'));
const tenant = '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8391';
const endpointId = '0192f6a1-eeee-7d4e-8a2c-4d5e6f7a8301';
const nodeId = '0192f6a1-dddd-7d4e-8a2c-4d5e6f7a8302';
const otherNode = '0192f6a1-cccc-7d4e-8a2c-4d5e6f7a8306';
const registrationId = '0192f6a1-eeee-7d4e-8a2c-4d5e6f7a8303';
const code = 'ABCD2345EFGH';
const report = { passed: false, cleaned: false, checks: [], errors: [] };
let server;
let browser;
const state = {
  endpoints: [
    {
      id: endpointId,
      ref: 'team-browser',
      tenantId: tenant,
      tenantName: '示例企业',
      tenantKind: 'organization',
      createdAt: '2026-11-06T02:00:00.000Z'
    },
    {
      id: '0192f6a1-eeee-7d4e-8a2c-4d5e6f7a8309',
      ref: 'review-browser',
      tenantId: '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8392',
      tenantName: '示例团队',
      tenantKind: 'team',
      createdAt: '2026-11-05T01:20:00.000Z'
    }
  ],
  devices: [
    {
      id: registrationId,
      nodeId,
      label: '前台 Mac',
      tenantId: tenant,
      tenantName: '示例企业',
      tenantKind: 'organization',
      createdAt: '2026-11-06T02:00:00.000Z'
    },
    {
      id: '0192f6a1-eeee-7d4e-8a2c-4d5e6f7a8308',
      nodeId,
      label: '前台 Mac',
      tenantId: '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8392',
      tenantName: '示例团队',
      tenantKind: 'team',
      createdAt: '2026-11-05T01:20:00.000Z'
    }
  ],
  nodes: [
    {
      nodeId,
      deviceId: '0192f6a1-0000-7000-8000-4d5e6f7a8305',
      kinds: ['browser'],
      providers: ['playwright'],
      authorityDomain: '当前授权域',
      revokedAt: null,
      revocationReason: null
    },
    {
      nodeId: otherNode,
      deviceId: '0192f6a1-0000-7000-8000-4d5e6f7a8312',
      kinds: ['browser'],
      providers: ['playwright'],
      authorityDomain: '当前授权域',
      revokedAt: '2026-11-05T07:04:00.000Z',
      revocationReason: 'owner-revoked-from-console'
    }
  ],
  issued: null,
  lifetime: 'long'
};

try {
  const swift = fileURLToPath(new URL('../lib/decode-qr.swift', import.meta.url));
  const decoder = join(fixture, 'decode');
  execFileSync('swiftc', [swift, '-o', decoder]);
  const entry = join(fixture, 'entry.tsx');
  await writeFile(
    entry,
    `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {App, ComponentsProvider} from '@keeco/components/basic';
import {MemoryRouter, Route, Routes} from 'react-router-dom';
import {ManagementScopeContext, ManagementToolbarContext} from '${client}/shared/auth/ManagementScopeContext.ts';
import Endpoints from '${tenantPages}/InteractionEndpointsPage.tsx';
import Devices from '${tenantPages}/InteractionDevicesPage.tsx';
import Pairing from '${tenantPages}/NodePairingGuidePage.tsx';
import {setupI18n} from '${client}/shared/i18n.ts';
import '@keeco/components/basic/reset.css';
await setupI18n('zh-CN');
const tenant=${JSON.stringify(tenant)};
function Fixture(){
  return <ComponentsProvider><App>
    <ManagementToolbarContext.Provider value={{name:'星河科技',busy:false,chooseScope:()=>{}}}>
      <ManagementScopeContext.Provider value={{tenantId:tenant,hasEnterprise:true}}>
        <MemoryRouter initialEntries={['/console/interaction-endpoints?tid='+tenant]}>
          <div style={{container:'admin-content / inline-size',width:'100%',minHeight:'100vh',padding:16,boxSizing:'border-box'}}>
            <Routes>
              <Route path="/console/interaction-endpoints" element={<Endpoints/>}/>
              <Route path="/console/interaction-devices" element={<Devices/>}/>
              <Route path="/console/node-pairing" element={<Pairing/>}/>
            </Routes>
          </div>
        </MemoryRouter>
      </ManagementScopeContext.Provider>
    </ManagementToolbarContext.Provider>
  </App></ComponentsProvider>;
}
createRoot(document.getElementById('root')).render(<Fixture/>);
`
  );
  const html = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}</style></head><body><div id="root"></div><script type="module" src="/@fs/${entry}"></script></body></html>`;
  server = await createServer({
    configFile: resolve('src/client/vite.config.ts'),
    root: client,
    cacheDir: join(fixture, 'cache'),
    plugins: [
      {
        name: 'pairing-fixture',
        configureServer(vite) {
          vite.middlewares.use('/__console', async (_req, res) => {
            res.setHeader('Content-Type', 'text/html');
            res.end(await vite.transformIndexHtml('/__console', html));
          });
        }
      }
    ],
    server: { host: '127.0.0.1', port: 0, strictPort: false, watch: null }
  });
  await server.listen();
  const origin = server.resolvedUrls.local[0].replace(/\/$/, '');
  browser = await chromium.launch();
  const context = await browser.newContext({ deviceScaleFactor: 2 });
  const page = await context.newPage();
  page.on('pageerror', (error) => report.errors.push(error.message));
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const method = route.request().method();
    let data = {};
    let status = 200;
    if (url.pathname === '/api/v1/interactions/enterprise-attach-endpoints' && method === 'GET')
      data = { endpoints: state.endpoints, manageableTenantId: tenant };
    else if (
      url.pathname === '/api/v1/interactions/enterprise-attach-endpoints' &&
      method === 'POST'
    ) {
      const body = route.request().postDataJSON();
      assert.equal(body.expectedTenantId, tenant);
      assert.equal(body.ref, 'desk-browser');
      state.endpoints = [
        {
          id: '0192f6a1-eeee-7d4e-8a2c-4d5e6f7a8311',
          ref: body.ref,
          tenantId: tenant,
          tenantName: '示例企业',
          tenantKind: 'organization',
          createdAt: '2026-11-09T02:00:00.000Z'
        },
        ...state.endpoints
      ];
      data = { endpoint: state.endpoints[0] };
      status = 201;
    } else if (
      method === 'DELETE' &&
      url.pathname.startsWith('/api/v1/interactions/enterprise-attach-endpoints/')
    ) {
      const id = decodeURIComponent(url.pathname.split('/').at(-1));
      const row = state.endpoints.find((item) => item.id === id);
      state.endpoints = state.endpoints.filter((item) => item.id !== id);
      data = {
        endpoint: { id, ref: row?.ref ?? 'team-browser', revokedAt: '2026-11-09T02:10:00.000Z' },
        sweep: 'done'
      };
    } else if (url.pathname === '/api/v1/interactions/enterprise-devices' && method === 'GET')
      data = { devices: state.devices, manageableTenantId: tenant };
    else if (url.pathname === '/api/v1/interactions/nodes' && method === 'GET')
      data = { nodes: state.nodes };
    else if (url.pathname === '/api/v1/interactions/node-pairings' && method === 'POST') {
      const body = route.request().postDataJSON();
      assert.deepEqual(body.kinds, ['browser']);
      assert.deepEqual(body.providers, ['playwright']);
      assert.equal(body.ttlMs, 600000);
      assert.equal(body.deviceId, undefined);
      const expiresMs = Date.now() + (state.lifetime === 'short' ? 1200 : 60000);
      state.issued = { code, expiresMs, kinds: body.kinds, providers: body.providers };
      data = { code, expiresMs };
      status = 201;
    } else if (
      method === 'POST' &&
      url.pathname === `/api/v1/interactions/nodes/${nodeId}/revoke`
    ) {
      const body = route.request().postDataJSON();
      assert.equal(body.reason, 'owner-revoked-from-console');
      state.nodes = state.nodes.map((row) =>
        row.nodeId === nodeId
          ? { ...row, revokedAt: '2026-11-09T02:12:00.000Z', revocationReason: body.reason }
          : row
      );
      data = { nodeId, revoked: true };
    } else status = 404;
    return route.fulfill({ status, json: data });
  });

  async function shot(name) {
    await page.screenshot({
      path: join(output, `${name}.png`),
      animations: 'disabled',
      fullPage: true
    });
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      `overflow ${name}`
    );
  }

  const originalEndpoints = structuredClone(state.endpoints);
  async function exerciseEndpoints(width) {
    state.endpoints = structuredClone(originalEndpoints);
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${origin}/__console`);
    await page.getByRole('heading', { name: '企业端点' }).waitFor();
    await page.getByText('team-browser').waitFor();
    await page.getByText('无管理权限').waitFor();
    await page.getByRole('button', { name: '撤销' }).click();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: /确\s*认/ })
      .click();
    await page.getByText('端点 team-browser 已撤销。').waitFor();
    await page.getByRole('button', { name: '注册端点' }).click();
    await page.getByRole('textbox', { name: '引用名称' }).fill('desk-browser');
    await page.getByRole('textbox', { name: '端点 URL' }).fill('https://browser.example/session');
    await page.getByRole('button', { name: '注册', exact: true }).click();
    await page.getByText('端点 desk-browser 已注册生效。').waitFor();
    await shot(`endpoints-${width}`);
    report.checks.push({ view: 'endpoints', width, registered: true, revoked: true });
  }
  await exerciseEndpoints(1440);
  await exerciseEndpoints(390);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole('tab', { name: '企业共享设备' }).click();
  await page.getByRole('heading', { name: '共享设备' }).waitFor();
  await page.getByText('同一节点有两项企业授权；节点是否在线需以运行状态为准。').waitFor();
  await page.getByText('无管理权限').waitFor();
  await shot('devices-1440');
  await page.setViewportSize({ width: 390, height: 900 });
  await page.getByText('前台 Mac').first().waitFor();
  await page.getByRole('button', { name: '撤销' }).waitFor();
  await shot('devices-390');
  report.checks.push({ view: 'devices', widths: [1440, 390] });

  await page.getByRole('tab', { name: '节点配对' }).click();
  await page.getByRole('heading', { name: '节点配对' }).waitFor();
  await page.getByText('节点归属 · 当前账号').waitFor();
  await page.getByText('生效', { exact: true }).waitFor();
  await page.getByText('已撤销').waitFor();
  await page.getByRole('button', { name: '撤销凭据' }).click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: /确\s*认/ })
    .click();
  await page.getByText(/命令通道立即失效/).waitFor();
  assert.equal(await page.getByText('所有者在控制台撤销').count(), 2);
  report.checks.push({ view: 'pairing-revoke', revoked: true });

  await page.setViewportSize({ width: 390, height: 1000 });
  await page.getByRole('button', { name: '签发配对码' }).click();
  await page.getByRole('heading', { name: '签发配对码' }).waitFor();
  await page.getByRole('button', { name: '返回节点台账' }).waitFor();
  await page.getByText('星河科技').waitFor();
  await page
    .getByText('将为当前账号签发浏览器、Playwright，有效期 10 分钟。未填写设备 ID，按新设备配对。')
    .waitFor();
  await page.getByText('配对码仅展示一次，离开后不可再次查看。').waitFor();
  await page.getByText('撤销凭据后，设备和配对记录保留；不代表远端所有活动已经停止。').waitFor();
  const issueButton = page.getByRole('button', { name: '签发配对码' });
  await issueButton.scrollIntoViewIfNeeded();
  const box = await issueButton.boundingBox();
  assert.ok(
    box && box.x >= 0 && box.x + box.width <= 390,
    'issue action is clipped on the narrow screen'
  );
  await shot('pairing-issue-390');
  await issueButton.click();
  await page.locator('.keeco-qr').waitFor();
  await shot('pairing-qr-390');
  await page.setViewportSize({ width: 1440, height: 1000 });
  await shot('pairing-qr-1440');
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    const path = join(output, `qr-${width}.png`);
    await page.locator('.keeco-qr').screenshot({ path, animations: 'disabled' });
    const style = await page.locator('.keeco-qr').evaluate((element) => ({
      border: getComputedStyle(element).borderTopWidth,
      background: getComputedStyle(element).backgroundColor,
      images: element.querySelectorAll('svg image').length
    }));
    assert.equal(style.border, '0px');
    assert.equal(style.background, 'rgb(255, 255, 255)');
    assert.equal(style.images, 1);
    const decoded = JSON.parse(execFileSync(decoder, [path], { encoding: 'utf8' }));
    const expected = nodePairingQrValue({
      version: 1,
      code: state.issued.code,
      expiresMs: state.issued.expiresMs,
      kinds: state.issued.kinds,
      providers: state.issued.providers
    });
    assert.deepEqual(decoded, [expected], `decode ${width}`);
    const payload = readNodePairingQr(decoded[0]);
    assert.equal(payload.code, code);
    assert.deepEqual(payload.kinds, ['browser']);
    assert.deepEqual(payload.providers, ['playwright']);
    assert.equal(payload.expiresMs, state.issued.expiresMs);
    report.checks.push({
      view: 'pairing-qr',
      width,
      decoded: true,
      bytes: Buffer.byteLength(expected)
    });
  }

  state.lifetime = 'short';
  await page.getByRole('button', { name: '签发配对码' }).click();
  await page.getByRole('heading', { name: '签发配对码' }).waitFor();
  await page.getByRole('button', { name: '签发配对码' }).click();
  await page.getByText('配对码已过期，请重新签发。').waitFor({ timeout: 5000 });
  await page.locator('.keeco-qr').waitFor({ state: 'detached' });
  report.checks.push({ view: 'pairing-expiry', expired: true });
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.errors.push(error.stack || String(error));
  process.exitCode = 1;
} finally {
  await browser?.close();
  await server?.close();
  await rm(fixture, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
}
