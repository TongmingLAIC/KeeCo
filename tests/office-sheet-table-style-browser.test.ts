import { expect, test } from 'vitest';
import { build } from 'esbuild';
import { chromium, type Locator } from 'playwright';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { XlsxFormatEngine } from '../packages/plugins/src/modules/office/service/src/xlsx-format.js';

// Full product grid with real engine metadata; no application host or database.
test('paints changed table styles in the sheet grid and preserves direct formatting', async () => {
  const bundle = await build({
    entryPoints: ['tests/fixtures/sheet-table-style.tsx'],
    bundle: true,
    write: false,
    format: 'iife',
    jsx: 'automatic',
    conditions: ['browser'],
    loader: { '.css': 'empty', '.svg': 'dataurl', '.png': 'dataurl' },
    alias: {
      '@keeco/components': resolve('src/client/components'),
      '@keeco/shared': resolve('src/client/shared')
    },
    define: {
      'process.env.NODE_ENV': '"production"',
      'import.meta.env': '{}',
      'import.meta.url': '"http://localhost/"'
    }
  });
  const css = (
    await Promise.all(
      [
        'src/client/components/basic/DocumentCellInput.css',
        'packages/plugins/src/modules/office/client/OfficeEditor.css'
      ].map((path) => readFile(path, 'utf8'))
    )
  ).join('\n');
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(
      `<style>${css}</style><div id="root"></div><script>${bundle.outputFiles[0]!.text}</script>`
    );
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test address');
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({
      viewport: { width: 1400, height: 900 },
      deviceScaleFactor: 1
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const readPaintedFill = async (cell: Locator) => {
      const screenshot = await cell.screenshot({ animations: 'disabled' });
      return page.evaluate(async (png) => {
        const image = new Image();
        image.src = `data:image/png;base64,${png}`;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.width;
        canvas.height = image.height;
        const pixels = canvas.getContext('2d')!;
        pixels.drawImage(image, 0, 0);
        // Sample inside the cell, away from its text and grid borders.
        return [0.55, 0.7, 0.85].map((column) =>
          Array.from(
            pixels.getImageData(
              Math.floor(image.width * column),
              Math.floor(image.height / 4),
              1,
              1
            ).data
          )
        );
      }, screenshot.toString('base64'));
    };
    await page.goto(`http://127.0.0.1:${address.port}`);
    await page.waitForFunction(
      () => typeof (window as unknown as { loadSheet: unknown }).loadSheet === 'function'
    );
    const engine = new XlsxFormatEngine();
    const blank = engine.apply(engine.create('Styles', 'briefing').document, [
      { type: 'addSheet', name: 'Plain' }
    ]).document;
    const source = engine.apply(blank, [
      {
        type: 'setRangeValues',
        sheetId: 's2',
        range: 'A1:B3',
        values: [
          ['Name', 'Value'],
          ['A', 1],
          ['B', 2]
        ]
      },
      {
        type: 'setTable',
        sheetId: 's2',
        range: 'A1:B3',
        name: 'Sales',
        styleName: 'TableStyleMedium2'
      },
      { type: 'setCellStyle', sheetId: 's2', cell: 'B2', fillColor: '#FF00FF' }
    ]).document;
    const header = page.locator('td[data-focus-cell="A1"]');
    const direct = page.locator('td[data-focus-cell="B2"]');
    const load = async (content: Uint8Array, version: number) => {
      const inspected = engine.inspect(content);
      await page.evaluate(
        (view) => (window as unknown as { loadSheet: (view: unknown) => void }).loadSheet(view),
        {
          documentId: 'sheet-table-style',
          name: 'Styles.xlsx',
          version,
          digest: `style-${version}`,
          format: 'xlsx',
          result: {
            inspect: {
              ...inspected.metadata,
              sheets: (inspected.metadata as { sheets: { sheetId: string }[] }).sheets.filter(
                (sheet) => sheet.sheetId === 's2'
              )
            }
          }
        }
      );
      await header.waitFor();
      await page.evaluate(() => document.fonts.ready);
    };
    await load(source, 1);
    await header.click();
    expect(errors).toEqual([]);
    const beforeColor = await header.evaluate((cell) => getComputedStyle(cell).backgroundColor);
    expect(beforeColor).not.toBe('rgba(0, 0, 0, 0)');
    const before = await readPaintedFill(header);
    const explicit = await readPaintedFill(direct);
    for (const pixel of explicit) expect(pixel).toEqual([255, 0, 255, 255]);
    let received: unknown[] = [];
    let current = source;
    let version = 1;
    await page.exposeFunction('applySheet', async (commands: unknown[]) => {
      received = commands;
      current = engine.apply(current, commands).document;
      await load(current, ++version);
      return true;
    });
    const tableStyles = page.getByRole('button', { name: '表格样式', exact: true });
    if (!(await tableStyles.isVisible()))
      await page.getByRole('button', { name: '更多表格工具', exact: true }).click();
    await tableStyles.click();
    await page.getByRole('menuitem', { name: 'Sales · TableStyleMedium4', exact: true }).click();
    await expect
      .poll(() => header.evaluate((cell) => getComputedStyle(cell).backgroundColor))
      .not.toBe(beforeColor);
    await page.keyboard.press('Escape');
    await header.click();
    expect(await readPaintedFill(header)).not.toEqual(before);
    expect(await direct.evaluate((cell) => getComputedStyle(cell).backgroundColor)).toBe(
      'rgb(255, 0, 255)'
    );
    expect(await readPaintedFill(direct)).toEqual(explicit);
    expect(received).toEqual([
      { type: 'setTableStyle', sheetId: 's2', tableName: 'Sales', styleName: 'TableStyleMedium4' }
    ]);
    // Selection must paint over inherited table fills and explicit cell fills,
    // including a range that crosses from a table into ordinary sheet cells.
    await page.keyboard.press('Escape');
    const outside = page.locator('td[data-focus-cell="C4"]');
    await outside.click();
    const tablePlain = await readPaintedFill(direct);
    await direct.click();
    expect(await direct.getAttribute('aria-selected')).toBe('true');
    expect(await readPaintedFill(direct)).not.toEqual(tablePlain);
    expect(await direct.evaluate((cell) => getComputedStyle(cell).backgroundColor)).toBe(
      'rgb(255, 0, 255)'
    );
    await outside.click();
    expect(await readPaintedFill(direct)).toEqual(tablePlain);
    await page.locator('td[data-focus-cell="A1"]').click();
    const outsidePlain = await readPaintedFill(outside);
    await outside.click({ modifiers: ['Shift'] });
    expect(await direct.getAttribute('aria-selected')).toBe('true');
    expect(await outside.getAttribute('aria-selected')).toBe('true');
    expect(await readPaintedFill(direct)).not.toEqual(tablePlain);
    expect(await readPaintedFill(outside)).not.toEqual(outsidePlain);
    for (const cell of [direct, outside])
      expect(await cell.evaluate((node) => getComputedStyle(node).backgroundImage)).toContain(
        'linear-gradient'
      );
    await header.click();
    await tableStyles.click();
    await page.getByRole('menuitem', { name: '取消表格样式并转换为普通区域', exact: true }).click();
    await expect
      .poll(() => received[0])
      .toEqual({ type: 'removeTable', sheetId: 's2', tableName: 'Sales' });
    await page.locator('td[data-focus-cell="B3"]').click({ modifiers: ['Shift'] });
    await tableStyles.click();
    await page.getByRole('menuitem', { name: 'TableStyleMedium2', exact: true }).click();
    await expect
      .poll(() => received[0])
      .toEqual({ type: 'setTable', sheetId: 's2', range: 'A1:B3', styleName: 'TableStyleMedium2' });
    expect(errors).toEqual([]);
  } finally {
    await browser?.close();
    await new Promise<void>((done, reject) =>
      server.close((error) => (error ? reject(error) : done()))
    );
  }
}, 60_000);
