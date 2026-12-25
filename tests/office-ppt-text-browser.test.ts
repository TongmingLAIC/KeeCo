import { afterAll, beforeAll, expect, test } from 'vitest';
import { build } from 'esbuild';
import { chromium, type Browser } from 'playwright';
import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { renderText, type DisplayParagraph } from '../packages/office-kernel/src/text.js';
import { draftParagraphs } from '../packages/plugins/src/modules/office/client/officePptTextLayout.js';

const documentStart = process.platform === 'darwin' ? 'Meta+ArrowUp' : 'Control+Home';

let browser: Browser;
let server: Server;
let origin: string;

test('previews Shift+Enter compactly and Enter at paragraph spacing before acknowledgement', async () => {
  const page = await browser.newPage();
  try {
    await page.goto(`${origin}/?scripted=1`);
    await page.locator('#toggle').click();
    await page.locator('[data-office-text-editor]').waitFor();
    await page.keyboard.press(documentStart);
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Shift+Enter');
    await expect.poll(() => page.locator('#draft').textContent()).toBe('A\nBCD');
    const readGaps = () =>
      page.locator('.office-ppt-scene text[data-line-index]').evaluateAll((nodes) =>
        nodes.map((node) => ({
          y: Number(node.getAttribute('y')),
          height:
            Number(node.getAttribute('data-line-height')) *
            Number(node.getAttribute('data-font-size')),
          paragraph: node.getAttribute('data-paragraph-index')
        }))
      );
    const soft = await readGaps();
    expect(soft).toHaveLength(2);
    expect(soft[0]!.paragraph).toBe(soft[1]!.paragraph);
    expect((soft[1]!.y - soft[0]!.y) / soft[0]!.height).toBeCloseTo(0.75);
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Enter');
    await expect.poll(() => page.locator('#draft').textContent()).toBe('A\nB\nCD');
    const mixed = await readGaps();
    expect(mixed).toHaveLength(3);
    expect((mixed[1]!.y - mixed[0]!.y) / mixed[0]!.height).toBeCloseTo(0.75);
    expect((mixed[2]!.y - mixed[1]!.y) / mixed[1]!.height).toBeCloseTo(1);
    const before = await page.locator('.office-ppt-scene').screenshot();
    await page.locator('#ack').click();
    expect(await page.locator('.office-ppt-scene').screenshot()).toEqual(before);
  } finally {
    await page.close();
  }
});

