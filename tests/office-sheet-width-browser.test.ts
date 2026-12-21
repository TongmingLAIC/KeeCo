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
  const cellCss = await readFile('src/client/components/basic/DocumentCellInput.css', 'utf8');
  const html = `<style>${cellCss}\n${controlCss}\n${editorCss.replace(/@import[^;]+;/g, '')}\n${suiteCss}\nhtml,body,#root{width:100%;height:100%;margin:0}.office-grid-editor{width:100%;height:100%}</style><div id="root"></div><script>${bundle.outputFiles[0]!.text}</script>`;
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
    page.setDefaultTimeout(3000);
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

test('hides only gridlines while preserving headers, the active ring and explicit borders', async () => {
  const context = await browser.newContext({
    viewport: { width: 1000, height: 700 },
    deviceScaleFactor: 1
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(3000);
    await page.goto(origin);
    const table = page.getByRole('grid');
    await table.waitFor();
    await page.evaluate(() => document.fonts.ready);
    const plain = page.locator('[data-focus-cell="C3"]');
    const active = page.locator('[data-focus-cell="A1"]');
    const bordered = page.locator('[data-focus-cell="B2"]');
    const header = table.locator('thead');
    const before = {
      plain: await plain.screenshot(),
      active: await active.screenshot(),
      bordered: await bordered.screenshot(),
      header: await header.screenshot(),
      bounds: await plain.boundingBox()
    };
    const gridPixels = async (png: Buffer, color = [230, 235, 239]) =>
      page.evaluate(
        async ({ base64, color }) => {
          const image = new Image();
          image.src = `data:image/png;base64,${base64}`;
          await image.decode();
          const canvas = document.createElement('canvas');
          canvas.width = image.naturalWidth;
          canvas.height = image.naturalHeight;
          const ctx = canvas.getContext('2d')!;
          ctx.drawImage(image, 0, 0);
          const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
          let count = 0;
          for (let i = 0; i < data.length; i += 4)
            if (
              color[0] === 54
                ? data[i + 1]! - data[i]! > 20 && data[i + 1]! - data[i + 2]! > 5
                : color[0] === 39
                  ? data[i]! < 100 && data[i + 1]! < 100 && data[i + 2]! < 100
                  : data[i] === color[0] && data[i + 1] === color[1] && data[i + 2] === color[2]
            )
              count++;
          return count;
        },
        { base64: png.toString('base64'), color }
      );
    // A visible baseline prevents an empty or incorrectly cropped image passing.
    expect(await gridPixels(before.plain)).toBeGreaterThan(30);
    expect(await gridPixels(before.header)).toBeGreaterThan(30);
    expect(await active.evaluate((cell) => getComputedStyle(cell).boxShadow)).not.toBe('none');
    expect(await bordered.evaluate((cell) => getComputedStyle(cell).boxShadow)).not.toBe('none');
    const toggle = async (label: string) => {
      await page.locator('[data-control="sheet-menu"]').click();
      await page.getByRole('menuitem', { name: '视图', exact: true }).click();
      await page.getByRole('menuitem', { name: label, exact: true }).click();
      await page.mouse.click(990, 690);
      await page.getByRole('menu').first().waitFor({ state: 'hidden', timeout: 3000 });
      await page.mouse.move(990, 690);
    };
    await toggle('隐藏网格线');
    await table.locator('xpath=self::*[contains(@class,"is-gridlines-hidden")]').waitFor();
    expect(await gridPixels(await plain.screenshot())).toBe(0);
    expect(await plain.boundingBox()).toEqual(before.bounds);
    expect(await header.screenshot()).toEqual(before.header);
    // The transparent outer grid border may change; the actual inset rings must remain.
    for (const [locator, baseline, color] of [
      [active, before.active, [54, 132, 118]],
      [bordered, before.bordered, [39, 49, 66]]
    ] as const) {
      const pixels = await gridPixels(baseline, [...color]);
      expect(pixels, JSON.stringify(color)).toBeGreaterThan(30);
      expect(await gridPixels(await locator.screenshot(), [...color])).toBe(pixels);
    }
    await toggle('显示网格线');
    expect(await plain.screenshot()).toEqual(before.plain);
  } finally {
    await context.close();
  }
}, 30000);

test.each(['', '?wide=1', '?wide=1&styled=1'])(
  'auto width reveals the previously clipped text inside the cell %s',
  async (query) => {
    const context = await browser.newContext({
      viewport: { width: 1000, height: 700 },
      deviceScaleFactor: 1
    });
    try {
      const page = await context.newPage();
      await page.goto(origin + query);
      const cell = page.locator('[data-focus-cell="A1"]');
      const input = cell.locator('input');
      await input.waitFor();
      await page.evaluate(() => document.fonts.ready);
      const initial = await input.boundingBox();
      expect(initial).not.toBeNull();
      expect(await input.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
      await page.locator('[data-control="sheet-menu"]').click();
      await page.getByRole('menuitem', { name: '视图', exact: true }).click();
      await page.getByRole('menuitem', { name: '行高列宽', exact: true }).click();
      await page.getByRole('menuitem', { name: '自动设置列宽', exact: true }).click();
      await page.mouse.click(990, 690);
      await expect.poll(async () => (await cell.boundingBox())!.width).toBeGreaterThan(250);
      const bounds = (await cell.boundingBox())!;
      const inputBounds = (await input.boundingBox())!;
      expect(inputBounds.width).toBeGreaterThan(initial!.width * 2);
      expect(Math.abs(inputBounds.width - bounds.width)).toBeLessThan(2);
      expect(await input.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
      // The widened portion must contain painted glyphs, not just an expanded empty cell.
      await page.locator('[role="menu"]:visible').first().waitFor({ state: 'hidden' });
      const png = await cell.screenshot({ animations: 'disabled' });
      const tailInk = await page.evaluate(
        async ({ base64, clippedAt }) => {
          const image = new Image();
          image.src = `data:image/png;base64,${base64}`;
          await image.decode();
          const canvas = document.createElement('canvas');
          canvas.width = image.naturalWidth;
          canvas.height = image.naturalHeight;
          const ctx = canvas.getContext('2d')!;
          ctx.drawImage(image, 0, 0);
          const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
          let ink = 0;
          for (let y = 2; y < canvas.height - 2; y++)
            for (let x = clippedAt + 2; x < canvas.width - 10; x++) {
              const i = (y * canvas.width + x) * 4;
              if (data[i]! < 100 && data[i + 1]! < 100 && data[i + 2]! < 100) ink++;
            }
          return ink;
        },
        { base64: png.toString('base64'), clippedAt: Math.ceil(initial!.width) }
      );
      // Regular lowercase glyphs at the default size have less dark coverage than wide or bold text.
      expect(tailInk).toBeGreaterThan(24);
    } finally {
      await context.close();
    }
  },
  30000
);

test('wrapping and auto row height preserve the column width and paint multiple lines', async () => {
  const context = await browser.newContext({
    viewport: { width: 1000, height: 700 },
    deviceScaleFactor: 1
  });
  try {
    const page = await context.newPage();
    await page.goto(origin);
    const cell = page.locator('[data-focus-cell="A1"]');
    await cell.waitFor();
    await page.evaluate(() => document.fonts.ready);
    const before = (await cell.boundingBox())!;
    await page.getByRole('button', { name: '更多表格工具', exact: true }).click();
    await page.getByRole('button', { name: '单元格自动换行', exact: true }).click();
    await page.mouse.click(990, 690);
    await page.locator('[data-control="sheet-menu"]').click();
    await page.getByRole('menuitem', { name: '视图', exact: true }).click();
    await page.getByRole('menuitem', { name: '行高列宽', exact: true }).click();
    await page.getByRole('menuitem', { name: '自动设置行高', exact: true }).click();
    await page.mouse.click(990, 690);
    await expect
      .poll(async () => (await cell.boundingBox())!.height)
      .toBeGreaterThan(before.height * 2);
    const after = (await cell.boundingBox())!;
    expect(Math.abs(after.width - before.width)).toBeLessThan(1);
    const textarea = cell.locator('textarea');
    expect(await textarea.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect(await textarea.evaluate((node) => node.scrollHeight <= node.clientHeight)).toBe(true);
    const png = await cell.screenshot();
    const lowerInk = await page.evaluate(async (base64) => {
      const image = new Image();
      image.src = `data:image/png;base64,${base64}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(image, 0, 0);
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
      let ink = 0;
      for (let y = 30; y < canvas.height - 5; y++)
        for (let x = 5; x < canvas.width - 5; x++) {
          const i = (y * canvas.width + x) * 4;
          if (data[i]! < 100 && data[i + 1]! < 100 && data[i + 2]! < 100) ink++;
        }
      return ink;
    }, png.toString('base64'));
    expect(lowerInk).toBeGreaterThan(50);
  } finally {
    await context.close();
  }
}, 30000);
