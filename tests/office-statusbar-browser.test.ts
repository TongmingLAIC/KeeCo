import { afterAll, beforeAll, expect, test } from 'vitest';
import { build } from 'esbuild';
import { chromium, type Browser } from 'playwright';
import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { dirname, resolve } from 'node:path';

let browser: Browser;
let server: Server;
let origin: string;

async function styles(file: string): Promise<string> {
  const text = await readFile(file, 'utf8');
  const imports = [...text.matchAll(/@import\s+['"]([^'"]+)['"];?/g)];
  return (
    (await Promise.all(imports.map((item) => styles(resolve(dirname(file), item[1]!))))).join(
      '\n'
    ) + text.replace(/@import[^;]+;/g, '')
  );
}

beforeAll(async () => {
  const bundle = await build({
    entryPoints: ['tests/fixtures/office-statusbar.tsx'],
    bundle: true,
    write: false,
    format: 'iife',
    banner: { js: 'const __fixtureGlob = () => ({});' },
    jsx: 'automatic',
    loader: { '.css': 'empty', '.svg': 'dataurl', '.png': 'dataurl' },
    conditions: ['browser'],
    plugins: [
      {
        name: 'unused-document-formats',
        setup(build) {
          build.onResolve({ filter: /^@keeco\/shared\/domain$/ }, () => ({
            path: resolve('src/client/shared/domain/index.ts')
          }));
          build.onLoad({ filter: /\/OfficeCodeEditor\.tsx$/ }, () => ({
            contents: 'export function OfficeCodeEditor() { return null; }',
            loader: 'js'
          }));
          build.onLoad({ filter: /\/pdfRendering\.ts$/ }, () => ({
            contents:
              'export function loadPdf() { throw new Error("PDF is outside this PPT fixture"); } export function usePdfPage() { return {}; }',
            loader: 'js'
          }));
        }
      }
    ],
    alias: {
      '@keeco/components': resolve('src/client/components'),
      '@keeco/shared': resolve('src/client/shared')
    },
    define: {
      'process.env.NODE_ENV': '"production"',
      'import.meta.env': '{}',
      'import.meta.hot': 'undefined',
      'import.meta.glob': '__fixtureGlob'
    }
  });
  const css = (
    await Promise.all(
      [
        'src/client/components/basic/foundations.css',
        'packages/plugins/src/modules/office/client/OfficePreview.css',
        'packages/plugins/src/modules/office/client/OfficeEditor.css',
        'packages/plugins/src/modules/office/client/OfficeSuite.css',
        'packages/plugins/src/modules/office/client/OfficeToolbarChrome.css',
        'packages/plugins/src/modules/projects/client/workspace/WorkspaceFiles.css',
        'src/client/app/session/SessionTabs.css',
        'src/client/components/basic/ListItemButton.css',
        'src/client/components/basic/Controls.css',
        'packages/plugins/src/modules/office/client/OfficeReferenceSettings.css'
      ].map(styles)
    )
  ).join('\n');
  const font = await readFile('public/fonts/noto-sans-sc/NotoSansSC.woff2');
  server = createServer((request, response) => {
    if (request.url === '/fonts/noto-sans-sc/NotoSansSC.woff2') {
      response.writeHead(200, { 'content-type': 'font/woff2' }).end(font);
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(
      `<style>@font-face{font-family:"Noto Sans SC";src:url("/fonts/noto-sans-sc/NotoSansSC.woff2") format("woff2");font-weight:100 900}${css}\nhtml,body,#root,.ant-app {height:100%;margin:0} *{box-sizing:border-box}</style><div id="root"></div><script>${bundle.outputFiles[0]!.text}</script>`
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test address');
  origin = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({ headless: true });
}, 60000);

afterAll(async () => {
  await browser?.close();
  if (server)
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
});

test('PPT status bar stays one row at the container bottom across page zoom and resize', async () => {
  const context = await browser.newContext({ viewport: { width: 1365, height: 939 } });
  try {
    await context.route('**/api/**', async (route) => {
      const operation = route.request().url().split('/').at(-1);
      const document = {
        documentId: 'statusbar-deck',
        version: 1,
        digest: 'statusbar',
        format: 'pptx',
        result: {
          inspect: { slides: [{ slideId: 's1', elements: [] }], layouts: ['cover', 'bullets'] }
        }
      };
      await route.fulfill({
        json:
          operation === 'render'
            ? {
                ...document,
                result: {
                  svg: '<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540"><rect width="960" height="540" fill="white"/></svg>'
                }
              }
            : operation === 'capabilities'
              ? { result: {} }
              : document
      });
    });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.goto(`${origin}?session`);
    await page.locator('.office-document-statusbar-left').waitFor({ timeout: 10000 });
    await page.evaluate(() => document.fonts.ready);
    expect(await page.locator('.workspace-tabs-slot > div > .sess-tabs').count()).toBe(1);
    await page.setViewportSize({ width: 800, height: 939 });
    const toolbar = page.locator('.office-ppt-start-toolbar');
    await toolbar.waitFor();
    const scrollRight = page.getByRole('button', { name: '向右滚动开始工具栏' });
    await scrollRight.waitFor({ timeout: 3000 });
    await toolbar.hover();
    await page.mouse.wheel(0, 160);
    await expect.poll(() => toolbar.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
    const scrollLeft = page.getByRole('button', { name: '向左滚动开始工具栏' });
    await expect.poll(() => scrollLeft.isVisible()).toBe(true);
    await scrollLeft.click();
    await expect.poll(() => toolbar.evaluate((element) => element.scrollLeft)).toBe(0);
    await scrollRight.click();
    await expect.poll(() => toolbar.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
    await toolbar.evaluate((element) => {
      element.scrollLeft = element.scrollWidth;
    });
    await expect.poll(() => scrollRight.isVisible()).toBe(false);
    const lastCommand = toolbar.getByRole('button', { name: '打印', exact: true });
    expect(
      await lastCommand.evaluate((element) => {
        const box = element.getBoundingClientRect();
        const viewport = element.closest('.office-ppt-start-toolbar')!.getBoundingClientRect();
        return box.left >= viewport.left && box.right <= viewport.right + 1;
      })
    ).toBe(true);
    const cases = [
      ...[0.67, 0.8, 1, 1.25, 1.5, 2].map((zoom) => ({ zoom, width: 1365, height: 939 })),
      { zoom: 1, width: 640, height: 600 },
      { zoom: 1.25, width: 960, height: 720 }
    ];
    for (const { zoom, width, height, navigation } of cases.flatMap((item) => [
      { ...item, navigation: true },
      { ...item, navigation: false }
    ])) {
      // CSS zoom exercises reflow, fractional geometry and the reduced
      // logical viewport available to the actual editor at higher zoom.
      await page.setViewportSize({ width, height });
      await page.evaluate(
        ({ zoom, navigation }) => {
          document.documentElement.style.zoom = String(zoom);
          document
            .querySelector('.sess-collaboration, .files-workbench')!
            .classList.toggle('files-workbench-with-navigation', navigation);
        },
        { zoom, navigation }
      );
      const measure = () =>
        page.evaluate(() => {
          const footer = document.querySelector<HTMLElement>('.office-document-statusbar')!;
          const bar = footer.getBoundingClientRect();
          const editor = footer.parentElement!.getBoundingClientRect();
          const row = footer.querySelector<HTMLElement>('.office-document-statusbar-row')!;
          return {
            rightOverflow: Math.max(
              ...[
                '.sess-tab-workspace',
                '.sess-tab-workspace-content',
                '.office-document-editor',
                '.office-document-statusbar'
              ].map(
                (selector) =>
                  document.querySelector(selector)!.getBoundingClientRect().right -
                  document.querySelector('.sess-tabs')!.getBoundingClientRect().right
              )
            ),
            height: bar.height,
            bottom: bar.bottom,
            editorBottom: editor.bottom,
            containerBottom: document.querySelector('.sess-tabs')!.getBoundingClientRect().bottom,
            rowHeight: row.getBoundingClientRect().height,
            scrollHeight: row.scrollHeight,
            clientHeight: row.clientHeight
          };
        });
      await expect
        .poll(async () => {
          const box = await measure();
          return Math.max(
            Math.abs(box.bottom - box.editorBottom),
            Math.abs(box.bottom - box.containerBottom)
          );
        })
        .toBeLessThan(1);
      const geometry = await measure();
      expect(Math.abs(geometry.bottom - geometry.editorBottom), `bottom at ${zoom}`).toBeLessThan(
        1
      );
      expect(
        geometry.rightOverflow,
        `editor right overflow at ${zoom}, width ${width}`
      ).toBeLessThanOrEqual(1);
      expect(geometry.height / zoom, `height at ${zoom}`).toBeCloseTo(40, 0);
      expect(geometry.scrollHeight, `vertical overflow at ${zoom}`).toBeLessThanOrEqual(
        geometry.clientHeight + 1
      );
      expect(geometry.rowHeight / zoom).toBeLessThanOrEqual(40);
      const scrollButton = page.getByRole('button', { name: '向右滚动状态栏' });
      if (await scrollButton.isVisible()) {
        await scrollButton.hover();
        const clearance = await scrollButton.evaluate((button) => {
          const box = button.getBoundingClientRect();
          const footer = button.closest('.office-document-statusbar')!.getBoundingClientRect();
          return Math.min(box.top - footer.top, footer.bottom - box.bottom);
        });
        expect(clearance / zoom).toBeGreaterThanOrEqual(2);
      }
    }
    expect(pageErrors).toEqual([]);
    await page.screenshot({ path: '.vitest/office-statusbar.png' });
  } finally {
    await context.close();
  }
}, 60000);

test.each(['light', 'dark'])(
  'sheet formula and range controls fit one status row in %s theme',
  async (mode) => {
    const context = await browser.newContext({ viewport: { width: 1365, height: 939 } });
    try {
      await context.route('**/api/**', async (route) => {
        const operation = route.request().url().split('/').at(-1);
        await route.fulfill({
          json:
            operation === 'capabilities'
              ? { result: {} }
              : {
                  documentId: 'statusbar-deck',
                  version: 1,
                  digest: 'sheet-status',
                  format: 'xlsx',
                  result: {
                    inspect: {
                      kind: 'xlsx',
                      sheets: [
                        {
                          sheetId: 's1',
                          name: '数据',
                          rowCount: 1,
                          columnCount: 1,
                          cells: [{ cell: 'A1', value: 'sample' }],
                          window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 }
                        }
                      ]
                    }
                  }
                }
        });
      });
      const page = await context.newPage();
      await page.goto(`${origin}?xlsx&${mode}`);
      const formula = page.getByRole('textbox', { name: '单元格值或公式' });
      await formula.waitFor();
      expect(
        await page
          .locator(
            '.office-sheet-status-navigation-slot + .office-sheet-status-tabs-slot [role="tablist"]'
          )
          .count()
      ).toBe(1);
      expect(await page.locator('.office-grid-editor > .office-sheet-tabs').count()).toBe(0);
      await page.evaluate(() => document.fonts.ready);
      for (const width of [1365, 960, 640]) {
        await page.setViewportSize({ width, height: 939 });
        const geometry = await page.evaluate(() => {
          const box = (selector: string) =>
            document.querySelector(selector)!.getBoundingClientRect();
          const row = box('.office-document-statusbar-row');
          const slot = box('.office-sheet-status-formula-slot');
          const input = box('.office-sheet-formula-value');
          const footer = box('.office-document-statusbar');
          return {
            ratio: slot.width / (row.width - 24),
            height: footer.height,
            inputHeight: input.height,
            inputWidth: input.width,
            contained: input.right <= slot.right + 1 && input.bottom <= footer.bottom,
            toolbarDisplay: getComputedStyle(document.querySelector('.office-sheet-visible-tools')!)
              .display,
            extraRows: document.querySelectorAll(
              '.office-grid-editor > .office-formula-bar, .office-grid-editor > .office-grid-pages'
            ).length
          };
        });
        expect(geometry.height).toBe(40);
        expect(geometry.ratio).toBeCloseTo(0.25, 2);
        expect(geometry.inputHeight).toBeLessThanOrEqual(28);
        expect(geometry.inputWidth).toBeGreaterThanOrEqual(40);
        expect(geometry.contained).toBe(true);
        expect(geometry.extraRows).toBe(0);
        expect(geometry.toolbarDisplay).toBe('flex');
      }
      await page.setViewportSize({ width: 1365, height: 939 });
      expect(await page.getByRole('button', { name: '下一段', exact: true }).count()).toBe(0);
      await page.screenshot({ path: '.vitest/office-sheet-statusbar.png' });
      const navigation = page.getByRole('button', { name: '导航', exact: true });
      await page.mouse.move(0, 0);
      const resting = await navigation.evaluate((el) => ({
        color: getComputedStyle(el).color,
        background: getComputedStyle(el).backgroundColor
      }));
      await navigation.hover();
      await expect
        .poll(() => navigation.evaluate((el) => getComputedStyle(el).backgroundColor))
        .not.toBe(resting.background);
      const highlighted = await navigation.evaluate((el) => ({
        color: getComputedStyle(el).color,
        shadow: getComputedStyle(el).boxShadow
      }));
      expect(highlighted.color).not.toBe(resting.color);
      expect(highlighted.shadow).toBe('none');
      await page.mouse.move(0, 0);
      await navigation.focus();
      await page.keyboard.press('Tab');
      await page.keyboard.press('Shift+Tab');
      expect(await navigation.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe('solid');
      await navigation.click();
      await page.getByRole('group', { name: '范围导航' }).waitFor();
      expect(await page.locator('.office-document-statusbar-row .office-grid-pages').count()).toBe(
        0
      );
      expect(await page.locator('.office-sheet-range-navigation .office-grid-pages').count()).toBe(
        1
      );
      for (const name of ['上一段', '下一段', '前一组列', '后一组列']) {
        expect(await page.getByRole('button', { name, exact: true }).innerText()).toBe(name);
        expect(await page.getByRole('button', { name, exact: true }).locator('svg').count()).toBe(
          1
        );
      }
      const colors = await page.locator('.office-sheet-range-navigation').evaluate((element) => {
        const range = element.querySelector('.office-grid-pages')!;
        return {
          text: getComputedStyle(element).color,
          rangeText: getComputedStyle(range).color,
          rangeBackground: getComputedStyle(range).backgroundColor,
          button: getComputedStyle(element.querySelector('.office-sheet-range-down')!).color
        };
      });
      expect(colors.rangeBackground).toBe('rgba(0, 0, 0, 0)');
      expect(colors.rangeText).toBe(colors.text);
      expect(colors.button).toBe(colors.text);
      if (mode === 'dark') {
        const rgb = colors.text.match(/\d+/g)!.slice(0, 3).map(Number);
        expect(Math.min(...rgb)).toBeGreaterThan(200);
      }

      await page.getByRole('button', { name: '下一段', exact: true }).hover();
      expect(await page.locator('.office-grid-pages strong').innerText()).toBe(
        '当前显示范围：A1:T50'
      );
      expect(await page.locator('.office-sheet-range-step').innerText()).toBe(
        '行步长：50，列步长：20'
      );
      const directions = await page.evaluate(() => {
        const box = (direction: string) =>
          document.querySelector(`.office-sheet-range-${direction}`)!.getBoundingClientRect();
        const [up, left, down, right] = ['up', 'left', 'down', 'right'].map(box);
        return {
          top: up!.top < down!.top,
          aligned: Math.abs(up!.x - down!.x) < 1,
          bottom: Math.abs(left!.y - down!.y) < 1 && Math.abs(right!.y - down!.y) < 1,
          ordered: left!.x < down!.x && down!.x < right!.x
        };
      });
      expect(
        await page
          .getByRole('group', { name: '范围导航' })
          .evaluate((el) => el.getBoundingClientRect().height)
      ).toBeGreaterThan(90);
      expect(directions).toEqual({ top: true, aligned: true, bottom: true, ordered: true });
      await expect
        .poll(() =>
          page
            .getByRole('group', { name: '范围导航' })
            .evaluate((element) => getComputedStyle(element.closest('.ant-popover')!).opacity)
        )
        .toBe('1');
      await page
        .getByRole('group', { name: '范围导航' })
        .screenshot({ path: `.vitest/office-sheet-range-navigation-${mode}.png` });
      expect(await page.getByRole('button', { name: '上一段', exact: true }).isDisabled()).toBe(
        true
      );
      await page.getByRole('button', { name: '下一段', exact: true }).click();
      await expect
        .poll(() => page.getByRole('textbox', { name: '跳转到单元格' }).inputValue())
        .toBe('A51');
      await page.keyboard.press('Escape');
      await expect.poll(() => page.getByRole('group', { name: '范围导航' }).count()).toBe(0);
    } finally {
      await context.close();
    }
  },
  60000
);

test.each(['light', 'dark'])(
  'reference hover paints a background and border in %s theme',
  async (mode) => {
    const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
    try {
      const page = await context.newPage();
      await page.goto(`${origin}?references&${mode}`);
      await page.evaluate((mode) => {
        const tokens = {
          '--keeco-color-bg-container': mode === 'dark' ? '#141414' : '#ffffff',
          '--keeco-color-primary': mode === 'dark' ? '#a394ed' : '#5e4bc8',
          '--keeco-color-split': mode === 'dark' ? '#424242' : '#e8eaed',
          '--keeco-color-text-body': mode === 'dark' ? '#eeeeee' : '#22252b',
          '--keeco-space-2': '8px',
          '--keeco-radius-md': '8px'
        };
        Object.entries(tokens).forEach(([name, value]) =>
          document.documentElement.style.setProperty(name, value)
        );
      }, mode);
      await page.getByRole('button', { name: '查看 1 处引用' }).click();
      const item = page.getByRole('button', { name: '报告.docx 第一段' });
      await item.waitFor();
      const colors = () =>
        item.evaluate((el) => {
          const style = getComputedStyle(el);
          return {
            background: style.backgroundColor,
            border: style.borderTopColor,
            width: style.borderTopWidth,
            type: style.borderTopStyle
          };
        });
      const resting = await colors();
      await item.hover();
      await expect.poll(async () => (await colors()).background).not.toBe(resting.background);
      const hover = await colors();
      expect(hover.background).not.toBe('rgba(0, 0, 0, 0)');
      expect(hover.border).not.toBe('rgba(0, 0, 0, 0)');
      expect(hover.width).toBe('1px');
      expect(hover.type).toBe('solid');
      await item.screenshot({ path: `.vitest/reference-hover-${mode}.png` });
      await page.route('**/api/**', async (route) => {
        const operation = route.request().url().split('/').at(-1);
        await route.fulfill({
          json: {
            documentId: 'statusbar-deck',
            version: 1,
            digest: 'statusbar',
            format: 'pptx',
            result:
              operation === 'render'
                ? { svg: '<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540"/>' }
                : { inspect: { slides: [{ slideId: 's1', elements: [] }], layouts: ['cover'] } }
          }
        });
      });
      await page.goto(`${origin}?session&${mode}`);
      await page.evaluate((mode) => {
        const tokens = {
          '--keeco-color-bg-container': mode === 'dark' ? '#141414' : '#ffffff',
          '--keeco-color-primary': mode === 'dark' ? '#a394ed' : '#5e4bc8',
          '--keeco-color-split': mode === 'dark' ? '#424242' : '#e8eaed',
          '--keeco-color-text-body': mode === 'dark' ? '#eeeeee' : '#22252b'
        };
        Object.entries(tokens).forEach(([name, value]) =>
          document.documentElement.style.setProperty(name, value)
        );
      }, mode);
      const thumbnails = page.getByRole('navigation', { name: '幻灯片缩略图' });
      await thumbnails.getByRole('button', { name: /^第 1 页/ }).click({ button: 'right' });
      const cite = page.getByRole('menuitem', { name: '引用本页到对话' });
      await cite.waitFor({ timeout: 5000 });
      await cite.hover();
      expect(await cite.getAttribute('aria-disabled')).not.toBe('true');
      await cite.screenshot({ path: `.vitest/reference-page-hover-${mode}.png` });
    } finally {
      await context.close();
    }
  }
);
