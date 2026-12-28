import { XlsxFormatEngine } from '../packages/office/src/xlsx-format.js';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { build } from 'esbuild';
import { chromium, type Browser } from 'playwright';
import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { resolve } from 'node:path';

let browser: Browser;
let server: Server;
let origin: string;

beforeAll(async () => {
  const bundle = await build({
    entryPoints: ['tests/fixtures/office-sheet-chart.tsx'],
    bundle: true,
    write: false,
    format: 'iife',
    jsx: 'automatic',
    loader: { '.css': 'empty', '.svg': 'dataurl', '.png': 'dataurl' },
    conditions: ['browser'],
    alias: {
      '@keeco/components': resolve('src/client/components'),
      '@keeco/shared': resolve('src/client/shared'),
      '@keeco/plugins/documents/client/api/office': resolve(
        'packages/plugins/src/modules/office/client/api/office.ts'
      )
    },
    define: {
      'process.env.NODE_ENV': '"production"',
      'import.meta.env': '{}',
      'import.meta.url': '"http://localhost/"'
    }
  });
  const editorCss = await readFile(
    'packages/plugins/src/modules/office/client/OfficeEditor.css',
    'utf8'
  );
  const suiteCss = await readFile(
    'packages/plugins/src/modules/office/client/OfficeSuite.css',
    'utf8'
  );
  const controlCss = await readFile(
    'packages/plugins/src/modules/office/client/styles/OfficeEditor.css',
    'utf8'
  );
  const engine = new XlsxFormatEngine();
  const filled = engine.apply(engine.create('图表', 'briefing').document, [
    {
      type: 'setRangeValues',
      sheetId: 's1',
      range: 'E11:F14',
      values: [
        ['Item', 'Value'],
        ['Apple', 10],
        ['Banana', 20],
        ['Orange', 15]
      ]
    }
  ]).document;
  let content = filled;
  let version = 1;
  const documentView = () => ({
    documentId: 'chart',
    version,
    digest: `chart-${version}`,
    format: 'xlsx',
    result: { inspect: engine.inspect(content).metadata }
  });
  const html = `<style>${controlCss}\n${editorCss.replace(/@import[^;]+;/g, '')}\n${suiteCss}\nhtml,body,#root{width:100%;height:100%;margin:0}.office-grid-editor{width:100%;height:100%}</style><div id="root"></div><script>window.sheetDocument=DOCUMENT_PLACEHOLDER;</script><script>${bundle.outputFiles[0]!.text}</script>`;
  server = createServer(async (request, response) => {
    if (request.url === '/command' && request.method === 'POST') {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const { commands } = JSON.parse(Buffer.concat(chunks).toString());
        content = engine.apply(content, commands).document;
        version++;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(documentView()));
      } catch (error) {
        response.writeHead(400);
        response.end(String(error));
      }
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(
      html.replace(
        'DOCUMENT_PLACEHOLDER',
        JSON.stringify(documentView()).replaceAll('<', '\\u003c')
      )
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test address');
  origin = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({ headless: true });
});

afterAll(async () => {
  await browser?.close();
  if (server)
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
});

test('renders a persisted E11:F14 chart beside the cells with visible chart pixels', async () => {
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(origin);
    const address = page.getByRole('textbox', { name: '跳转到单元格', exact: true });
    await address.fill('E11:F14');
    await address.press('Enter');
    await page.locator('[data-control="sheet-menu"]').click();
    await page.getByRole('menuitem', { name: '插入', exact: true }).click();
    await page.getByRole('menuitem', { name: '图表', exact: true }).click();
    await page.getByRole('menuitem', { name: '柱形图', exact: true }).click();
    const chart = page.getByRole('img', { name: 'Chart 1', exact: true });
    await chart.waitFor();
    await chart.evaluate(async (image: HTMLImageElement) => {
      await image.decode();
    });
    const pixels = await chart.evaluate((image: HTMLImageElement) => {
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(image, 0, 0);
      const rgba = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let colored = 0;
      for (let i = 0; i < rgba.length; i += 4) {
        if (
          rgba[i + 3]! > 128 &&
          Math.max(rgba[i]!, rgba[i + 1]!, rgba[i + 2]!) -
            Math.min(rgba[i]!, rgba[i + 1]!, rgba[i + 2]!) >
            35
        )
          colored++;
      }
      const bounds = image.getBoundingClientRect();
      return { colored, x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
    });
    expect(pixels.colored).toBeGreaterThan(1000);
    expect(pixels.width).toBe(560);
    expect(pixels.height).toBe(300);
    const anchor = await page.locator('[data-focus-cell="G11"]').boundingBox();
    expect(anchor).not.toBeNull();
    expect(Math.abs(pixels.x - anchor!.x)).toBeLessThan(3);
    expect(Math.abs(pixels.y - anchor!.y)).toBeLessThan(3);
    await page.locator('[data-control="sheet-menu"]').click();
    await page.getByRole('menuitem', { name: '视图', exact: true }).click();
    await page.getByRole('menuitem', { name: '显示比例', exact: true }).click();
    await page.getByRole('menuitem', { name: '50%', exact: true }).click();
    const scaled = await chart.boundingBox();
    expect(scaled?.width).toBe(280);
    expect(scaled?.height).toBe(150);
    const scaledAnchor = await page.locator('[data-focus-cell="G11"]').boundingBox();
    expect(Math.abs(scaled!.x - scaledAnchor!.x)).toBeLessThan(3);
    expect(Math.abs(scaled!.y - scaledAnchor!.y)).toBeLessThan(3);
    const start = (await chart.boundingBox())!;
    const savedMove = page.waitForResponse(
      (response) => response.url().endsWith('/command') && response.request().method() === 'POST'
    );
    await page.mouse.move(start.x + 100, start.y + 70);
    await page.mouse.down();
    await page.mouse.move(start.x + 150, start.y + 100, { steps: 5 });
    await page.mouse.up();
    const moveResponse = await savedMove;
    expect(moveResponse.ok()).toBe(true);
    const command = moveResponse.request().postDataJSON().commands[0];
    expect(command).toMatchObject({ type: 'moveChart', sheetId: 's1' });
    expect(command.deltaX).toBeGreaterThan(0);
    expect(command.deltaY).toBeGreaterThan(0);
    await expect
      .poll(async () => {
        const bounds = await chart.boundingBox();
        return Math.abs(bounds!.x - start.x - 50) + Math.abs(bounds!.y - start.y - 30);
      })
      .toBeLessThan(3);
    const worksheetPosition = (image: Element) => {
      const bounds = image.getBoundingClientRect();
      const canvas = image.closest('.office-sheet-canvas')!.getBoundingClientRect();
      return { x: bounds.x - canvas.x, y: bounds.y - canvas.y };
    };
    const moved = await chart.evaluate(worksheetPosition);
    await page.reload();
    const reloaded = page.getByRole('img', { name: 'Chart 1', exact: true });
    await reloaded.waitFor();
    // The fixture opens the saved file afresh; compare in the same viewport zoom.
    await page.locator('[data-control="sheet-menu"]').click();
    await page.getByRole('menuitem', { name: '视图', exact: true }).click();
    await page.getByRole('menuitem', { name: '显示比例', exact: true }).click();
    await page.getByRole('menuitem', { name: '50%', exact: true }).click();
    await expect
      .poll(async () => {
        const bounds = await reloaded.evaluate(worksheetPosition);
        return Math.abs(bounds.x - moved.x) + Math.abs(bounds.y - moved.y);
      })
      .toBeLessThan(3);
    const beforeCancel = (await reloaded.boundingBox())!;
    let canceledRequests = 0;
    const countRequest = () => {
      canceledRequests++;
    };
    page.on('request', countRequest);
    await page.mouse.move(beforeCancel.x + 40, beforeCancel.y + 40);
    await page.mouse.down();
    await page.mouse.move(beforeCancel.x + 60, beforeCancel.y + 60);
    await reloaded.dispatchEvent('pointercancel');
    await page.mouse.up();
    const afterCancel = (await reloaded.boundingBox())!;
    expect(
      Math.abs(afterCancel.x - beforeCancel.x) + Math.abs(afterCancel.y - beforeCancel.y)
    ).toBeLessThan(1);
    expect(canceledRequests).toBe(0);
    page.off('request', countRequest);
    await reloaded.focus();
    const keyboardMove = page.waitForResponse((response) => response.url().endsWith('/command'));
    await page.keyboard.press('Shift+ArrowRight');
    expect((await keyboardMove).request().postDataJSON().commands[0]).toMatchObject({
      type: 'moveChart',
      deltaY: 0
    });
    await page.goto(`${origin}/?readonly`);
    const readOnly = page.getByRole('img', { name: 'Chart 1', exact: true });
    await readOnly.waitFor();
    expect(await readOnly.getAttribute('tabindex')).toBeNull();
    const beforeReadOnly = (await readOnly.boundingBox())!;
    let readOnlyRequests = 0;
    page.on('request', () => readOnlyRequests++);
    await page.mouse.move(beforeReadOnly.x + 30, beforeReadOnly.y + 30);
    await page.mouse.down();
    await page.mouse.move(beforeReadOnly.x + 60, beforeReadOnly.y + 60);
    await page.mouse.up();
    const afterReadOnly = (await readOnly.boundingBox())!;
    expect(afterReadOnly.x).toBe(beforeReadOnly.x);
    expect(afterReadOnly.y).toBe(beforeReadOnly.y);
    await readOnly.dispatchEvent('keydown', { key: 'Delete', bubbles: true });
    expect(readOnlyRequests).toBe(0);
    await page.goto(origin);
    const removable = page.getByRole('img', { name: 'Chart 1', exact: true });
    await removable.waitFor();
    // A normal cell input retains Delete behavior and must not remove charts.
    const cellAddress = page.getByRole('textbox', { name: '跳转到单元格', exact: true });
    await cellAddress.focus();
    await page.keyboard.press('Delete');
    expect(await removable.count()).toBe(1);
    await removable.focus();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Delete');
    expect(await removable.count()).toBe(1);
    await cellAddress.focus();
    await removable.focus();
    const deleted = page.waitForResponse((response) => response.url().endsWith('/command'));
    await page.keyboard.press('Delete');
    const deleteResponse = await deleted;
    expect(deleteResponse.ok()).toBe(true);
    expect(deleteResponse.request().postDataJSON().commands[0]).toMatchObject({
      type: 'deleteChart',
      sheetId: 's1'
    });
    await removable.waitFor({ state: 'detached' });
    await page.reload();
    await page.locator('.office-grid-table').waitFor();
    expect(await page.getByRole('img', { name: 'Chart 1', exact: true }).count()).toBe(0);
  } finally {
    await context.close();
  }
});
