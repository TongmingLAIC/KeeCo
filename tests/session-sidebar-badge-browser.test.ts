import { afterAll, beforeAll, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import { buildSessionGraphFixture } from './helpers/session-graph-browser.js';

let browser: Browser;
let fixture: Awaited<ReturnType<typeof buildSessionGraphFixture>>;
beforeAll(async () => {
  fixture = await buildSessionGraphFixture('tests/fixtures/session-sidebar-badge.tsx');
  browser = await chromium.launch();
}, 60_000);
afterAll(async () => {
  await browser?.close();
});

async function loadSidebar(page: Page) {
  await fixture.open(page, '<div id="root" class="unified-workspace-frame"></div>');
  await page.locator('.sess-history-entry').first().waitFor();
  await page.evaluate(() => document.fonts.ready);
  // A fresh page reports the pointer at the viewport origin, which the first layout
  // resolves onto the first row; park it outside the sidebar and let the hover
  // transitions finish before a resting position is measured.
  await page.mouse.move(1000, 700);
  await page.evaluate(() =>
    Promise.all(document.getAnimations().map((animation) => animation.finished))
  );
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
  'makes room for the badge of a flush title and holds a nested one still on %s',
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
        if (interaction === 'hover') {
          // Hovering also reserves room for the row actions on the right, so a
          // scroll-into-view hover would shift the whole column; the pointer alone
          // isolates the leading-edge shift under test.
          const box = (await row.boundingBox())!;
          await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        } else await row.focus();
        const nested = await row.evaluate((node) => !!node.closest('.sess-project-children'));
        const shift = () =>
          label.evaluate((node, from) => node.getBoundingClientRect().left - from, start);
        await expect.poll(shift).toBe(nested ? 0 : 28);
        expect(await row.locator('.native-agent-badge img').isVisible()).toBe(true);
        const gap = await row.evaluate((element) => {
          const badge = element.querySelector('.native-agent-badge')!.getBoundingClientRect();
          const text = element.querySelector('.sess-history-line')!.getBoundingClientRect();
          return text.left - badge.right;
        });
        expect(gap).toBeGreaterThanOrEqual(4);
        expect((await row.screenshot()).byteLength).toBeGreaterThan(0);
      }
    } finally {
      await page.close();
    }
  }
);
