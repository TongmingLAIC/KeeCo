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
      'import.meta.hot': 'undefined'
    }
  });
  const css = (
    await Promise.all(
      [
        'packages/plugins/src/modules/office/client/OfficePreview.css',
        'packages/plugins/src/modules/office/client/OfficeEditor.css',
        'packages/plugins/src/modules/office/client/OfficeSuite.css',
        'packages/plugins/src/modules/projects/client/workspace/WorkspaceFiles.css',
        'src/client/app/session/SessionTabs.css'
      ].map(styles)
    )
  ).join('\n');
  server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(
      `<style>${css}\nhtml,body,#root,.ant-app {height:100%;margin:0} *{box-sizing:border-box}</style><div id="root"></div><script>${bundle.outputFiles[0]!.text}</script>`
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
    await page.goto(origin);
    await page.locator('.office-document-statusbar-left').waitFor({ timeout: 10000 });
    await page.evaluate(() => document.fonts.ready);
    expect(await page.locator('.workspace-tabs-slot > div > .sess-tabs').count()).toBe(1);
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
            .querySelector('.files-workbench')!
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
            height: bar.height,
            bottom: bar.bottom,
            editorBottom: editor.bottom,
            containerBottom: document
              .querySelector('.files-workbench-content')!
              .getBoundingClientRect().bottom,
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
      expect(geometry.height / zoom, `height at ${zoom}`).toBeCloseTo(34, 0);
      expect(geometry.scrollHeight, `vertical overflow at ${zoom}`).toBeLessThanOrEqual(
        geometry.clientHeight + 1
      );
      expect(geometry.rowHeight / zoom).toBeLessThanOrEqual(34);
    }
    expect(pageErrors).toEqual([]);
    await page.screenshot({ path: '.vitest/office-statusbar.png' });
  } finally {
    await context.close();
  }
}, 60000);
