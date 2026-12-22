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
    entryPoints: ['tests/fixtures/office-toolbar-colors.tsx'],
    bundle: true,
    write: false,
    format: 'iife',
    jsx: 'automatic',
    loader: { '.css': 'empty', '.svg': 'dataurl', '.png': 'dataurl' },
    conditions: ['browser'],
    alias: {
      '@keeco/components': resolve('src/client/components'),
      '@keeco/shared': resolve('src/client/shared')
    },
    define: {
      'process.env.NODE_ENV': '"production"',
      'import.meta.env': '{}',
      'import.meta.hot': 'undefined',
      'import.meta.url': '"http://localhost/"'
    }
  });
  const css = (
    await Promise.all(
      [
        'src/client/components/basic/Controls.css',
        'packages/plugins/src/modules/office/client/OfficeToolbarChrome.css',
        'packages/plugins/src/modules/office/client/OfficeWordChrome.css'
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

test('toolbar popover triggers remain visible in both themes during interaction', async () => {
  const page = await browser.newPage({
    viewport: { width: 900, height: 600 },
    deviceScaleFactor: 1
  });

  try {
    for (const mode of ['dark', 'light']) {
      await page.goto(`${origin}/?${mode}`);
      await page.evaluate(() => document.fonts.ready);

      for (const label of ['下划线', '底纹颜色', '文字颜色']) {
        const trigger = page.getByRole('button', { name: `${label} 更多选项`, exact: true });
        for (const state of ['idle', 'hover', 'focus', 'open']) {
          if (state === 'hover') await trigger.hover();
          if (state === 'focus') {
            await page.mouse.move(800, 500);
            await trigger.focus();
          }
          if (state === 'open') {
            await trigger.click();
            expect(await trigger.getAttribute('aria-expanded')).toBe('true');
            await page.mouse.move(800, 500);
          }
          expect(
            await trigger.locator('svg').evaluate((el) => el.getBoundingClientRect().width)
          ).toBeGreaterThanOrEqual(10);
          // Count painted foreground pixels in the real button screenshot.
          // Checking CSS alone misses an SVG squeezed to zero width.
          const png = await trigger.screenshot({ animations: 'disabled' });
          const painted = await page.evaluate(async (data) => {
            const image = new Image();
            image.src = `data:image/png;base64,${data}`;
            await image.decode();
            const canvas = document.createElement('canvas');
            canvas.width = image.width;
            canvas.height = image.height;
            const ctx = canvas.getContext('2d')!;
            ctx.drawImage(image, 0, 0);
            const rgba = ctx.getImageData(0, 0, image.width, image.height).data;
            const at = (x: number, y: number) => (y * image.width + x) * 4;
            const background = at(2, Math.floor(image.height / 2));
            let count = 0;
            for (let y = Math.floor(image.height / 2) - 4; y < image.height / 2 + 4; y++)
              for (let x = 3; x < image.width - 3; x++) {
                const i = at(x, y);
                if (
                  Math.max(
                    ...[0, 1, 2].map((c) => Math.abs(rgba[i + c]! - rgba[background + c]!))
                  ) > 60
                )
                  count++;
              }
            return count;
          }, png.toString('base64'));
          expect(painted, `${mode} ${label} ${state}: visible arrow pixels`).toBeGreaterThan(5);
        }
        await page.keyboard.press('Escape');
        expect(await trigger.getAttribute('aria-expanded')).toBe('false');
        expect(await trigger.evaluate((el) => document.activeElement === el)).toBe(true);
      }
    }
  } finally {
    await page.close();
  }
});

test('color panel actions highlight and open the custom palette beside their row', async () => {
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  try {
    for (const mode of ['dark', 'light']) {
      await page.goto(`${origin}/?${mode}`);
      await page.evaluate(() => document.fonts.ready);
      for (const [label, resetLabel] of [
        ['底纹颜色', '无底纹颜色'],
        ['文字颜色', '默认文字颜色']
      ] as const) {
        const trigger = page.getByRole('button', { name: `${label} 更多选项`, exact: true });
        await trigger.click();
        const reset = page.getByRole('button', { name: resetLabel, exact: true });
        const before = await reset.evaluate((el) => getComputedStyle(el).backgroundColor);
        await reset.hover();
        await expect
          .poll(() => reset.evaluate((el) => getComputedStyle(el).backgroundColor))
          .not.toBe(before);
        const more = page.getByRole('button', { name: `${label}更多颜色`, exact: true });
        const panel = page.getByRole('group', { name: `${label}色板`, exact: true });
        const wheel = await more.locator('.office-word-color-wheel').boundingBox();
        const bounds = await panel.boundingBox();
        expect(Math.abs(wheel!.x - bounds!.x)).toBeLessThanOrEqual(2);
        await more.click();
        const custom = page.getByRole('region', { name: `${label}更多颜色调色板` });
        await custom.waitFor();
        const picker = custom.locator(
          'xpath=ancestor::*[contains(@class,"ant-color-picker") and contains(@class,"ant-popover")][1]'
        );
        // The parent panel can still be animating when the row is first located.
        const position = async () => {
          const [popup, row] = await Promise.all([picker.boundingBox(), more.boundingBox()]);
          if (!popup || !row) throw new Error('Color picker and its trigger must be visible');
          return {
            horizontalGap: popup.x - row.x - row.width,
            verticalOffset: Math.abs(popup.y - row.y)
          };
        };
        await expect.poll(async () => (await position()).verticalOffset).toBeLessThanOrEqual(2);
        const { horizontalGap, verticalOffset } = await position();
        expect(horizontalGap).toBeGreaterThanOrEqual(0);
        expect(horizontalGap).toBeLessThanOrEqual(20);
        expect(verticalOffset).toBeLessThanOrEqual(2);
        await custom.getByRole('textbox').focus();
        await page.keyboard.press('Escape');
        expect(await more.evaluate((el) => document.activeElement === el)).toBe(true);
        await page.keyboard.press('Escape');
      }
    }
  } finally {
    await page.close();
  }
});
