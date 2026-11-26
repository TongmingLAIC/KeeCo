/* global window, document, getComputedStyle */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import Fastify from 'fastify';
import { ConnectionsService } from '@keeco/connections';
import { createRepositoryHostingConnector } from '@keeco/repository-hosting';
import { InMemoryCredentialStore } from '@keeco/credentials';
import { newEntityId } from '@keeco/ids';
import { registerConnectorRoutes } from '../../apps/api/dist/connectors.js';

// Real routes, connection service and UI. Synthetic provider and in-memory credential store;
// no daily database, host configuration, real account credential or browser cookies.
const require = createRequire(resolve('src/client/package.json'));
const { createServer } = await import(require.resolve('vite'));
const { default: react } = await import(require.resolve('@vitejs/plugin-react'));
const output = resolve('.local/repository-web-authorization');
await mkdir(output, { recursive: true });
const fixture = await mkdtemp(resolve('.local/repository-oauth-ui-'));
const client = resolve('src/client');
const report = {
  passed: false,
  cleaned: false,
  checks: [],
  errors: [],
  limits: [
    'Provider consent and token exchange are fixtures; app registration and real platform consent remain unverified.'
  ]
};
let api, vite, browser, currentPage;
try {
  const actor = { tenantId: newEntityId(), userId: newEntityId() },
    accountId = newEntityId();
  const connections = new ConnectionsService({
    store: new InMemoryCredentialStore(),
    resolveAccountId: async () => accountId
  });
  const exchange = async (_provider, _config, code) =>
    code === 'other-account' ? 'other-platform-token' : 'fixture-platform-token';
  for (const provider of ['github', 'gitee'])
    connections.registerAdapter(
      createRepositoryHostingConnector(provider, {
        transport: {
          get: async ({ url, token }) => {
            const path = new URL(url).pathname.replace('/api/v5', '');
            if (path === '/user')
              return {
                status: 200,
                json: { id: token === 'other-platform-token' ? 2 : 1, login: provider + '-user' }
              };
            if (path === '/user/repos')
              return {
                status: 200,
                json: [
                  {
                    id: 12,
                    name: 'demo',
                    path: 'demo',
                    owner: { login: provider + '-user' },
                    private: true,
                    default_branch: 'main'
                  }
                ]
              };
            if (path.endsWith('/branches'))
              return { status: 200, json: [{ name: 'main', commit: { sha: 'a'.repeat(40) } }] };
            return { status: 404 };
          }
        }
      })
    );
  const configs = Object.fromEntries(
    ['github', 'gitee'].map((provider) => [
      provider,
      { clientId: 'fixture-app', clientSecret: 'fixture-secret', redirectUri: '' }
    ])
  );
  api = Fastify();
  registerConnectorRoutes(api, {
    connections,
    resolveActor: () => actor,
    repositoryOAuth: { configs, exchange }
  });
  api.get('/api/v1/repository-clones', async () => ({ clones: [] }));
  const apiOrigin = await api.listen({ host: '127.0.0.1', port: 0 });
  for (const provider of ['github', 'gitee'])
    configs[provider].redirectUri = `${apiOrigin}/integrations/connections/${provider}/callback`;
  const entry = join(fixture, 'entry.tsx');
  await writeFile(
    entry,
    `
import React,{useState} from 'react';import {createRoot} from 'react-dom/client';import {MemoryRouter} from 'react-router-dom';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';import {setupI18n} from '${client}/shared/i18n.ts';
import {ConnectServiceForm} from '@keeco/plugins/connections/client/ConnectServiceForm';import {RepositoryBrowserDialog} from '@keeco/plugins/projects/client/RepositoryBrowserDialog';
await setupI18n('zh-CN');
function App(){const [connected,setConnected]=useState(false);return connected?<RepositoryBrowserDialog open onClose={()=>setConnected(false)}/>:<main style={{maxWidth:560,margin:'24px auto',padding:16}}><ConnectServiceForm initialProvider={new URLSearchParams(location.search).get('provider')} onConnected={connection=>{window.__connection=connection;setConnected(true)}}/></main>}
createRoot(document.getElementById('root')).render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><MemoryRouter><App/></MemoryRouter></QueryClientProvider>);`
  );
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;font-family:system-ui}*{box-sizing:border-box}</style></head><body><div id="root"></div><script type="module" src="/@fs/${entry}"></script></body></html>`;
  vite = await createServer({
    configFile: false,
    root: client,
    cacheDir: join(fixture, 'cache'),
    plugins: [
      react(),
      {
        name: 'repository-oauth-fixture',
        configureServer(server) {
          server.middlewares.use('/__repository', async (_req, res) => {
            res.setHeader('content-type', 'text/html');
            res.end(await server.transformIndexHtml('/__repository', html));
          });
        }
      }
    ],
    optimizeDeps: {
      entries: [entry],
      include: [
        'antd',
        '@ant-design/icons',
        '@noble/hashes/sha2.js',
        '@noble/hashes/utils.js',
        'i18next',
        'react-i18next',
        'lucide-react',
        'web-vitals',
        'zod-a2ui',
        'zod'
      ]
    },
    resolve: {
      dedupe: ['react', 'react-dom'],
      alias: [
        { find: /^@keeco\/components\/(.+)$/, replacement: `${client}/components/$1` },
        ...[
          'api',
          'auth',
          'branding',
          'domain',
          'hooks',
          'sandbox',
          'shell',
          'telemetry',
          'theme'
        ].map((name) => ({
          find: new RegExp(`^@keeco/shared/${name}$`),
          replacement: `${client}/shared/${name}/index.ts`
        })),
        {
          find: '@keeco/shared/branding/provider',
          replacement: `${client}/shared/branding/provider/index.ts`
        },
        { find: /^@keeco\/shared\/(.+)$/, replacement: `${client}/shared/$1` }
      ]
    },
    server: {
      host: '127.0.0.1',
      port: 0,
      watch: null,
      fs: { allow: [resolve('.')] },
      proxy: {
        '/api': {
          target: apiOrigin,
          changeOrigin: true,
          configure(proxy) {
            proxy.on('proxyReq', (request) => request.setHeader('origin', apiOrigin));
          }
        }
      }
    }
  });
  await vite.listen();
  const origin = vite.resolvedUrls.local[0].replace(/\/$/, '');
  browser = await chromium.launch({ headless: true });
  for (const width of [1280, 390])
    for (const provider of ['github', 'gitee']) {
      // Isolated account records are reset between scenarios without affecting a real account.
      for (const row of await connections.listServices(actor.tenantId, actor.userId))
        if (row.status !== 'revoked')
          await connections.disconnect(actor.tenantId, actor.userId, row.connectionId);
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      await context.route('**/*', async (route) => {
        const url = new URL(route.request().url());
        if (url.origin === origin || url.origin === apiOrigin) {
          await route.continue();
          return;
        }
        if (['github.com', 'gitee.com'].includes(url.hostname)) {
          const callback = new URL(url.searchParams.get('redirect_uri'));
          callback.searchParams.set('state', url.searchParams.get('state'));
          callback.searchParams.set('code', 'approved');
          const other = new URL(callback);
          other.searchParams.set('code', 'other-account');
          await route.fulfill({
            contentType: 'text/html; charset=utf-8',
            body: `<h1>隔离平台授权页</h1><a href="${callback.href.replaceAll('&', '&amp;')}">同意授权</a><a href="${other.href.replaceAll('&', '&amp;')}">使用其他账号</a>`
          });
          return;
        }
        report.errors.push(`Unexpected external request: ${url.origin}`);
        await route.abort();
      });
      const page = await context.newPage();
      currentPage = page;
      page.on('pageerror', (error) => report.errors.push(error.message));
      await page.goto(`${origin}/__repository?provider=${provider}`);
      const name = provider === 'github' ? 'GitHub' : 'Gitee';
      const connect = page.getByRole('button', { name: `连接 ${name}`, exact: true });
      await connect.waitFor();
      assert.equal(await page.getByLabel('访问令牌', { exact: true }).count(), 0);
      assert.equal(await page.getByLabel('账号名称', { exact: true }).count(), 0);
      await page.screenshot({
        path: join(output, `${provider}-${width}-consent.png`),
        fullPage: true
      });
      async function open(button) {
        const popupPromise = context.waitForEvent('page');
        await button.focus();
        await page.keyboard.press('Enter');
        const popup = await popupPromise;
        await popup.getByRole('link', { name: '同意授权', exact: true }).waitFor();
        return popup;
      }
      const cancelled = await open(connect);
      await page.getByRole('button', { name: '取消授权' }).click();
      await connect.waitFor();
      await cancelled.getByRole('link', { name: '同意授权', exact: true }).click();
      await cancelled.getByRole('heading', { name: '授权未完成' }).waitFor();
      await cancelled.close();
      assert.equal(
        (await connections.listServices(actor.tenantId, actor.userId)).filter(
          (row) => row.status === 'active'
        ).length,
        0
      );
      const popup = await open(connect);
      await popup.getByRole('link', { name: '同意授权', exact: true }).click();
      await popup.getByRole('heading', { name: '平台授权已确认' }).waitFor();
      await page.getByText(`${provider}-user/demo`, { exact: true }).waitFor();
      const initial = await page.evaluate(() => window.__connection);
      assert.equal(initial.connectorId, provider);
      assert.deepEqual(initial.grantedOperations, ['repositories', 'repository', 'branches']);
      assert.equal(JSON.stringify(initial).includes('platform-token'), false);
      await page.waitForFunction(() =>
        [...document.querySelectorAll('.ant-modal')].every(
          (el) => Number(getComputedStyle(el).opacity) === 1
        )
      );
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        true
      );
      await page.screenshot({
        path: join(output, `${provider}-${width}-repositories.png`),
        fullPage: true
      });
      await popup.close();
      await page.getByRole('button', { name: '重新授权', exact: true }).click();
      const renew = page.getByRole('button', { name: `重新授权 ${name}`, exact: true });
      await renew.waitFor();
      const wrong = await open(renew);
      await wrong.getByRole('link', { name: '使用其他账号' }).click();
      await page.getByRole('alert').filter({ hasText: '账号与原连接不一致' }).waitFor();
      const retained = (await connections.listServices(actor.tenantId, actor.userId)).find(
        (row) => row.connectionId === initial.connectionId
      );
      assert.equal(retained.status, 'active');
      await wrong.close();
      const right = await open(renew);
      await right.getByRole('link', { name: '同意授权', exact: true }).click();
      await page.getByText(`${provider}-user/demo`, { exact: true }).waitFor();
      const active = (await connections.listServices(actor.tenantId, actor.userId)).filter(
        (row) => row.status === 'active'
      );
      assert.equal(active.length, 1);
      assert.equal(active[0].connectionId, initial.connectionId);
      report.checks.push(
        `${provider} ${width}px: keyboard consent, cancellation/replay, credential-store boundary, repository browsing, wrong-account refusal and same-connection reauthorization`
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
    report.pages = await Promise.all(
      currentPage
        .context()
        .pages()
        .map(async (page) => ({ url: page.url(), text: await page.locator('body').innerText() }))
    );
  }
  process.exitCode = 1;
} finally {
  await browser?.close();
  await vite?.close();
  await api?.close();
  await rm(fixture, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}
