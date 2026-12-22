import { chromium, type Browser, type Locator } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildSessionGraphFixture } from './helpers/session-graph-browser.js';

let browser: Browser;
let fixture: Awaited<ReturnType<typeof buildSessionGraphFixture>>;
const html =
  '<!doctype html><meta charset="utf-8"><base href="http://session.test/"><div id="root"></div>';

function chevronDirection(path: Locator) {
  return path.evaluate((element: SVGPathElement) => {
    const length = element.getTotalLength();
    const matrix = element.getCTM()!;
    const start = element.getPointAtLength(0).matrixTransform(matrix);
    const end = element.getPointAtLength(length).matrixTransform(matrix);
    const tip = element.getPointAtLength(length / 2).matrixTransform(matrix);
    const x = tip.x - (start.x + end.x) / 2;
    const y = tip.y - (start.y + end.y) / 2;
    if (Math.abs(x) > Math.abs(y)) return x > 0 ? 'right' : 'left';
    return y > 0 ? 'down' : 'up';
  });
}

beforeAll(async () => {
  fixture = await buildSessionGraphFixture('tests/fixtures/session-tool-rows.tsx');
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
});

it.each([920, 390])(
  'aligns individual running tool rows with the reply at %i pixels',
  async (width) => {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    try {
      await page.setContent(html);
      await page.addStyleTag({ content: fixture.css });
      await page.addScriptTag({ content: fixture.script });
      const region = page.getByRole('region', { name: '正在执行的指令' });
      const reply = region.getByText('助手正文');
      await reply.waitFor();
      const baseline = (await reply.boundingBox())!.x;
      for (const label of ['编写文档', '执行命令', '打开网页']) {
        const row = region.getByRole('button', { name: label });
        expect((await row.boundingBox())!.x).toBeCloseTo(baseline, 0);
      }
      const command = (await region.getByRole('button', { name: '执行命令' }).boundingBox())!;
      const indicator = (await region.locator('[data-live-indicator]').boundingBox())!;
      expect(indicator.x).toBeGreaterThan(command.x);
      expect(indicator.y + indicator.height / 2).toBeCloseTo(command.y + command.height / 2, 0);
    } finally {
      await page.close();
    }
  }
);

it.each([920, 390])(
  'keeps permission actions inside expanded tool rows at %i pixels',
  async (width) => {
    const hasTouch = width === 390;
    const page = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width, height: 800 },
      hasTouch
    });
    try {
      await page.setContent(html);
      await page.addStyleTag({ content: fixture.css });
      await page.addScriptTag({ content: fixture.script });

      const commandGroup = page.getByRole('region', { name: '命令调用' });
      const group = commandGroup.getByRole('button', { name: '操作组：已执行 2 命令' });
      const row = page.getByRole('button', { name: '已执行长命令' });
      const shield = page.getByRole('button', { name: '权限审查记录' }).first();
      const tooltip = page.getByRole('tooltip');
      const body = commandGroup.locator('[data-step-process-body]');
      await group.click();
      await row.waitFor();

      expect(await body.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);

      const summary = page.getByRole('button', { name: '操作组：已查阅 1 项，调用 2 次工具' });
      const detailNames = page.getByRole('region', { name: '混合工具调用' }).getByText('编译项目');
      expect(await summary.getAttribute('aria-expanded')).toBe('true');
      expect(await detailNames.isVisible()).toBe(true);
      if (hasTouch) await summary.tap();
      else await summary.press('Enter');
      expect(await summary.getAttribute('aria-expanded')).toBe('false');
      expect(await detailNames.isVisible()).toBe(false);
      if (hasTouch) await summary.tap();
      else await summary.press('Enter');
      expect(await summary.getAttribute('aria-expanded')).toBe('true');
      expect(await detailNames.isVisible()).toBe(true);
      const opacity = () => shield.evaluate((element) => getComputedStyle(element).opacity);
      if (hasTouch) {
        await expect.poll(opacity).toBe('1');
        await shield.tap();
      } else {
        expect(await opacity()).toBe('0');
        const idleBounds = await row.boundingBox();
        await row.hover();
        await expect.poll(opacity).toBe('1');
        expect(await row.boundingBox()).toEqual(idleBounds);
        await shield.hover();
        await tooltip.waitFor();
        await group.hover();
        await expect.poll(opacity).toBe('0');
        await tooltip.waitFor({ state: 'hidden' });
        await row.focus();
        await page.keyboard.press('Tab');
        expect(await shield.evaluate((element) => element === document.activeElement)).toBe(true);
        await expect.poll(opacity).toBe('1');
      }
      await tooltip.waitFor();
      expect(await row.getAttribute('aria-expanded')).toBe('false');

      await row.press('Enter');
      const output = page.getByRole('region', { name: '执行输出' });
      expect(await output.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
      expect(
        await output.evaluate((element) => element.scrollHeight - element.clientHeight)
      ).toBeGreaterThan(0);
      expect(await body.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);

      const documents = page.getByRole('region', { name: '文档调用' });
      const changedName = documents.locator('.sess-change-file-name');
      expect(
        await changedName.evaluate((element) => element.scrollWidth - element.clientWidth)
      ).toBe(0);
      const documentGroup = documents.getByRole('button', { name: '操作组：已修改 1 文件' });
      const groupChevron = documentGroup.locator('[data-step-process-chevron] path');
      expect(await chevronDirection(groupChevron)).toBe('right');
      await documentGroup.click();
      expect(await chevronDirection(groupChevron)).toBe('down');
      const edit = documents.getByRole('button', { name: '编辑文档' });
      const editChevron = edit.locator('..').locator('[data-summary-chevron] path');
      expect(await chevronDirection(editChevron)).toBe('right');
      const file = documents.getByRole('button', { name: '旧站台的灯亮了 · 长文演示.docx' });
      const permission = documents.getByRole('button', { name: '权限审查记录' });
      const editBounds = (await edit.boundingBox())!;
      const fileBounds = (await file.boundingBox())!;
      const gap = fileBounds.x - editBounds.x - editBounds.width;
      expect(gap).toBeGreaterThan(0);
      expect(gap).toBeLessThanOrEqual(9);
      expect(
        Math.abs(fileBounds.y + fileBounds.height / 2 - (editBounds.y + editBounds.height / 2))
      ).toBeLessThan(1);
      expect((await permission.boundingBox())!.x).toBeGreaterThanOrEqual(
        fileBounds.x + fileBounds.width
      );
      const exportRow = documents.getByRole('button', { name: '导出文档，已完成' });
      expect(await exportRow.textContent()).toBe('导出文档已完成');
      expect(await exportRow.locator('[data-shimmer-decoration]').count()).toBe(0);

      if (hasTouch) await file.tap();
      else {
        await edit.focus();
        await page.keyboard.press('Tab');
        expect(await file.evaluate((element) => element === document.activeElement)).toBe(true);
        await page.keyboard.press('Enter');
      }
      expect(await documents.getByText('已打开文档预览').isVisible()).toBe(true);
      expect(await edit.getAttribute('aria-expanded')).toBe('false');
      if (hasTouch) await edit.tap();
      else await edit.press('Enter');
      expect(await edit.getAttribute('aria-expanded')).toBe('true');
      expect(await chevronDirection(editChevron)).toBe('down');
      if (hasTouch) await edit.tap();
      else await edit.press('Enter');
      expect(await chevronDirection(editChevron)).toBe('right');
    } finally {
      await page.close();
    }
  }
);