test('keeps the native soft-break baseline compact in the optimistic text draft', async () => {
  const page = await browser.newPage();
  try {
    const source: DisplayParagraph[] = [
      {
        align: 'left',
        level: 0,
        softBreakOffsets: [3],
        runs: [{ text: '输入3\n42文字', fontSizePt: 18, latin: 'Arial', ea: '微软雅黑' }]
      }
    ];
    const draft = draftParagraphs(source, '输入3\n42文字\n新增段落');
    expect(draft).toHaveLength(2);
    expect(draft[0]!.softBreakOffsets).toEqual([3]);
    expect(draft[1]!.softBreakOffsets).toBeUndefined();
    const beforeSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="420" height="180" viewBox="0 0 420 180">${renderText(source, 10, 10, 400, 160, 't', 1)}</svg>`;
    const draftSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="420" height="180" viewBox="0 0 420 180">${renderText(draft, 10, 10, 400, 160, 't', 1)}</svg>`;
    await page.setContent(`<div id="before">${beforeSvg}</div><div id="draft">${draftSvg}</div>`);
    const baselines = await page.evaluate(() => {
      const read = (id: string) =>
        [...document.querySelectorAll(`#${id} text[data-line-index]`)].map((line) => ({
          y: Number(line.getAttribute('y')),
          lineHeight:
            Number(line.getAttribute('data-line-height')) *
            Number(line.getAttribute('data-font-size'))
        }));
      return { before: read('before'), draft: read('draft') };
    });
    expect(baselines.before).toHaveLength(2);
    expect(baselines.draft).toHaveLength(3);
    const sourceGap = baselines.before[1]!.y - baselines.before[0]!.y;
    const draftSoftGap = baselines.draft[1]!.y - baselines.draft[0]!.y;
    const draftParagraphGap = baselines.draft[2]!.y - baselines.draft[1]!.y;
    expect(draftSoftGap).toBe(sourceGap);
    expect(draftSoftGap / baselines.draft[0]!.lineHeight).toBeCloseTo(0.75);
    expect(draftParagraphGap / baselines.draft[1]!.lineHeight).toBeCloseTo(1);
    const screenshot = await page.locator('#draft svg').screenshot();
    const darkPixelRows = await page.evaluate(async (png) => {
      const image = new Image();
      image.src = `data:image/png;base64,${png}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d')!;
      context.drawImage(image, 0, 0);
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
      return Array.from({ length: canvas.height }, (_, y) => {
        let count = 0;
        for (let x = 0; x < canvas.width; x++) {
          const offset = (y * canvas.width + x) * 4;
          if (pixels[offset + 3]! > 0 && pixels[offset]! < 120 && pixels[offset + 1]! < 120)
            count++;
        }
        return count;
      }).filter((count) => count > 2).length;
    }, screenshot.toString('base64'));
    expect(darkPixelRows).toBeGreaterThan(8);
  } finally {
    await page.close();
  }
});

test('keeps the highlight palette closed after picking, saving, outside dismissal and rerender', async () => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(`${origin}/?picker=1`);
    const trigger = page.getByRole('button', { name: '高亮', exact: true });
    const palette = page.getByRole('listbox', { name: '文本高亮颜色' });
    await trigger.click();
    await palette.getByRole('option', { name: '#FADB14', exact: true }).click();
    await expect.poll(() => palette.isVisible()).toBe(false);
    expect(await trigger.isDisabled()).toBe(true);
    await page.locator('#finish-save').click();
    expect(await trigger.isEnabled()).toBe(true);
    expect(await palette.isVisible()).toBe(false);
    await trigger.click();
    expect(
      await palette
        .getByRole('option', { name: '#FADB14', exact: true })
        .getAttribute('aria-selected')
    ).toBe('true');
    await page.locator('#outside').click();
    await expect.poll(() => palette.isVisible()).toBe(false);
    await page.locator('#finish-save').click();
    expect(await palette.isVisible()).toBe(false);
    await trigger.click();
    await palette.getByRole('option', { name: '无高亮', exact: true }).click();
    await page.locator('#finish-save').click();
    expect(await palette.isVisible()).toBe(false);
    expect(await page.locator('#color').textContent()).toBe('transparent');
  } finally {
    await context.close();
  }
});

test('scales partial highlight bounds with the SVG image viewport used by slide thumbnails', async () => {
  const page = await browser.newPage();
  try {
    for (const align of ['left', 'center', 'right'] as const) {
      const text = renderText(
        [
          {
            align,
            level: 0,
            runs: [
              { text: '前文 ', fontSizePt: 24, latin: 'Arial', ea: 'Noto Sans CJK SC' },
              {
                text: '高亮 text',
                fontSizePt: 24,
                latin: 'Arial',
                ea: 'Noto Sans CJK SC',
                highlightColor: '#ffff00'
              },
              { text: ' 后文', fontSizePt: 24, latin: 'Arial', ea: 'Noto Sans CJK SC' }
            ]
          }
        ],
        20,
        40,
        560,
        160,
        't',
        1
      );
      // Isolate background pixels: at thumbnail size dark glyph antialiasing
      // otherwise hides the yellow edge pixels we need to measure.
      const background = text.replace(/<text[^>]*data-paragraph-index[^>]*>[\s\S]*?<\/text>/g, '');
      const bounds = [];
      for (const scale of [1, 0.25, 0.15]) {
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 240" width="600" height="240">${background}</svg>`;
        // Match the actual filmstrip: intrinsic slide-size SVG, rendered as an
        // img with CSS width:100% inside a narrow thumbnail container.
        await page.setContent(
          `<style>body{margin:0}</style><div style="width:${600 * scale}px"><img style="display:block;width:100%;height:auto" src="data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}" /></div>`
        );
        await page.locator('img').evaluate((image) => (image as HTMLImageElement).decode());
        const screenshot = await page.locator('img').screenshot();
        bounds.push(
          await page.evaluate(async (png) => {
            const image = new Image();
            image.src = `data:image/png;base64,${png}`;
            await image.decode();
            const canvas = document.createElement('canvas');
            canvas.width = image.naturalWidth;
            canvas.height = image.naturalHeight;
            const ctx = canvas.getContext('2d')!;
            ctx.drawImage(image, 0, 0);
            const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
            let left = canvas.width,
              right = -1,
              top = canvas.height,
              bottom = -1;
            for (let y = 0; y < canvas.height; y++)
              for (let x = 0; x < canvas.width; x++) {
                const i = (y * canvas.width + x) * 4;
                if (
                  data[i]! > 240 &&
                  data[i + 1]! > 240 &&
                  data[i + 2]! < 15 &&
                  data[i + 3]! > 128
                ) {
                  left = Math.min(left, x);
                  right = Math.max(right, x);
                  top = Math.min(top, y);
                  bottom = Math.max(bottom, y);
                }
              }
            return { left, right, top, bottom };
          }, screenshot.toString('base64'))
        );
      }
      const original = bounds[0]!;
      for (const [index, scale] of [0.25, 0.15].entries()) {
        const miniature = bounds[index + 1]!;
        expect(miniature.right).toBeGreaterThan(miniature.left);
        for (const edge of ['left', 'right', 'top', 'bottom'] as const)
          expect(Math.abs(miniature[edge] - original[edge] * scale)).toBeLessThanOrEqual(2);
      }
    }
  } finally {
    await page.close();
  }
});

