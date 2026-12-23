import { afterAll, beforeAll, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright';
import { buildSessionGraphFixture } from './helpers/session-graph-browser.js';

let browser: Browser;
let fixture: Awaited<ReturnType<typeof buildSessionGraphFixture>>;
beforeAll(async () => {
  fixture = await buildSessionGraphFixture('tests/fixtures/klein-workflow-card.tsx');
  browser = await chromium.launch();
}, 60_000);
afterAll(async () => {
  await browser?.close();
});

it.each([1100, 390])(
  'lays out the dependent steps and folds their completed receipt at %i px',
  async (width) => {
    const page = await browser.newPage({
      viewport: { width, height: 800 },
      locale: 'zh-CN',
      hasTouch: width === 390
    });
    try {
      await fixture.open(page);
      const trigger = page.getByRole('button', { name: /执行步骤.*等待你在原网页填写.*1\/2/ });
      const dialog = page.getByRole('dialog', { name: '执行步骤' });
      const steps = dialog.getByRole('list', { name: '节点状态' });
      const inspector = dialog.getByRole('region', { name: '步骤详情' });
      expect(await trigger.getAttribute('aria-expanded')).toBe('false');
      if (width === 390) await trigger.tap();
      else await trigger.press('Enter');
      await inspector.waitFor({ state: 'visible' });
      await page.evaluate(() => document.fonts.ready);
      const first = steps.getByRole('button', { name: /读取项目/ });
      const next = steps.getByRole('button', { name: /创建记录/ });
      const rows = steps.getByRole('listitem');
      expect(await rows.first().getAttribute('data-state')).toBe('completed');
      expect(await rows.last().getAttribute('data-state')).toBe('waiting_user');
      expect(await rows.last().innerText()).toContain('依赖');
      expect(await rows.last().innerText()).toContain('读取项目');
      expect(await dialog.getByText('还缺：标题').isVisible()).toBe(true);
      await expect
        .poll(async () => {
          const a = await first.boundingBox(),
            b = await next.boundingBox(),
            list = await steps.boundingBox(),
            details = await inspector.boundingBox(),
            frame = await dialog.boundingBox();
          if (!a || !b || !list || !details || !frame) return false;
          return (
            frame.x >= 0 &&
            frame.x + frame.width <= width + 1 &&
            (width === 390
              ? b.x >= a.x + a.width && details.y >= list.y + list.height
              : b.y >= a.y + a.height && details.x >= list.x + list.width)
          );
        })
        .toBe(true);
      if (width === 1100) {
        // Sample the dependency rail between the rows without touching either button.
        const clip = await rows.first().evaluate((row) => {
          const box = row.getBoundingClientRect();
          const rail = getComputedStyle(row, '::after');
          return {
            x: Math.round(box.left + parseFloat(rail.left)) - 2,
            y: Math.round(box.bottom - parseFloat(rail.bottom) - parseFloat(rail.height) / 2) - 2,
            width: 5,
            height: 5
          };
        });
        const painted = await page.screenshot({ clip });
        const mask = await page.addStyleTag({
          content: '.sess-workflow-steps > li[data-connected]::after { visibility: hidden; }'
        });
        expect(await page.screenshot({ clip })).not.toEqual(painted);
        await mask.evaluate((node) => node.parentNode?.removeChild(node));
      }
      if (width === 390) await first.tap();
      else await first.press('Enter');
      expect(await first.getAttribute('aria-pressed')).toBe('true');
      if (width === 390) await next.tap();
      else await next.press('Enter');
      expect(await next.getAttribute('aria-pressed')).toBe('true');
      expect(await inspector.locator('dd').allTextContents()).toContain('record.read');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width
      );
      if (width === 390) await dialog.getByRole('button', { name: '关闭' }).tap();
      else await next.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      expect(await trigger.getAttribute('aria-expanded')).toBe('false');
      await page.goto('http://session.test/#completed');
      await page.reload();
      const toggle = page.getByRole('button', { name: /执行步骤.*已完成 2\/2/ });
      expect(await toggle.getAttribute('aria-expanded')).toBe('false');
      await toggle.press('Enter');
      await steps.waitFor({ state: 'visible' });
      expect(await steps.locator('[data-state="completed"]').count()).toBe(2);
    } finally {
      await page.close();
    }
  }
);
