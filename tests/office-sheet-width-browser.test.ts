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
    entryPoints: ['tests/fixtures/office-sheet-width.tsx'],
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
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' }
  });
  const editorCss = await readFile(
    'packages/plugins/src/modules/office/client/OfficeEditor.css',
    'utf8'
  );
  const suiteCss = await readFile(
    'packages/plugins/src/modules/office/client/OfficeSuite.css',
    'utf8'
  );
  const html = `<style>${editorCss}\n${suiteCss}\nhtml,body,#root{width:100%;height:100%;margin:0}.office-grid-editor{width:100%;height:100%}</style><div id="root"></div><script>${bundle.outputFiles[0]!.text}</script>`;
  server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(html);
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

test('visibly widens column A after setting A1 to width 50', async () => {
  const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
  try {
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.goto(origin);
    const cell = page.locator('.office-grid-table tbody tr:first-child td:first-of-type');
    try {
      await cell.waitFor({ timeout: 5000 });
    } catch {
      throw new Error(
        `Spreadsheet fixture did not render: ${pageErrors.join('; ')} ${await page.locator('#root').innerText()}`
      );
    }
    const initialWidth = await cell.evaluate((element) => element.getBoundingClientRect().width);
    await page.locator('[data-control="sheet-menu"]').click({ timeout: 3000 });
    try {
      await page.getByRole('menuitem', { name: '视图' }).click({ timeout: 3000 });
    } catch {
      throw new Error(
        `Sheet menu did not open: ${(await page.locator('body').innerText()).slice(0, 1200)}`
      );
    }
    await page.getByRole('menuitem', { name: '行高列宽' }).click({ timeout: 3000 });
    await page.getByRole('menuitem', { name: '列宽设为…' }).click({ timeout: 3000 });
    await page.getByRole('spinbutton', { name: '列宽' }).fill('50');
    await page.getByRole('button', { name: '确定' }).click();
    const layout = await cell.evaluate((element, initialWidth) => {
      const table = element.closest('table')!;
      const col = table.querySelectorAll('col')[1]!;
      const rect = (node: Element) => node.getBoundingClientRect().width;
      return {
        initialWidth,
        cellWidth: rect(element),
        colWidth: rect(col),
        colStyleWidth: (col as HTMLElement).style.width,
        tableWidth: rect(table),
        tableLayout: getComputedStyle(table).tableLayout
      };
    }, initialWidth);
    expect(layout, JSON.stringify(layout)).toMatchObject({ colStyleWidth: '355px' });
    expect(layout.cellWidth).toBeGreaterThan(300);
    expect(layout.cellWidth).toBeGreaterThan(initialWidth * 1.5);
  } finally {
    await context.close();
  }
}, 30000);
