import { beforeAll, afterAll, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright';
import { build } from 'esbuild';
import { resolve } from 'node:path';

let browser: Browser;
let script: string;
let css: string;

beforeAll(async () => {
  const { outputFiles } = await build({
    entryPoints: ['tests/fixtures/session-task-graph.tsx'],
    bundle: true,
    write: false,
    outdir: 'out',
    jsx: 'automatic',
    conditions: ['browser'],
    loader: { '.png': 'dataurl', '.svg': 'dataurl' },
    alias: {
      '@keeco/components': resolve('src/client/components'),
      '@keeco/shared': resolve('src/client/shared')
    },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' }
  });
  script = outputFiles.find((file) => file.path.endsWith('.js'))!.text;
  css = outputFiles.find((file) => file.path.endsWith('.css'))!.text;
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
});

it.each([1100, 390])('opens task details from the card at %i pixels', async (width) => {
  const page = await browser.newPage({
    locale: 'zh-CN',
    viewport: { width, height: 800 },
    hasTouch: width === 390
  });
  try {
    await page.route('http://session.test/', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><meta charset="utf-8"><div id="root"></div>'
      })
    );
    await page.goto('http://session.test/');
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: script });
    await page.locator('summary').first().click();
    await page.getByRole('tab', { name: '依赖图' }).click();
    const failed = page.getByRole('button', { name: /publish/ });
    if (width === 390) await failed.tap();
    else await failed.click();
    const details = page.getByRole('region', { name: '任务详情' });
    expect(await details.innerText()).toContain('Missing attachment');
    const prepared = page.getByRole('button', { name: /prepare/ });
    await prepared.focus();
    await page.keyboard.press('Enter');
    expect(await details.innerText()).toContain('prepare');
    expect(await failed.getAttribute('aria-pressed')).toBe('false');
  } finally {
    await page.close();
  }
});
