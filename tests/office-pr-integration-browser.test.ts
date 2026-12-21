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
    entryPoints: ['tests/fixtures/office-pr-integration.tsx'],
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

test('scaled Word glyphs reserve width, wrap, distribute and keep native selection', async () => {
  const context = await browser.newContext({
    viewport: { width: 1100, height: 1000 },
    deviceScaleFactor: 1
  });
  try {
    const page = await context.newPage();
    await page.goto(origin);
    await page.locator('[data-word-scale]').first().waitFor();
    await page.evaluate(() => document.fonts.ready);
    const geometry = await page.evaluate(() => {
      const root = document.querySelector('#word-reading')!;
      const glyphs = [...root.querySelectorAll<HTMLElement>('[data-word-scale]')];
      const scaled = glyphs.map((outer) => ({
        outer: outer.getBoundingClientRect().toJSON(),
        inner: outer.firstElementChild!.getBoundingClientRect().toJSON()
      }));
      const tail = root.lastElementChild!.previousElementSibling ?? root.lastElementChild!;
      const texts = [...root.querySelectorAll('span')].filter(
        (node) => node.textContent === '相邻文字'
      );
      const next = texts.at(-1)!.getBoundingClientRect().toJSON();
      const wrapping = [
        ...document.querySelectorAll<HTMLElement>('#word-wrapping [data-word-scale]')
      ].map((node) => node.getBoundingClientRect().toJSON());
      void tail;
      const distributed = document.querySelector('#distributed')!;
      const walker = document.createTreeWalker(distributed, NodeFilter.SHOW_TEXT);
      walker.nextNode();
      const text = walker.currentNode;
      const first = document.createRange();
      first.setStart(text, 0);
      first.setEnd(text, 1);
      const last = document.createRange();
      last.setStart(text, 3);
      last.setEnd(text, 4);
      return {
        scaled,
        next,
        wrapping,
        left: root.getBoundingClientRect().left,
        distribution: {
          first: first.getBoundingClientRect().left,
          last: last.getBoundingClientRect().right,
          width: distributed.getBoundingClientRect().width
        }
      };
    });
    for (const glyph of geometry.scaled) {
      expect(Math.abs(glyph.outer.width - glyph.inner.width)).toBeLessThan(0.1);
      expect(glyph.inner.left).toBeGreaterThanOrEqual(geometry.left - 0.1);
    }
    expect(geometry.next.left).toBeGreaterThanOrEqual(geometry.scaled.at(-1)!.inner.right - 0.1);
    expect(new Set(geometry.wrapping.map((box) => Math.round(box.top))).size).toBeGreaterThan(1);
    expect(geometry.wrapping.every((box) => box.width <= 120)).toBe(true);
    expect(geometry.distribution.last - geometry.distribution.first).toBeGreaterThan(390);
    await page.locator('#select-word').click();
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe('放字符');
    await page.keyboard.type('ABC');
    await expect
      .poll(() => page.getByRole('textbox', { name: '缩放编辑' }).textContent())
      .toBe('缩ABC相邻文字');
    const edited = await page.getByRole('textbox', { name: '缩放编辑' }).evaluate((element) => {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      const boxes: Array<{ left: number; right: number }> = [];
      while (walker.nextNode()) {
        const node = walker.currentNode as Text;
        if (!node.length) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        const box = range.getBoundingClientRect();
        boxes.push({ left: box.left, right: box.right });
      }
      return boxes;
    });
    for (let i = 1; i < edited.length; i++)
      expect(edited[i]!.left).toBeGreaterThanOrEqual(edited[i - 1]!.right - 1);
    await page.screenshot({ path: '.local/pr-integration/word-sheet-browser.png', fullPage: true });
  } finally {
    await context.close();
  }
});

test('sheet rotation paints vertically, editing is reachable, and dragging paints the final range', async () => {
  const context = await browser.newContext({
    viewport: { width: 1100, height: 1000 },
    deviceScaleFactor: 1
  });
  try {
    const page = await context.newPage();
    await page.goto(origin);
    const rotated = page.locator('[data-cell-rotation="90"]');
    await rotated.waitFor();
    await page.evaluate(() => document.fonts.ready);
    await expect.poll(() => rotated.boundingBox().then((box) => box!.height)).toBeGreaterThan(70);
    const glyph = await rotated.locator('span').boundingBox();
    expect(glyph!.height).toBeGreaterThan(glyph!.width * 2);
    const cell = page.getByRole('gridcell', { name: 'Sheet1 B1 单元格' });
    await cell.dblclick();
    await page.getByRole('textbox', { name: 'Sheet1 B1', exact: true }).fill('changed');
    await page.keyboard.press('Escape');
    await page.getByRole('gridcell', { name: 'Sheet1 A1 单元格' }).click();
    await page.getByRole('button', { name: '格式刷', exact: true }).click();
    const from = await page.getByRole('gridcell', { name: 'Sheet1 B2 单元格' }).boundingBox();
    const to = await page.getByRole('gridcell', { name: 'Sheet1 D4 单元格' }).boundingBox();
    await page.mouse.move(from!.x + 10, from!.y + 10);
    await page.mouse.down();
    await page.mouse.move(to!.x + 10, to!.y + 10, { steps: 8 });
    await page.mouse.up();
    await expect.poll(() => page.locator('#last-command').textContent()).toContain('B2:D4');
  } finally {
    await context.close();
  }
});

test('hides the active column and restores it through the view menu', async () => {
  const context = await browser.newContext({ viewport: { width: 1100, height: 1000 } });
  try {
    const page = await context.newPage();
    await page.goto(origin);
    await page.getByRole('gridcell', { name: 'Sheet1 A1 单元格' }).click();
    await page.getByRole('button', { name: '表格菜单' }).click();
    await page.getByRole('menuitem', { name: '视图', exact: true }).click();
    await page.getByRole('menuitem', { name: '隐藏列', exact: true }).click();
    await expect
      .poll(() => page.getByRole('gridcell', { name: 'Sheet1 A1 单元格' }).count())
      .toBe(0);
    await expect
      .poll(() => page.getByRole('gridcell', { name: 'Sheet1 B1 单元格' }).getAttribute('tabindex'))
      .toBe('0');
    await page.getByRole('button', { name: '表格菜单' }).click();
    await page.getByRole('menuitem', { name: '视图', exact: true }).click();
    await page.getByRole('menuitem', { name: '显示此区域的隐藏列', exact: true }).click();
    await page.getByRole('gridcell', { name: 'Sheet1 A1 单元格' }).waitFor();
  } finally {
    await context.close();
  }
});