test('paints solid highlight rectangles only behind highlighted runs, tracking scripts and spacing', async () => {
  const page = await browser.newPage();
  try {
    for (const align of ['left', 'center', 'right'] as const) {
      for (const autofitScale of [1, 0.75]) {
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="140">${renderText(
          [
            {
              align,
              level: 0,
              runs: [
                {
                  text: 'HH HH',
                  fontSizePt: 24,
                  latin: 'Arial',
                  characterSpacingPt: 1.5,
                  highlightColor: '#ffff00'
                },
                { text: ' HH ', fontSizePt: 24, latin: 'Arial' },
                {
                  text: 'HH',
                  fontSizePt: 18,
                  latin: 'Arial',
                  baseline: 30000,
                  highlightColor: '#00ff00'
                },
                {
                  text: 'HH',
                  fontSizePt: 18,
                  latin: 'Arial',
                  baseline: -25000,
                  highlightColor: '#ffff00'
                }
              ]
            }
          ],
          20,
          35,
          360,
          100,
          't',
          autofitScale
        )}</svg>`;
        await page.setContent(svg);
        await page.evaluate(() => document.fonts.ready);
        const samples = await page.evaluate(async () => {
          const spans = [...document.querySelectorAll<SVGTSpanElement>('[data-text-start]')];
          const ranges = spans.map((span) => ({
            start: span.getStartPositionOfChar(0).x,
            end: span.getEndPositionOfChar(span.getNumberOfChars() - 1).x,
            fontSize: Number(span.getAttribute('font-size'))
          }));
          const svg = document.querySelector('svg')!.cloneNode(true) as SVGSVGElement;
          for (const text of svg.querySelectorAll('text'))
            if (text.getAttribute('data-office-decoration') !== 'highlight') text.remove();
          const image = new Image();
          image.src = `data:image/svg+xml,${encodeURIComponent(new XMLSerializer().serializeToString(svg))}`;
          await image.decode();
          const canvas = document.createElement('canvas');
          canvas.width = 400;
          canvas.height = 140;
          const ctx = canvas.getContext('2d')!;
          ctx.drawImage(image, 0, 0);
          const { data } = ctx.getImageData(0, 0, 400, 140);
          return ranges.map((range) => {
            const columns: number[][] = [];
            for (let x = Math.ceil(range.start + 1); x < Math.floor(range.end - 1); x++) {
              const ys: number[] = [];
              for (let y = 0; y < 140; y++) if (data[(y * 400 + x) * 4 + 3]! > 128) ys.push(y);
              columns.push(ys);
            }
            const x = Math.floor((range.start + range.end) / 2);
            const y = columns.find((column) => column.length)?.[0];
            const pixel =
              y === undefined
                ? []
                : Array.from(data.slice((y * 400 + x) * 4, (y * 400 + x) * 4 + 3));
            return { ...range, columns, pixel };
          });
        });
        expect(samples).toHaveLength(4);
        expect(samples[1]!.columns.every((column) => column.length === 0)).toBe(true);
        expect(samples[0]!.pixel).toEqual([255, 255, 0]);
        expect(samples[2]!.pixel).toEqual([0, 255, 0]);
        expect(samples[3]!.pixel).toEqual([255, 255, 0]);
        for (const index of [0, 2, 3]) {
          const sample = samples[index]!;
          expect(sample.columns.length).toBeGreaterThan(0);
          const first = sample.columns[0]!;
          expect(first.length).toBeGreaterThan(sample.fontSize * 0.9);
          expect(first.length).toBeLessThan(sample.fontSize * 1.4);
          for (const column of sample.columns) expect(column).toEqual(first);
        }
        expect(samples[2]!.columns[0]![0]).toBeLessThan(samples[3]!.columns[0]![0]!);
      }
    }
  } finally {
    await page.close();
  }
});

test('keeps highlight pixels unchanged on entering editing and retains them after Enter, copying and acknowledgement', async () => {
  const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
  try {
    const page = await context.newPage();
    await page.goto(`${origin}/?scripted=1&spacing=1.5&highlight=%23ffff00&rotation=15&scale=1.5`);
    const highlights = page.locator('.office-ppt-scene [data-office-decoration="highlight"]');
    await highlights.waitFor();
    await page.evaluate(() => document.fonts.ready);
    const board = page.locator('.office-ppt-board');
    const before = await board.screenshot();
    await page.locator('#toggle').click();
    await page.locator('[data-office-text-editor]').waitFor();
    expect(await board.screenshot()).toEqual(before);
    await page.locator('#select').click();
    await page.keyboard.press('ControlOrMeta+c');
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('AB');
    expect(await page.locator('.office-ppt-text-selection polygon').count()).toBe(2);
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Enter');
    await expect.poll(() => page.locator('#draft').textContent()).toBe('AB\nCD');
    expect(await highlights.count()).toBe(2);
    await page.locator('#ack').click();
    expect(await highlights.count()).toBe(2);
    expect(
      (await page.locator('.office-ppt-scene [data-text-start]').allTextContents()).join('')
    ).toBe('ABCD');
  } finally {
    await context.close();
  }
});

test('does not obscure prior-line glyphs with highlight backgrounds at tight line spacing', async () => {
  const page = await browser.newPage();
  try {
    const render = (highlightColor: string) =>
      `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="160">${renderText(
        [
          {
            align: 'left',
            level: 0,
            lineSpacing: 0.85,
            runs: [
              {
                text: 'Hgyp\nHgyp\nHgyp',
                latin: 'Arial',
                fontSizePt: 24,
                color: '#000000',
                highlightColor
              }
            ]
          }
        ],
        20,
        20,
        260,
        140,
        't',
        1
      )}</svg>`;
    const preserved = await page.evaluate(
      async ([plain, highlighted]) => {
        const raster = async (svg: string) => {
          const image = new Image();
          image.src = `data:image/svg+xml,${encodeURIComponent(svg)}`;
          await image.decode();
          const canvas = document.createElement('canvas');
          canvas.width = 300;
          canvas.height = 160;
          const ctx = canvas.getContext('2d')!;
          ctx.drawImage(image, 0, 0);
          return ctx.getImageData(0, 0, 300, 160).data;
        };
        const before = await raster(plain!);
        const after = await raster(highlighted!);
        let opaqueGlyphPixels = 0;
        let lost = 0;
        for (let i = 0; i < before.length; i += 4)
          if (
            before[i] === 0 &&
            before[i + 1] === 0 &&
            before[i + 2] === 0 &&
            before[i + 3] === 255
          ) {
            opaqueGlyphPixels++;
            if (after[i] !== 0 || after[i + 1] !== 0 || after[i + 2] !== 0 || after[i + 3] !== 255)
              lost++;
          }
        return { opaqueGlyphPixels, lost };
      },
      [render('transparent'), render('#ffff00')]
    );
    expect(preserved.opaqueGlyphPixels).toBeGreaterThan(100);
    expect(preserved.lost).toBe(0);
  } finally {
    await page.close();
  }
});

test('paints glyph gaps that expand and contract with character spacing in points', async () => {
  const page = await browser.newPage();
  try {
    for (const autofitScale of [1, 0.75]) {
      const widths: number[] = [];
      for (const characterSpacingPt of [-1.5, 0, 1.5]) {
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="100">${renderText(
          [
            {
              align: 'left',
              level: 0,
              runs: [{ text: 'HHHH', fontSizePt: 24, latin: 'Arial', characterSpacingPt }]
            }
          ],
          20,
          20,
          360,
          80,
          't',
          autofitScale
        )}</svg>`;
        const width = await page.evaluate(async (svg) => {
          const image = new Image();
          image.src = `data:image/svg+xml,${encodeURIComponent(svg)}`;
          await image.decode();
          const canvas = document.createElement('canvas');
          canvas.width = 400;
          canvas.height = 100;
          const ctx = canvas.getContext('2d')!;
          ctx.drawImage(image, 0, 0);
          const { data } = ctx.getImageData(0, 0, 400, 100);
          const columns: number[] = [];
          for (let x = 0; x < 400; x++)
            for (let y = 0; y < 100; y++)
              if (data[(y * 400 + x) * 4 + 3]! > 128) {
                columns.push(x);
                break;
              }
          return columns.length ? columns.at(-1)! - columns[0]! + 1 : 0;
        }, svg);
        expect(width).toBeGreaterThan(0);
        widths.push(width);
      }
      // Four identical glyphs have three internal gaps; tolerate one pixel of
      // font rasterization while requiring the requested point-based advance.
      const expectedAdvance = 3 * 1.5 * 1.333 * autofitScale;
      expect(Math.abs(widths[1]! - widths[0]! - expectedAdvance)).toBeLessThanOrEqual(1);
      expect(Math.abs(widths[2]! - widths[1]! - expectedAdvance)).toBeLessThanOrEqual(1);
    }
  } finally {
    await page.close();
  }
});

