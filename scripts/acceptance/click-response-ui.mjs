/* global window, document, innerWidth */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createRequire } from 'node:module';
import { chromium } from 'playwright';

// Shared production request/query/menu/guard components; faults are isolated
// browser fixtures. No daily database, cookies, attachments or credentials.
const client = resolve('src/client');
const require = createRequire(join(client, 'package.json'));
const { createServer } = await import(require.resolve('vite'));
const output = resolve('.local/click-response-ui');
await mkdir(output, { recursive: true });
const fixture = await mkdtemp(resolve('.local/click-response-fixture-'));
const report = { passed: false, cleaned: false, checks: [], errors: [], databaseAccess: false };
let server, browser;
try {
  const entry = join(fixture, 'entry.tsx');
  await writeFile(
    entry,
    `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {createMemoryRouter, RouterProvider, Outlet, useLocation, Link} from 'react-router-dom';
import {QueryClientProvider,useQuery} from '@tanstack/react-query';
import {queryClient} from '${client}/app/queryClient.ts';
import {apiGet} from '${client}/shared/api/client.ts';
import {AuthContext} from '${client}/shared/auth/AuthContext.tsx';
import {WorkspaceAccountMenu} from '${client}/app/workspace/WorkspaceAccountMenu.tsx';
import {DocumentNavigationGuard} from '@keeco/components/advanced/DocumentNavigationGuard';
import {App,Button} from '@keeco/components/basic';
import {setupI18n} from '${client}/shared/i18n.ts';
import '@keeco/components/basic/reset.css';
await setupI18n('zh-CN');
window.__failSave=true;
window.__reads=0;
function Data(){
 const query=useQuery({queryKey:['click-response'],queryFn:()=>{window.__reads++;return apiGet('/api/v1/click-response-fixture');}});
 return <section aria-label="数据读取">{query.isFetching&&<p role="status">正在读取…</p>}
 {query.isError&&<p role="alert">{query.error.message}</p>}
 {query.isError&&<Button onClick={()=>query.refetch()}>重试</Button>}
 {query.data&&<p>读取完成</p>}</section>;
}
function Editor(){return <>
 <textarea aria-label="文档草稿" defaultValue="保留未完成的修改"/>
 <DocumentNavigationGuard active canLeave={()=>true} flush={async()=>{
   await new Promise(resolve=>setTimeout(resolve,500));
   if(window.__failSave)throw new Error('isolated save failure');
 }}/><Data/>
 </>;}
function Shell(){return <main style={{padding:24,maxWidth:700}}><WorkspaceAccountMenu/>
 <output aria-label="当前页面">{useLocation().pathname}</output><Outlet/></main>;}
const router=createMemoryRouter([{element:<Shell/>,children:[
 {path:'/settings',element:<Editor/>},
 {path:'/profile',element:<><p>账号页面</p><Link to="/settings">返回设置</Link></>}
]}],{initialEntries:['/settings']});
createRoot(document.getElementById('root')).render(<App><QueryClientProvider client={queryClient}>
 <AuthContext.Provider value={{status:'authenticated',user:{name:'验收用户',unavailableFeatures:['notifications']},logout:()=>{}}}>
 <RouterProvider router={router}/></AuthContext.Provider></QueryClientProvider></App>);
`
  );
  const html = `<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}textarea{display:block;width:100%;box-sizing:border-box;margin-top:20px}output{display:block}</style></head><body><div id="root"></div><script type="module" src="/@fs/${entry}"></script></body></html>`;
  server = await createServer({
    configFile: resolve('src/client/vite.config.ts'),
    root: client,
    cacheDir: join(fixture, 'cache'),
    plugins: [
      {
        name: 'click-response-fixture',
        configureServer(vite) {
          vite.middlewares.use('/__click_response', async (_req, res) => {
            res.setHeader('Content-Type', 'text/html');
            res.end(await vite.transformIndexHtml('/__click_response', html));
          });
        }
      }
    ],
    server: {
      host: '127.0.0.1',
      port: 0,
      strictPort: false,
      watch: null,
      fs: { allow: [resolve('.')] }
    }
  });
  await server.listen();
  const origin = server.resolvedUrls.local[0].replace(/\/$/, '');
  browser = await chromium.launch();
  for (const width of [1280, 390, 320]) {
    const context = await browser.newContext({ viewport: { width, height: 844 } });
    const page = await context.newPage();
    page.on('pageerror', (error) => report.errors.push(error.message));
    let healthy = false;
    await context.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/api/v1/click-response-fixture') {
        if (healthy) return route.fulfill({ json: { ok: true } });
        return; // No headers: the read must terminate itself at its deadline.
      }
      if (url.pathname.startsWith('/api/')) return route.abort();
      return route.continue();
    });
    await page.clock.install();
    await page.goto(`${origin}/__click_response`);
    await page.getByText('正在读取…', { exact: true }).waitFor();
    await page.clock.runFor(30050);
    await page.getByText('读取超时，请重试', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.__reads), 1);
    assert.equal(
      await page.getByRole('textbox', { name: '文档草稿' }).inputValue(),
      '保留未完成的修改'
    );
    healthy = true;
    const retry = page.getByRole('button', { name: '重试', exact: true });
    await retry.focus();
    await page.keyboard.press('Enter');
    await page.getByText('读取完成', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.__reads), 2);
    const trigger = page.getByRole('button', { name: '账户菜单', exact: true });
    await trigger.click();
    await page.clock.runFor(400);
    await page.getByRole('menuitem', { name: '设置', exact: true }).click();
    await page.clock.runFor(400);
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
    await trigger.click();
    await page.clock.runFor(400);
    await page.getByRole('menuitem', { name: /验收用户/ }).click();
    await page.getByText('正在保存，完成后将切换页面…', { exact: true }).waitFor();
    await page.clock.runFor(600);
    await page.getByText('未能完成页面切换，当前内容已保留，请重试。', { exact: true }).waitFor();
    await page.clock.runFor(500);
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
    assert.equal(await page.getByLabel('当前页面').textContent(), '/settings');
    assert.equal(
      await page.getByRole('textbox', { name: '文档草稿' }).inputValue(),
      '保留未完成的修改'
    );
    await page.screenshot({ path: join(output, `failure-${width}.png`) });
    await page.evaluate(() => {
      window.__failSave = false;
    });
    await trigger.focus();
    await page.keyboard.press('ArrowDown');
    await page.clock.runFor(400);
    await page.getByRole('menuitem', { name: /验收用户/ }).focus();
    await page.keyboard.press('Enter');
    await page.clock.runFor(600);
    await page.getByText('账号页面', { exact: true }).waitFor();
    assert.equal(await page.getByLabel('当前页面').textContent(), '/profile');
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true
    );
    report.checks.push(
      `${width}px: stalled read timeout, keyboard retry, same-page menu closure, save failure feedback, draft retention, keyboard navigation recovery`
    );
    await context.close();
  }
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.errors.push(String(error));
  process.exitCode = 1;
} finally {
  await browser?.close();
  await server?.close();
  await rm(fixture, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}
