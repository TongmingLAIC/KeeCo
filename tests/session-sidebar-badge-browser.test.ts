import { afterAll, beforeAll, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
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

async function loadSidebar(page: Page) {
  await page.route('http://sidebar.test/', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><meta charset="utf-8"><div id="root" class="unified-workspace-frame"></div>'
    })
  );
  await page.goto('http://sidebar.test/');
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: script });
  await page.locator('.sess-history-entry').first().waitFor();
  await page.evaluate(() => document.fonts.ready);
}

it('keeps the device picker at the bottom when the last history entry disappears', async () => {
  const page = await browser.newPage();
  try {
    await loadSidebar(page);
    const sidebar = page.locator('.sess-history-column');
    const checkPosition = async () => {
      const { top, bottom } = await sidebar.evaluate((column) => {
        const bounds = column.getBoundingClientRect();
        return {
          top: column.querySelector('.sess-new-session')!.getBoundingClientRect().top - bounds.top,
          bottom:
            bounds.bottom -
            column.querySelector('.session-device-picker')!.getBoundingClientRect().bottom
        };
      });
      expect(top).toBeLessThan(32);
      expect(bottom).toBe(0);
    };
    await checkPosition();
    await sidebar.locator('.sess-history-scroll').evaluate((list) => list.replaceChildren());
    await checkPosition();
  } finally {
    await page.close();
  }
});

it.each(['hover', 'focus'] as const)(
  'keeps both history groups clear of their badges on %s',
  async (interaction) => {
    const page = await browser.newPage({
      viewport: { width: 1100, height: 800 },
      deviceScaleFactor: 1
    });
    try {
      await loadSidebar(page);
      const rows = page.locator('.sess-history-entry');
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
