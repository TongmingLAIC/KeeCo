import { afterAll, beforeAll, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright';
import { buildSessionGraphFixture } from './helpers/session-graph-browser.js';

let browser: Browser;
let script: string;
let css: string;
beforeAll(async () => {
  ({ script, css } = await buildSessionGraphFixture('tests/fixtures/session-sidebar-badge.tsx'));
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
});

it.each(['hover', 'focus'] as const)(
  'keeps both history groups clear of their badges on %s',
  async (interaction) => {
    const page = await browser.newPage({
      viewport: { width: 1100, height: 800 },
      deviceScaleFactor: 1
    });
    try {
      await page.route('http://sidebar.test/', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><meta charset="utf-8"><div id="root"></div>'
        })
      );
      await page.goto('http://sidebar.test/');
      await page.addStyleTag({ content: css });
      await page.addScriptTag({ content: script });
      await page.evaluate(() => document.fonts.ready);
      const rows = page.locator('.sess-history-entry');
      await rows.first().waitFor();
      for (const row of await rows.all()) {
        const label = row.locator('.sess-history-line');
        const start = await label.evaluate((node) => node.getBoundingClientRect().left);
        if (interaction === 'hover') await row.hover();
        else await row.focus();
        const badge = row.locator('.native-agent-badge');
        expect(await badge.isVisible()).toBe(true);
        const gap = await row.evaluate((element) => {
          const badge = element.querySelector('.native-agent-badge')!.getBoundingClientRect();
          const text = element.querySelector('.sess-history-line')!.getBoundingClientRect();
          return text.left - badge.right;
        });
        expect(gap).toBeGreaterThanOrEqual(4);
        expect(await label.evaluate((node) => node.getBoundingClientRect().left)).toBe(start);
        expect((await row.screenshot()).byteLength).toBeGreaterThan(0);
      }
    } finally {
      await page.close();
    }
  }
);
