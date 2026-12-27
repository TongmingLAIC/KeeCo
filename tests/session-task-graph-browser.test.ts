import { beforeAll, afterAll, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright';
import { buildSessionGraphFixture } from './helpers/session-graph-browser.js';

let browser: Browser;
let fixture: Awaited<ReturnType<typeof buildSessionGraphFixture>>;

beforeAll(async () => {
  fixture = await buildSessionGraphFixture('tests/fixtures/session-task-graph.tsx');
  browser = await chromium.launch();
}, 60_000);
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
    await fixture.open(page);
    await page.locator('summary').first().click();
    await page.getByRole('tab', { name: '依赖图' }).click();
    const failed = page.getByRole('button', { name: /publish/ });
    if (width === 390) await failed.tap();
    else await failed.click();
    const details = page.getByRole('region', { name: '任务详情' });
    const detailText = await details.innerText();
    expect(detailText).toContain('子任务未能完成。');
    expect(detailText).not.toContain('Missing attachment');
    const prepared = page.getByRole('button', { name: /prepare/ });
    await prepared.focus();
    await page.keyboard.press('Enter');
    expect(await details.innerText()).toContain('prepare');
    expect(await failed.getAttribute('aria-pressed')).toBe('false');
  } finally {
    await page.close();
  }
});
