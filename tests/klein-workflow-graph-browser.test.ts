import { afterAll, beforeAll, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright';
import { buildSessionGraphFixture } from './helpers/session-graph-browser.js';

let browser: Browser;
let script: string;
let css: string;
beforeAll(async () => {
  ({ script, css } = await buildSessionGraphFixture('tests/fixtures/klein-workflow-card.tsx'));
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
});

it.each([1100, 390])(
  'lays out an actionable dependency and folds its completed receipt at %i px',
  async (width) => {
    const page = await browser.newPage({
      viewport: { width, height: 800 },
      locale: 'zh-CN',
      hasTouch: width === 390
    });
    try {
      await page.route('http://workflow.test/', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><meta charset="utf-8"><div id="root"></div>'
        })
      );
      await page.goto('http://workflow.test/');
      await page.addStyleTag({ content: css });
      await page.addScriptTag({ content: script });
      const graph = page.getByRole('region', { name: '工作流图' });
      await graph.locator('.react-flow__edge-path').waitFor({ state: 'attached' });
      await page.evaluate(() => document.fonts.ready);
      const first = graph.getByRole('button', { name: /读取项目/ });
      const next = graph.getByRole('button', { name: /创建记录/ });
      await expect
        .poll(async () => {
          const a = await first.boundingBox(),
            b = await next.boundingBox(),
            frame = await graph.boundingBox();
          if (!a || !b || !frame) return false;
          return (
            a.x >= frame.x &&
            b.x + b.width <= frame.x + frame.width + 1 &&
            (width === 390 ? b.y > a.y + a.height : b.x > a.x + a.width)
          );
        })
        .toBe(true);
      // A straight SVG path has a zero-height or zero-width box. Sample the painted
      // midpoint against the same background with only the stroke hidden.
      const edge = graph.locator('.react-flow__edge-path');
      const clip = await edge.evaluate((element) => {
        const path = element as SVGPathElement;
        const point = path
          .getPointAtLength(path.getTotalLength() / 2)
          .matrixTransform(path.getScreenCTM()!);
        return { x: Math.round(point.x) - 3, y: Math.round(point.y) - 3, width: 7, height: 7 };
      });
      const painted = await page.screenshot({ clip });
      const mask = await page.addStyleTag({
        content: '.react-flow__edge-path { visibility: hidden; }'
      });
      expect(await page.screenshot({ clip })).not.toEqual(painted);
      await mask.evaluate((node) => node.parentNode?.removeChild(node));
      if (width === 390) await next.tap();
      else {
        await next.focus();
        await page.keyboard.press('Enter');
      }
      expect(await next.getAttribute('aria-pressed')).toBe('true');
      expect(await page.locator('dd').allTextContents()).toContain('record.read');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width
      );
      await page.goto('http://workflow.test/#completed');
      await page.reload();
      await page.addStyleTag({ content: css });
      await page.addScriptTag({ content: script });
      const toggle = page.getByRole('button', { name: /已完成 2\/2/ });
      expect(await toggle.getAttribute('aria-expanded')).toBe('false');
      await toggle.focus();
      await page.keyboard.press('Enter');
      await graph.locator('.react-flow__edge-path').waitFor({ state: 'attached' });
    } finally {
      await page.close();
    }
  }
);