test('keeps character spacing through scene sanitization, editing, newline drafts and acknowledgement', async () => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(`${origin}/?scripted=1&spacing=3`);
    const spans = page.locator('.office-ppt-scene [data-text-start]');
    await spans.first().waitFor();
    const spacing = () =>
      spans.evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node).letterSpacing));
    expect(await spacing()).toEqual(['3.999px', '3.999px', '3.999px', '3.999px']);
    const board = page.locator('.office-ppt-board');
    await page.evaluate(() => document.fonts.ready);
    const before = await board.screenshot();
    await page.locator('#toggle').click();
    await page.locator('[data-office-text-editor]').waitFor();
    expect(await board.screenshot()).toEqual(before);
    await page.keyboard.press(documentStart);
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Enter');
    await expect.poll(() => page.locator('#draft').textContent()).toBe('A\nBCD');
    expect(await spacing()).toEqual(['3.999px', '3.999px', '3.999px', '3.999px']);
    await page.locator('#ack').click();
    expect(await spacing()).toEqual(['3.999px', '3.999px', '3.999px', '3.999px']);
  } finally {
    await context.close();
  }
});

test('paints continuous underlines on the normal baseline across superscript and subscript', async () => {
  const page = await browser.newPage();
  try {
    for (const [align, autofitScale] of [
      ['left', 1],
      ['center', 1],
      ['right', 1],
      ['left', 0.75]
    ] as const) {
      // Hide only glyph ink below, keeping decoration pixels visible. The middle
      // pieces carry real baseline shifts and mixed character formatting.
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="120">${renderText(
        [
          {
            align,
            level: 0,
            runs: [
              { text: 'HH', fontSizePt: 24, underline: true },
              { text: 'HH', fontSizePt: 18, underline: true, baseline: 30000, bold: true },
              { text: 'HH', fontSizePt: 18, underline: true, baseline: -25000, italic: true },
              { text: 'HH', fontSizePt: 24, underline: true }
            ]
          }
        ],
        20,
        20,
        360,
        100,
        't',
        autofitScale
      )}</svg>`;
      const rows = await page.evaluate(async (svg) => {
        const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
        for (const span of doc.querySelectorAll('[data-text-start]'))
          span.setAttribute('fill-opacity', '0');
        svg = new XMLSerializer().serializeToString(doc);
        const image = new Image();
        image.src = `data:image/svg+xml,${encodeURIComponent(svg)}`;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 120;
        const ctx = canvas.getContext('2d')!;
        ctx.drawImage(image, 0, 0);
        const { data } = ctx.getImageData(0, 0, 400, 120);
        const rows: Array<{
          y: number;
          left: number;
          right: number;
          count: number;
          width: number;
        }> = [];
        for (let y = 0; y < 120; y++) {
          const xs = [];
          for (let x = 0; x < 400; x++) if (data[(y * 400 + x) * 4 + 3]! > 128) xs.push(x);
          if (xs.length)
            rows.push({
              y,
              left: xs[0]!,
              right: xs.at(-1)!,
              count: xs.length,
              width: xs.at(-1)! - xs[0]! + 1
            });
        }
        return rows;
      }, svg);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.length).toBeLessThanOrEqual(4);
      // Every painted row must span all runs, so script text cannot introduce
      // a thinner section even when the text is automatically scaled.
      expect(rows.every((row) => row.count === row.width && row.width > 100)).toBe(true);
      expect(
        rows.every(
          (row) =>
            Math.abs(row.left - rows[0]!.left) <= 1 && Math.abs(row.right - rows[0]!.right) <= 1
        )
      ).toBe(true);
      expect(rows.every((row) => row.y > 51 && row.y < 61)).toBe(true);
    }
  } finally {
    await page.close();
  }
});

test('leaves visible space below normal glyphs including descenders before the underline', async () => {
  const page = await browser.newPage();
  try {
    for (const [fontSizePt, autofitScale] of [
      [18, 1],
      [24, 1],
      [36, 1],
      [24, 0.75]
    ] as const) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="160">${renderText(
        [
          {
            align: 'left',
            level: 0,
            runs: [{ text: 'Hgyp', latin: 'Arial', fontSizePt, underline: true }]
          }
        ],
        20,
        20,
        360,
        140,
        't',
        autofitScale
      )}</svg>`;
      const bounds = await page.evaluate(async (svg) => {
        const rasterBounds = async (decoration: boolean) => {
          const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
          for (const text of doc.querySelectorAll('text'))
            if (text.hasAttribute('data-office-decoration') !== decoration) text.remove();
          const image = new Image();
          image.src = `data:image/svg+xml,${encodeURIComponent(new XMLSerializer().serializeToString(doc))}`;
          await image.decode();
          const canvas = document.createElement('canvas');
          canvas.width = 400;
          canvas.height = 160;
          const ctx = canvas.getContext('2d')!;
          ctx.drawImage(image, 0, 0);
          const { data } = ctx.getImageData(0, 0, 400, 160);
          const ys: number[] = [];
          for (let y = 0; y < 160; y++)
            for (let x = 0; x < 400; x++)
              if (data[(y * 400 + x) * 4 + 3]! > 128) {
                ys.push(y);
                break;
              }
          return { count: ys.length, top: Math.min(...ys), bottom: Math.max(...ys) };
        };
        return { glyphs: await rasterBounds(false), underline: await rasterBounds(true) };
      }, svg);
      expect(bounds.glyphs.count).toBeGreaterThan(0);
      expect(bounds.underline.count).toBeGreaterThan(0);
      expect(bounds.underline.top - bounds.glyphs.bottom - 1).toBeGreaterThanOrEqual(1);
    }
  } finally {
    await page.close();
  }
});
beforeAll(async () => {
  const bundle = await build({
    entryPoints: ['tests/fixtures/ppt-text-editor.tsx'],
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
      'import.meta.url': '"http://localhost/"'
    }
  });
  const css = await readFile('packages/plugins/src/modules/office/client/OfficeEditor.css', 'utf8');
  const html = `<style>${css}\nbody{margin:0}.office-ppt-scene{width:100%;height:100%}.office-ppt-text-caret{visibility:hidden}output{display:none}</style><div id="root"></div><script>${bundle.outputFiles[0]!.text}</script>`;
  server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(html);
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
  if (server)
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
});

