// @vitest-environment node
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { openOfficeBytes } from './officeBytesReader';

it.each(['pptx', 'xlsx', 'docx'] as const)(
  'reads the shipped %s document using the canonical format engine',
  async (format) => {
    const bytes = await readFile(
      fileURLToPath(
        new URL(
          format === 'pptx'
            ? '../../../../../office-kernel/templates/weekly.pptx'
            : '../../../../../office-kernel/themes/briefing.' + format,
          import.meta.url
        )
      )
    );
    const read = openOfficeBytes(format, bytes);
    const page = read({ page: 0, row: 1, column: 1 });
    if (format === 'docx') {
      expect(page.blocks?.length).toBeGreaterThan(0);
      return;
    }
    if (format === 'xlsx') expect(page.sheet?.name).toBeTruthy();
    if (format === 'pptx') expect(page.svg).toContain('<svg');
    const mobile = openOfficeBytes(format, bytes, true);
    const overview = mobile({ page: 0, row: 1, column: 1, overview: true });
    if (format === 'pptx') {
      expect(overview.targets).toHaveLength(8);
      expect(overview.width).toBeGreaterThan(0);
      expect(overview.height).toBeGreaterThan(0);
      expect(overview.svg).toBeUndefined();
      const last = { page: overview.targets.length - 1, row: 1, column: 1 };
      const lastSvg = mobile(last).svg;
      expect(lastSvg).toEqual(read(last).svg);
      expect(lastSvg).not.toEqual(page.svg);
    }
    if (format === 'xlsx') {
      const sheet = overview.sheets![0]!;
      expect(sheet.cells).toEqual([]);
      expect(sheet.window).toBeUndefined();
      const next = { page: 0, sheetId: sheet.sheetId, row: 41, column: 11 };
      expect(mobile(next).sheet).toMatchObject({
        sheetId: sheet.sheetId,
        window: { rowStart: 41, columnStart: 11, rowCount: 40, columnCount: 10 }
      });
      expect(() => mobile({ ...next, sheetId: 'missing' })).toThrow();
    }
  }
);
