/* global window, document, innerWidth, getComputedStyle, navigator */
// Actual shared product components; isolated UI data, no business database or model calls.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chromium } from 'playwright';
import { generatePeerCertificate, PeerConnectionsCore, nodePeerPlatform } from '@keeco/connections';
import { SqliteDatabase } from '@keeco/storage';
import { openSqliteLocalOwnerStore, openSqlitePeerTrustStore } from '@keeco/identity';
import { SecretsAccess } from '@keeco/secrets';
import { SecretsAccessOutboundSealer } from '../../apps/api/dist/outbound-enrollment.js';
import {
  deviceConnectionCard,
  serviceConnectionCard,
  peerConnectionReference,
  accountConnectionCard
} from '@keeco/contracts';
import { desktopCatalogUrl } from '@keeco/contracts/download-publisher';
import { newEntityId } from '@keeco/ids';
const publisher = {
  origin: 'https://publisher.invalid',
  channel: 'beta',
  androidApkPath: '/downloads/mobile/android/v1.2.3/KeeCo-1.2.3-android.apk',
  iosTestFlightUrl: 'https://testflight.apple.com/join/Test1234',
  mobilePlatforms: ['android', 'ios']
};
const client = resolve('src/client');
const require = createRequire(join(client, 'package.json'));
const { createServer } = await import(require.resolve('vite'));
const output = resolve(process.argv[2] || '.local/unified-qr');
await mkdir(output, { recursive: true });
const fixture = await mkdtemp(resolve('.local/qr-fixture-'));
const report = {
  passed: false,
  cleaned: false,
  apiFixture: true,
  physicalCamera: false,
  checks: [],
  errors: []
};
let server, browser;
const hosts = [];
async function host(label) {
  const directory = join(fixture, `host-${hosts.length}`);
  await mkdir(join(directory, 'attachments'), { recursive: true });
  const db = await SqliteDatabase.open(join(directory, 'local.sqlite'));
  const key = randomBytes(32);
  const sealer = new SecretsAccessOutboundSealer(
    new SecretsAccess({
      state: async () => 'available',
      current: async () => ({ keyId: 'isolated-qr', key }),
      historical: async () => null
    })
  );
  const owners = await openSqliteLocalOwnerStore(db, {
    sessionTtlMs: 86400000,
    deviceName: label,
    sealer
  });
  const { token } = await owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated-qr' });
  const trust = await openSqlitePeerTrustStore(db, sealer);
  const service = new PeerConnectionsCore(nodePeerPlatform, trust, {
    addresses: () => [
      {
        interfaceName: 'isolated-loopback',
        address: '127.0.0.1',
        family: 'IPv4',
        cidr: '127.0.0.1/8',
        internal: false,
        discoveryAvailable: false
      }
    ]
  });
  const entry = {
    service,
    db,
    command: (action, body = {}) => service.command(token, action, body)
  };
  hosts.push(entry);
  await entry.command('prepare', { label });
  return entry;
}
try {
  const deviceId = newEntityId();
  const tls = await generatePeerCertificate(deviceId);
  const issuer = await host('办公电脑');
  const receiver = await host('扫码验收设备');
  const invitation = await issuer.command('invite');
  const peer = invitation.code;
  const metadata = JSON.parse(Buffer.from(peer, 'base64url').toString());
  const samples = [
    { name: 'service', value: serviceConnectionCard(publisher.origin) },
    { name: 'device', value: invitation.qrCode },
    {
      name: 'device-card',
      value: deviceConnectionCard(invitation.qrCode, publisher.origin)
    },
    {
      name: 'remote-device',
      value: peerConnectionReference({
        endpoint: publisher.origin,
        fingerprint: tls.fingerprint,
        secret: metadata.secret,
        relay: {
          invitationId: metadata.invitationId,
          deviceId,
          ticket: randomBytes(32).toString('base64url')
        }
      })
    },
    {
      name: 'long-device',
      value: (await (await host('办公设备'.repeat(12))).command('invite')).qrCode
    }
  ];
  report.realIssuer = true;
  report.legacyBytes = Buffer.byteLength(peer);
  const swift = fileURLToPath(new URL('../lib/decode-qr.swift', import.meta.url));
  const decoder = join(fixture, 'decode');
  execFileSync('swiftc', [swift, '-o', decoder]);
  const entry = join(fixture, 'entry.tsx');
  await writeFile(
    entry,
    `
import React from 'react'; import {createRoot} from 'react-dom/client';
import {ComponentsProvider,App,QRCode,theme} from '@keeco/components/basic';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query'; import {MemoryRouter} from 'react-router-dom';
import {PeerConnectDialog} from '@keeco/plugins/connections/client/PeerConnectDialog';
import {WorkspaceApplicationMenu} from '${client}/app/workspace/WorkspaceApplicationMenu.tsx';
import '${client}/app/workspace/WorkspaceAccountMenu.css';
import {AccountConnectionCode} from '${client}/app/pages/AccountConnectionCode.tsx';
import {EnterpriseInviteDialog} from '@keeco/plugins/connections/client/EnterpriseInviteDialog';
import PlatformFeedback from '${client}/app/components/PlatformFeedback.tsx';
import {setupI18n} from '${client}/shared/i18n.ts'; import '@keeco/components/basic/reset.css';
await setupI18n('zh-CN');
const samples=${JSON.stringify(samples)};
function Fixture(){const [state,setState]=React.useState({view:'service',dark:false});window.showQR=setState;
const sample=samples.find(s=>s.name===state.view);
return <ComponentsProvider theme={{algorithm:state.dark?theme.darkAlgorithm:theme.defaultAlgorithm}}><App><MemoryRouter initialEntries={['/market']}><QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><main style={{padding:16,background:state.dark?'#171717':'#fff',minHeight:'100vh'}}>
{sample?<QRCode value={sample.value}/>:state.view==='peer'?<PeerConnectDialog name="办公电脑" remoteAvailable={false} onClose={()=>window.closedQR=true} onChanged={()=>{}}/>:state.view.startsWith('downloads-')?<div role="menu" className="keeco-sidebar-popup-menu" style={{position:'absolute',left:16,bottom:16}}><WorkspaceApplicationMenu key={state.view}/></div>:state.view==='account'?<AccountConnectionCode/>:state.view==='enterprise'?<EnterpriseInviteDialog open onCancel={()=>{}}/>:state.view==='feedback'?<PlatformFeedback variant="host" open/>:<QRCode value={'x'.repeat(2332)}/>}
</main></QueryClientProvider></MemoryRouter></App></ComponentsProvider>};createRoot(document.getElementById('root')).render(<Fixture/>);
`
  );
  const html = `<html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}</style></head><body><div id="root"></div><script type="module" src="/@fs/${entry}"></script></body></html>`;
  const apiConfig = join(fixture, 'api.yaml');
  await writeFile(apiConfig, 'server:\n  host: 127.0.0.1\n  port: 4312\n');
  process.env.KEECO_DEV_API_CONFIG = apiConfig;
  server = await createServer({
    configFile: resolve('src/client/vite.config.ts'),
    root: client,
    cacheDir: join(fixture, 'cache'),
    plugins: [
      {
        name: 'qr-fixture',
        configureServer(vite) {
          vite.middlewares.use('/__qr', async (_req, res) => {
            res.setHeader('Content-Type', 'text/html');
            res.end(await vite.transformIndexHtml('/__qr', html));
          });
        }
      }
    ],
    server: {
      host: '127.0.0.1',
      port: 5317,
      strictPort: false,
      https: { cert: tls.certificate, key: tls.privateKey },
      watch: null
    }
  });
  await server.listen();
  const origin = server.resolvedUrls.local[0].replace(/\/$/, '');
  browser = await chromium.launch();
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    deviceScaleFactor: 2,
    permissions: ['clipboard-read', 'clipboard-write']
  });
  const page = await context.newPage();
  page.on('pageerror', (e) => report.errors.push(e.message));
  const accountValue = accountConnectionCard(
    publisher.origin,
    'pair_' + randomBytes(32).toString('base64url')
  );
  let displayedPeerCode;
  const enterpriseCode = randomBytes(24).toString('hex');
  const calls = [];
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.href === desktopCatalogUrl(publisher)) {
      return route.fulfill({
        json: { schemaVersion: 1, downloads: [] },
        headers: { 'Access-Control-Allow-Origin': origin }
      });
    }
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith('/api/')) {
      calls.push(url.pathname);
      let data = {};
      if (url.pathname === '/api/public/v1/download-publisher') data = { publisher };
      if (url.pathname.includes('/lan/')) {
        const action = url.pathname.split('/').at(-1);
        data = await issuer.command(action, route.request().postDataJSON() ?? {});
        if (action === 'invite') displayedPeerCode = data.qrCode;
      }
      if (url.pathname.endsWith('/account/device-access'))
        data = {
          authorizationCode: 'legacy-must-not-be-displayed',
          qrCode: accountValue,
          invitationId: newEntityId(),
          expiresAt: invitation.expiresAt,
          accountId: newEntityId(),
          displayName: '二维码验收'
        };
      if (url.pathname.includes('/device-access/invitations/')) data = { state: 'pending' };
      if (url.pathname.endsWith('/enterprise-codes'))
        data = { id: newEntityId(), code: enterpriseCode, expiresAt: invitation.expiresAt };
      return route.fulfill({ json: data });
    }
    return route.continue();
  });
  await page.goto(`${origin}/__qr`);
  await page.locator('.keeco-qr').waitFor({ timeout: 180_000 });
  await page.waitForLoadState('networkidle');
  await page.locator('.keeco-qr').waitFor();
  assert.equal(new URL(page.url()).origin, origin);
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 1000 });
    for (const dark of [false, true]) {
      for (const view of [
        ...samples.map((s) => s.name),
        'peer',
        'downloads-android',
        'downloads-ios',
        'account',
        'enterprise',
        'feedback'
      ]) {
        await page.evaluate(({ view, dark }) => window.showQR({ view, dark }), { view, dark });
        if (view === 'account')
          await page.getByRole('button', { name: '扫码连接其他设备', exact: true }).click();
        const mobile =
          view === 'downloads-android' ? 'Android' : view === 'downloads-ios' ? 'iOS' : null;
        const installer =
          mobile === 'Android'
            ? publisher.origin + publisher.androidApkPath
            : publisher.iosTestFlightUrl;
        if (mobile) {
          await page.getByRole('menuitem', { name: '应用程序', exact: true }).click();
          await page.getByRole('menuitem', { name: mobile, exact: true }).click();
          const link = page.getByRole('menuitem', { name: `${mobile} 下载二维码`, exact: true });
          assert.equal(await link.getAttribute('href'), installer);
        }
        await page.locator('.keeco-qr').first().waitFor();
        const expected =
          view === 'peer'
            ? [displayedPeerCode]
            : mobile
              ? [installer]
              : view === 'account'
                ? [accountValue]
                : view === 'enterprise'
                  ? [`${origin}/device/authorize#enterprise=${enterpriseCode}`]
                  : view === 'feedback'
                    ? [`${origin}/market`]
                    : [samples.find((s) => s.name === view).value];
        await page.waitForFunction(
          (count) => document.querySelectorAll('.keeco-qr').length === count,
          expected.length
        );
        await page.waitForFunction(
          () => !document.querySelector('[class*=zoom-enter], [class*=zoom-appear]')
        );
        const codes = page.locator('.keeco-qr');
        for (let i = 0; i < expected.length; i++) {
          const qr = codes.nth(i);
          assert.equal(await qr.locator('svg image').count(), 1);
          const style = await qr.evaluate((e) => ({
            border: getComputedStyle(e).borderWidth,
            bg: getComputedStyle(e).backgroundColor,
            width: e.getBoundingClientRect().width,
            height: e.getBoundingClientRect().height,
            modules: Number(e.querySelector('svg').getAttribute('viewBox').split(' ')[2]) - 8
          }));
          assert.ok(style.modules <= 65, `dense QR ${view}: ${style.modules}`);
          assert.equal(style.border, '0px');
          assert.equal(style.bg, 'rgb(255, 255, 255)');
          assert.ok(Math.abs(style.width - style.height) < 1);
          const path = join(output, `${view}-${width}-${dark ? 'dark' : 'light'}-${i}.png`);
          await qr.screenshot({ path, animations: 'disabled' });
          const decoded = JSON.parse(execFileSync(decoder, [path], { encoding: 'utf8' }));
          assert.deepEqual(decoded, [expected[i]], `decode ${view} ${width} ${dark}`);
          if (view === 'device' && width === 1440 && !dark) {
            const preview = await receiver.command('preview', { code: decoded[0] });
            assert.equal(preview.label, '办公电脑');
            const joined = await receiver.command('join', { code: decoded[0] });
            await issuer.command('decide', { pairingId: joined.pairingId, approve: true });
            await receiver.command('sync', { pairingId: joined.pairingId });
            const state = await receiver.command('status');
            assert.equal(state.pairs[0].state, 'paired');
            assert.deepEqual(state.pairs[0].grants, []);
            report.decodedPairing = true;
          }
          report.checks.push({
            view,
            width,
            dark,
            bytes: Buffer.byteLength(expected[i]),
            modules: style.modules,
            decoded: true
          });
        }
        assert.ok(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          `overflow ${view} ${width}`
        );
        await page.screenshot({
          path: join(output, `${view}-${width}-${dark ? 'dark' : 'light'}-page.png`),
          animations: 'disabled'
        });
        if (view === 'peer' || view === 'account') {
          await page.getByRole('button', { name: '复制连接码', exact: true }).click();
          assert.equal(await page.evaluate(() => navigator.clipboard.readText()), expected[0]);
        }
        if (view === 'peer') {
          await page.getByRole('button', { name: '撤销连接码', exact: true }).click();
          await page.getByRole('button', { name: '生成连接码', exact: true }).waitFor();
          assert.equal(await page.locator('.keeco-qr').count(), 0);
          assert.ok(calls.some((p) => p.endsWith('/cancel-invite')));
        }
        // Unmount each form so the next theme/viewport starts a fresh lifecycle.
        await page.evaluate(() => window.showQR({ view: 'service', dark: false }));
        await page.locator('.keeco-qr').waitFor();
      }
    }
  }
  await page.evaluate(() => window.showQR({ view: 'overflow', dark: false }));
  await page.getByText('内容过长，无法生成二维码，请复制后粘贴。').waitFor();
  await page.getByRole('button', { name: '复制', exact: true }).focus();
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'x'.repeat(2332));
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.errors.push(error.stack || String(error));
  process.exitCode = 1;
} finally {
  await browser?.close();
  await server?.close();
  for (const host of hosts.reverse()) {
    await host.service.close();
    await host.db.close();
  }
  await rm(fixture, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
}