test('keeps identical painted pixels and text nodes when toggling editing across scales and anchors', async () => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    for (const [scale, anchor, rotation] of [
      [0.5, 't', 0],
      [1, 'ctr', 0],
      [1.5, 'b', 0],
      [1, 't', 15]
    ] as const) {
      await page.goto(`${origin}/?scale=${scale}&anchor=${anchor}&rotation=${rotation}`);
      await page.locator('.office-ppt-scene text').first().waitFor();
      await page.evaluate(() => document.fonts.ready);
      const board = page.locator('.office-ppt-board');
      const before = await board.screenshot();
      await page.evaluate(() =>
        Object.assign(window, {
          originalNodes: [...document.querySelectorAll('.office-ppt-scene text')]
        })
      );
      await page.locator('#toggle').click();
      await page.locator('[data-office-text-editor]').waitFor();
      expect(await board.screenshot()).toEqual(before);
      expect(
        await page.evaluate(() => {
          const previous = (window as unknown as { originalNodes: Element[] }).originalNodes;
          return [...document.querySelectorAll('.office-ppt-scene text')].every(
            (node, index) => node === previous[index]
          );
        })
      ).toBe(true);
      await page.locator('#toggle').click();
      expect(await board.screenshot()).toEqual(before);
    }
  } finally {
    await context.close();
  }
});

