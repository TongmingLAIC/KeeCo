/* global window, document, innerWidth */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createRequire } from 'node:module';
import { chromium } from 'playwright';

// Exercise the shared timeline with isolated in-memory projections and no business API.
const client = resolve('src/client');
const require = createRequire(join(client, 'package.json'));
const { createServer } = await import(require.resolve('vite'));
const output = resolve('.local/session-plan-ui');
await mkdir(output, { recursive: true });
const fixture = await mkdtemp(resolve('.local/session-plan-fixture-'));
// The daily development YAML names a personal data root, which makes the dev server inject a
// script sending every page back to its own gateway origin. This fixture server stands alone.
const apiConfig = join(fixture, 'api.yaml');
await writeFile(apiConfig, 'server:\n  host: 127.0.0.1\n  port: 4312\n');
process.env.KEECO_DEV_API_CONFIG = apiConfig;
const report = { passed: false, cleaned: false, checks: [], errors: [] };
let server, browser;
try {
  const entry = join(fixture, 'entry.tsx');
  await writeFile(
    entry,
    `
import React, {useState} from 'react';
import {createRoot} from 'react-dom/client';
import {setupI18n} from '${client}/shared/i18n.ts';
import {projectSessionProcess} from '@keeco/session/process-projection';
import SessionTimeline from '${client}/app/session/SessionTimeline.tsx';
import {initialSessionViewState} from '${client}/app/session/sessionReducer.ts';
import '@keeco/components/basic/reset.css';
import '${client}/app/styles.css';
import '${client}/app/session/session.css';
await setupI18n('zh-CN');
// The host service attaches each item's process; the projection package is what the unit tests use.
const item=(itemId,kind,payload)=>({itemId,kind,payload,sessionId:'fixture',parentItemId:null,revision:1,throughCursor:'fixture',audience:'members',get process(){return projectSessionProcess(this);}});
const oldPlan=item('old-plan','plan',{runId:'first',answeringInputSeq:1,steps:[{text:'读取目录',status:'completed'},{text:'澄清主题',status:'in_progress'}]});
const newPlan=item('new-plan','plan',{runId:'continued',answeringInputSeq:2,steps:[{text:'读取目录',status:'completed'},{text:'澄清主题',status:'completed'},{text:'执行测试',status:'in_progress'}]});
function App(){
 const [phase,setPhase]=useState('updated');
 window.__setPhase=setPhase;
 const items=[oldPlan,item('end:first','notice',{runId:'first',answeringInputSeq:1,lastEventType:'run.settled',status:'succeeded'}),
 item('answer','user_message',{origin:'question-answer',inputSeq:2,responseMode:'continue',continuationRunId:'first'}),
 item('call','call',{runId:'continued',answeringInputSeq:2,tool:'web.search',status:phase==='settled'?'succeeded':'running'})];
 if(phase!=='before') items.push(newPlan);
 if(phase==='settled') items.push(item('end:continued','notice',{runId:'continued',answeringInputSeq:2,lastEventType:'run.settled',status:'succeeded'}));
 const state={...initialSessionViewState,items:Object.fromEntries(items.map(i=>[i.itemId,i])),itemOrder:items.map(i=>i.itemId)};
 return <main className="sess-root" style={{height:'100vh',maxWidth:900,margin:'auto'}}><SessionTimeline state={state} draft={false} onSurfaceApplied={()=>{}}/></main>;
}
// The entry is re-evaluated while the dev server optimizes; keep one root per document.
const container=document.getElementById('root');
const root=window.__planRoot??=createRoot(container);
root.render(<App/>);
`
  );
  const html = `<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}*{box-sizing:border-box}</style></head><body><div id="root"></div><script type="module" src="/@fs/${entry}"></script></body></html>`;
  server = await createServer({
    configFile: resolve('src/client/vite.config.ts'),
    root: client,
    cacheDir: join(fixture, 'cache'),
    plugins: [
      {
        name: 'session-plan-fixture',
        configureServer(vite) {
          vite.middlewares.use('/__plan', async (_req, res) => {
            res.setHeader('Content-Type', 'text/html');
            res.end(await vite.transformIndexHtml('/__plan', html));
          });
        }
      }
    ],
    server: {
      host: '127.0.0.1',
      port: 25841,
      strictPort: true,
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
    await context.route('**/*', (route) => {
      const url = new URL(route.request().url());
      return url.origin !== origin || url.pathname.startsWith('/api/')
        ? route.abort()
        : route.continue();
    });
    await page.goto(`${origin}/__plan`);
    const plan = page.getByRole('region', { name: '计划', exact: true });
    // A fresh cache directory pre-bundles dependencies before the first paint.
    await plan.waitFor({ timeout: 180_000 });
    // The optimizer may then reload the document once; continue from the settled page.
    await page.waitForLoadState('networkidle');
    await plan.waitFor();
    assert.equal(await plan.count(), 1);
    assert.match(await plan.textContent(), /2\/3/);
    await page.evaluate(() => window.__setPhase('before'));
    await page.waitForFunction(() =>
      document.querySelector('.sess-plan-summary')?.textContent?.includes('1/2')
    );
    assert.equal(await plan.count(), 1);
    await page.evaluate(() => window.__setPhase('updated'));
    await page.waitForFunction(() =>
      document.querySelector('.sess-plan-summary')?.textContent?.includes('2/3')
    );
    assert.equal(await plan.count(), 1);
    assert.equal(await plan.getAttribute('data-live'), 'true');
    await page.screenshot({ path: join(output, `plan-${width}.png`) });
    await page.reload();
    await plan.waitFor();
    assert.equal(await plan.count(), 1);
    assert.match(await plan.textContent(), /2\/3/);
    await page.evaluate(() => window.__setPhase('settled'));
    // The fold is named after what is known: the outcome, the duration, or simply the work.
    const toggle = page.getByRole('button', { name: /处理过程|工作过程|用时/ });
    await toggle.waitFor();
    await toggle.focus();
    if ((await toggle.getAttribute('aria-expanded')) === 'false')
      await page.keyboard.press('Enter');
    await plan.waitFor();
    assert.equal(await plan.count(), 1);
    assert.match(await plan.textContent(), /2\/3/);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true
    );
    report.checks.push(
      `${width}px: continuation update, reload, settled process and keyboard access`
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
