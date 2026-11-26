import { afterAll, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright';
import { wordTextStyle } from '../../packages/plugins/src/modules/office/client/OfficeWordStyle';

let browser: Browser | undefined;

afterAll(async () => {
  await browser?.close();
});

it('paints different dot-dash underline patterns on wrapped Word text', async () => {
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({
    viewport: { width: 520, height: 900 },
    deviceScaleFactor: 1
  });
  try {
    const underlineStyles = [
      'single',
      'double',
      'thick',
      'dotted',
      'dashed',
      'dotDash',
      'dotDotDash',
      'wave'
    ] as const;
    const styles = Object.fromEntries(
      underlineStyles.map((style) => [style, wordTextStyle({ underline: style })])
    );
    const text = 'A line of Word text wraps naturally into two or more lines.';
    await page.setContent(
      `<style>
        body { margin: 0; color: #111; background: #fff; font: 24px/36px Arial, sans-serif; }
        .sample { width: 220px; }
        .sample span { color: inherit; }
      </style>
      ${underlineStyles.map((style) => `<div class="sample"><span id="${style}">${text}</span></div>`).join('')}`
    );
    await page.evaluate((values) => {
      for (const [id, style] of Object.entries(values)) {
        const element = document.getElementById(id)!;
        Object.assign(element.style, style);
      }
    }, styles);

    const pixelRows = await page.evaluate(() => {
      return [...document.querySelectorAll('span')].map((span) => ({
        id: span.id,
        underlineOffset: getComputedStyle(span).textUnderlineOffset,
        decorationLine: getComputedStyle(span).textDecorationLine,
        rects: [...span.getClientRects()].map((line) => ({
          left: Math.floor(line.left),
          right: Math.ceil(line.right),
          bottom: Math.ceil(line.bottom)
        }))
      }));
    });
    expect(pixelRows).toHaveLength(underlineStyles.length);
    expect(pixelRows.every((item) => item!.rects.length > 1)).toBe(true);
    for (const item of pixelRows) {
      expect(item!.underlineOffset).toBe('3px');
      if (item!.id !== 'dotDash' && item!.id !== 'dotDotDash')
        expect(item!.decorationLine).toContain('underline');
    }

    const png = await page.screenshot();
    const pixels = await page.evaluate(async (base64) => {
      const image = new Image();
      image.src = `data:image/png;base64,${base64}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d')!;
      context.drawImage(image, 0, 0);
      return [...context.getImageData(0, 0, canvas.width, canvas.height).data];
    }, png.toString('base64'));
    const sample = (line: { left: number; right: number; bottom: number }) => {
      const result: number[] = [];
      for (let y = line.bottom - 12; y < line.bottom + 8; y++)
        for (let x = line.left; x < line.right; x++) {
          const index = (y * 520 + x) * 4;
          const dark = pixels[index]! < 100 && pixels[index + 1]! < 100 && pixels[index + 2]! < 100;
          result.push(dark ? 1 : 0);
        }
      return result;
    };
    const sampleLines = (id: string) =>
      pixelRows.find((item) => item!.id === id)!.rects.map(sample);
    const signatures = new Set<string>();
    for (const style of ['dotDash', 'dotDotDash'] as const) {
      const lines = sampleLines(style);
      expect(lines.length).toBeGreaterThan(1);
      expect(
        lines.every((line) => line.some(Boolean)),
        `${style} underline must paint each line`
      ).toBe(true);
      signatures.add(JSON.stringify(lines[0]));
    }
    expect(signatures.size).toBe(2);
  } finally {
    await page.close();
  }
});