test('preserves selection, copying and draft underlines with a separate decoration layer', async () => {
  const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
  try {
    const page = await context.newPage();
    await page.goto(`${origin}/?scripted=1&rotation=15&scale=1.5`);
    await page.locator('.office-ppt-scene [data-office-decoration="underline"]').waitFor();
    expect(
      await page
        .locator('.office-ppt-scene [data-office-decoration] [text-decoration]')
        .evaluateAll((spans) => spans.map((span) => getComputedStyle(span).textDecorationThickness))
    ).toEqual(['2px']);
    const board = page.locator('.office-ppt-board');
    const before = await board.screenshot();
    await page.locator('#toggle').click();
    await page.locator('[data-office-text-editor]').waitFor();
    expect(await board.screenshot()).toEqual(before);
    await page.locator('#select').click();
    await expect.poll(() => page.locator('.office-ppt-text-selection polygon').count()).toBe(2);
    await page.keyboard.press('ControlOrMeta+c');
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('AB');
    await page.keyboard.insertText('XY');
    await expect.poll(() => page.locator('#draft').textContent()).toBe('XYCD');
    expect(
      await page.locator('.office-ppt-scene [data-office-decoration="underline"]').count()
    ).toBe(1);
    const ranges = page.locator('.office-ppt-scene [data-text-start]');
    expect((await ranges.allTextContents()).join('')).toBe('XYCD');
    await page.locator('#ack').click();
    expect((await ranges.allTextContents()).join('')).toBe('XYCD');
    expect(await page.locator('.office-ppt-scene [baseline-shift]').count()).toBeGreaterThan(0);
  } finally {
    await context.close();
  }
});

