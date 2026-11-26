import { afterAll, beforeAll, expect, test } from 'vitest';
import { build } from 'esbuild';
import { chromium, type Browser } from 'playwright';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { resolve } from 'node:path';

let browser: Browser;
let server: Server;
let origin: string;

beforeAll(async () => {
  const bundle = await build({
    entryPoints: ['tests/fixtures/kee-composer.tsx'],
    bundle: true,
    write: false,
    outfile: 'fixture.js',
    format: 'iife',
    jsx: 'automatic',
    conditions: ['browser'],
    alias: { '@keeco/shared': resolve('src/client/shared') },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' }
  });
  const script = bundle.outputFiles.find((file) => file.path.endsWith('.js'))!.text;
  const css = bundle.outputFiles.find((file) => file.path.endsWith('.css'))!.text;
  server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(
      `<style>${css}\nbody{margin:0}*{box-sizing:border-box}</style><div id="root"></div><script>${script}</script>`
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
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
});

test.each(['light', 'dark'])(
  'Kee %s composer uses one focus surface without outlining the textarea',
  async (mode) => {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 600 },
      deviceScaleFactor: 1
    });
    try {
      await page.goto(`${origin}/?mode=${mode}`);
      const input = page.getByRole('textbox', { name: 'message' });
      await input.waitFor();
      await page.evaluate(() => document.fonts.ready);
      const surface = page.locator('.agent-home-composer');
      const unfocusedShadow = await surface.evaluate((el) => getComputedStyle(el).boxShadow);
      const unfocusedBorder = await surface.evaluate((el) => getComputedStyle(el).borderTopColor);
      await input.focus();
      await input.fill('测试输入');
      // The rounded composer owns focus feedback; the inner textarea must not draw another box.
      expect(await input.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe('none');
      expect(await input.evaluate((el) => getComputedStyle(el).borderTopWidth)).toBe('0px');
      expect(await surface.evaluate((el) => getComputedStyle(el).boxShadow)).not.toBe('none');
      await expect
        .poll(() => surface.evaluate((el) => getComputedStyle(el).borderTopColor))
        .not.toBe(unfocusedBorder);
      await page.keyboard.press('Tab');
      const add = page.getByRole('button', { name: '添加' });
      expect(await add.evaluate((el) => el === document.activeElement)).toBe(true);
      expect(await add.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe('solid');
      await page.locator('#outside').focus();
      expect(await surface.evaluate((el) => getComputedStyle(el).boxShadow)).toBe(unfocusedShadow);
      expect(await input.inputValue()).toBe('测试输入');
    } finally {
      await page.close();
    }
  }
);
