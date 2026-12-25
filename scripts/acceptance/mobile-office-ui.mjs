/* global document, innerWidth -- browser assertions. */
// Presentation-only fixture of the native ABI; no model or business database.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolve, join, basename } from 'node:path';
import { chromium } from 'playwright';
const evidence = resolve('.local/mobile-office-ui');
const entry = await mkdtemp(resolve('src/client/.mobile-office-ui-'));
await mkdir(evidence, { recursive: true });
const report = { passed: false, cleaned: false, presentationOnly: true, checks: [], errors: [] };
let browser;
try {
  await writeFile(
    join(entry, 'index.html'),
    '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="./entry.tsx"></script></body></html>'
  );
  await writeFile(
    join(entry, 'entry.tsx'),
    `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { ComponentsProvider } from '@keeco/components/basic';
import { OfficeReadOnlyPreview } from '@keeco/plugins/documents/client/OfficeReadOnlyPreview';
import { EditorDraftScope } from '@keeco/shared/pluginUI/editorDraftStorage';
import { setupI18n } from '../shared/domain/i18n';
import '@keeco/components/basic/reset.css';
import '@keeco/components/basic/foundations.css';
import '../app/styles.css';
setupI18n();
const id='0192abba-0000-7000-8000-000000000001';
window.__actions=[];
window.__keecoNativeBridge={request:async ({key,operation,payload})=>{
 let result;
 if(operation==='host.describe') result={protocol:{major:1,minor:18},platformLabel:'ios',capabilities:{verified_mobile_runtime:true,private_files:true,local_sqlite:true,os_secure_storage:true}};
 else if(operation==='office.read') result=payload.operation==='export'?{documentId:id,version:1,attachmentId:id}:{documentId:id,version:1,digest:'a'.repeat(64),format:'docx',result:{inspect:{blocks:Array.from({length:45},(_,i)=>({blockId:'p'+i,type:'paragraph',text:'项目进展 '+(i+1)+'：本周已完成需求核对、文件交付与复核。'}))}}};
 else if(operation==='device.describe') result={actions:['file.export','file.share']};
 else if(operation==='device.start'){window.__actions.push(payload.action);result={id};}
 else if(operation==='device.poll') result={status:'opened'};
 else if(operation==='device.cancel') result={cancelled:true};
 else throw new Error('unexpected fixture operation: '+operation);
 return {kind:'result',protocol:{major:1,minor:18},key,result};
}};
createRoot(document.getElementById('root')).render(<ComponentsProvider><EditorDraftScope.Provider value="office-ui-acceptance"><main style={{height:'100dvh'}}><OfficeReadOnlyPreview allowDelivery name="项目进展.docx" documentId={id}/></main></EditorDraftScope.Provider></ComponentsProvider>);
`
  );
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await context.route('**/api/**', (route) =>
    new URL(route.request().url()).pathname.startsWith('/api/') ? route.abort() : route.continue()
  );
  const page = await context.newPage();
  page.on('pageerror', (error) => report.errors.push(error.message));
  page.on('console', (event) => {
    if (event.type() === 'error') report.errors.push(event.text());
  });
  page.on('response', (response) => {
    if (response.status() >= 400) report.errors.push(response.status() + ' ' + response.url());
  });
  await page.goto('http://127.0.0.1:5173/' + basename(entry) + '/index.html');
  await page.getByText('项目进展 1：', { exact: false }).waitFor();
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await page.getByRole('button', { name: '转发文件' }).click();
    await page.waitForFunction(
      () =>
        !document.querySelector('[role="alert"]') &&
        !document.querySelector('button[disabled] [data-lucide="share-2"]')
    );
    assert.equal(await page.locator('textarea,[contenteditable="true"]').count(), 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: join(evidence, `word-${width}.png`), fullPage: true });
  }
  await page.getByRole('button', { name: '下一段' }).click();
  await page.getByText('项目进展 41：', { exact: false }).waitFor();
  await page.reload();
  await page.getByText('项目进展 41：', { exact: false }).waitFor();
  assert.equal(await page.getByText('项目进展 1：', { exact: false }).count(), 0);
  await page.getByRole('button', { name: '下载文件' }).click();
  await page.waitForFunction(() => globalThis.__actions.includes('file.export'));
  report.checks.push(
    '390/320px no page overflow or editing controls; system share action reachable; Word segment survives reload; export reachable'
  );
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.errors.push(error.message);
  const page = browser?.contexts()[0]?.pages()[0];
  if (page) {
    report.body = await page.locator('body').innerText();
    await page.screenshot({ path: join(evidence, 'failure.png') });
  }
  throw error;
} finally {
  await browser?.close();
  await rm(entry, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
}