test('preserves script formatting when Enter splits a styled paragraph and the draft is acknowledged', async () => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(`${origin}/?scripted=1`);
    await page.locator('#toggle').click();
    await page.locator('[data-office-text-editor]').waitFor();
    await page.keyboard.press(documentStart);
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Enter');
    await expect.poll(() => page.locator('#draft').textContent()).toBe('A\nBCD');
    const scripts = page.locator('.office-ppt-scene [data-text-start][baseline-shift]');
    expect(await scripts.allTextContents()).toEqual(['B', 'C']);
    expect(
      await scripts.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('baseline-shift')))
    ).toEqual(['30%', '-25%']);
    expect(
      await page
        .locator('.office-ppt-scene [data-text-start][data-underline="true"]')
        .allTextContents()
    ).toEqual(['A', 'B', 'C', 'D']);
    await page.locator('#ack').click();
    expect(await scripts.allTextContents()).toEqual(['B', 'C']);
    expect(await page.locator('.office-ppt-scene text[data-paragraph-index]').count()).toBe(2);
  } finally {
    await context.close();
  }
});

test('uses SVG hit geometry, keeps native undo through acknowledgement, and paints IME drafts', async () => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(origin);
    await page.locator('#toggle').click();
    const input = page.locator('[data-office-text-editor]');
    await input.waitFor();
    const before = await page.locator('#draft').textContent();
    await page.keyboard.insertText('新增');
    await expect.poll(() => page.locator('#draft').textContent()).toBe(`${before}新增`);
    await page.locator('#ack').click();
    await input.focus();
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(() => page.locator('#draft').textContent()).toBe(before);
    const cdp = await context.newCDPSession(page);
    await cdp.send('Input.imeSetComposition', {
      text: '输入法',
      selectionStart: 3,
      selectionEnd: 3
    });
    await expect.poll(() => page.locator('#composition').textContent()).toBe('true');
    await expect
      .poll(async () =>
        (await page.locator('.office-ppt-scene tspan[data-text-start]').allTextContents()).join('')
      )
      .toContain('输入法');
    await cdp.send('Input.insertText', { text: '输入法' });
    await expect.poll(() => page.locator('#composition').textContent()).toBe('false');
    await page.locator('#select').click();
    await expect.poll(() => page.locator('.office-ppt-text-selection polygon').count()).toBe(2);
    // Click a painted character, not the transparent input buffer's layout.
    const first = page.locator('.office-ppt-scene tspan[data-text-start]').first();
    const point = await first.evaluate((span) => {
      const text = span as SVGTSpanElement;
      const p = text.getStartPositionOfChar(0);
      const m = text.getScreenCTM()!;
      return { x: m.a * p.x + m.c * p.y + m.e, y: m.b * p.x + m.d * p.y + m.f - 5 };
    });
    await page.mouse.click(point.x, point.y);
    expect(await page.evaluate(() => document.getSelection()?.isCollapsed)).toBe(true);
    await page.keyboard.press('End');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.insertText('X');
    await expect.poll(() => page.locator('#draft').textContent()).toContain('X');
  } finally {
    await context.close();
  }
});

test('copies and cuts logical text, pastes plain paragraphs, and preserves undo', async () => {
  const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
  try {
    const page = await context.newPage();
    await page.goto(origin);
    await page.locator('#toggle').click();
    const before = await page.locator('#draft').textContent();
    await page.locator('#select').click();
    await page.keyboard.press('ControlOrMeta+c');
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('中文');
    await page.keyboard.press('ControlOrMeta+x');
    await expect.poll(() => page.locator('#draft').textContent()).toBe(before!.slice(2));
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(() => page.locator('#draft').textContent()).toBe(before);
    await page.locator('#select').click();
    await page.evaluate(() => navigator.clipboard.writeText('粘贴\n\n尾段'));
    await page.keyboard.press('ControlOrMeta+v');
    await expect
      .poll(() => page.locator('#draft').textContent())
      .toBe(`粘贴\n\n尾段${before!.slice(2)}`);
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(() => page.locator('#draft').textContent()).toBe(before);
  } finally {
    await context.close();
  }
});
