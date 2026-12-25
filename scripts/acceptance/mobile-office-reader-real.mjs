/* global document, innerWidth -- browser assertions. */
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { resolve, join, basename } from 'node:path';
import { chromium } from 'playwright';
import { createMobileNativeBridgeHost } from '../../apps/mobile/host/native-bridge-host.ts';

/** Live shared reader over the same isolated trusted host and real model documents.
 * This desktop browser has no native picker/share facility; never claim those actions. */
export async function acceptMobileOfficeReader({ invoke, engine, documents, evidence, report }) {
  const entry = await mkdtemp(resolve('src/client/.mobile-office-real-'));
  const requests = [];
  const errors = [];
  let browser;
  const operations = Object.fromEntries(
    [
      'office.read',
      'result.read',
      'result.release',
      'attachment.metadata',
      'attachment.read.open',
      'attachment.read',
      'attachment.read.close'
    ].map((operation) => [
      operation,
      async (request) => {
        requests.push({ operation, payload: request.payload });
        return JSON.parse(JSON.stringify(await invoke(operation, request.payload)));
      }
    ])
  );
  assert.equal(engine.state(), 'ready');
  const bridge = createMobileNativeBridgeHost({
    capabilities: {
      verified_mobile_runtime: engine.state() === 'ready',
      local_sqlite: true,
      private_files: true
    },
    platformLabel: 'isolated-browser',
    operations
  });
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
window.__keecoNativeBridge={request:request=>window.__liveOfficeRequest(request)};
const docs=${JSON.stringify(documents)};
const doc=docs.find(d=>d.format===new URLSearchParams(location.search).get('format'));
createRoot(document.getElementById('root')).render(<ComponentsProvider><EditorDraftScope.Provider value="isolated-real-office"><main style={{height:'100dvh'}}><OfficeReadOnlyPreview allowDelivery name={'KeeCo手机Office一期.'+doc.format} documentId={doc.documentId}/></main></EditorDraftScope.Provider></ComponentsProvider>);
`
    );
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    // No requests can fall through to daily business data.
    await context.route('**/api/**', (route) =>
      new URL(route.request().url()).pathname.startsWith('/api/') ? route.abort() : route.continue()
    );
    await context.exposeFunction('__liveOfficeRequest', (request) => bridge.handle(request));
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(error.message));
    for (const doc of documents) {
      await page.goto(
        'http://127.0.0.1:5173/' + basename(entry) + '/index.html?format=' + doc.format
      );
      if (doc.format === 'docx') await page.getByText('后台', { exact: false }).first().waitFor();
      if (doc.format === 'xlsx') await page.getByText('场景', { exact: true }).first().waitFor();
      if (doc.format === 'pptx') await page.locator('img').first().waitFor();
      for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: 844 });
        assert.equal(await page.locator('textarea,[contenteditable="true"]').count(), 0);
        assert.ok(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          doc.format + ' horizontal overflow'
        );
        assert.equal(await page.getByRole('alert').count(), 0);
        await page.screenshot({
          path: join(evidence, doc.format + '-' + width + '.png'),
          fullPage: true
        });
      }
      if (doc.format !== 'docx') {
        if (doc.format === 'xlsx') {
          await page.getByRole('combobox', { name: '选择页面或工作表' }).click();
          await page.getByText('设备实测', { exact: true }).last().click();
        } else {
          await page.getByRole('button', { name: '下一张幻灯片' }).click();
        }
        await page.reload();
        await page
          .getByText(doc.format === 'xlsx' ? '设备实测' : /^2 \/ /)
          .first()
          .waitFor();
        assert.equal(await page.getByRole('alert').count(), 0);
      }
    }
    assert.deepEqual(errors, []);
    report.checks.push(
      'live shared phone reader: actual generated DOCX/XLSX/PPTX at 390/320px, no editing or overflow; sheet/slide selection survives reload'
    );
  } catch (error) {
    const page = browser?.contexts()[0]?.pages()[0];
    if (page) {
      await page.screenshot({ path: join(evidence, 'reader-failure.png') });
      await writeFile(join(evidence, 'reader-failure.txt'), await page.locator('body').innerText());
    }
    throw error;
  } finally {
    await browser?.close();
    await rm(entry, { recursive: true, force: true });
    await writeFile(
      join(evidence, 'reader-requests.json'),
      JSON.stringify({ requests, errors }, null, 2)
    );
  }
}
