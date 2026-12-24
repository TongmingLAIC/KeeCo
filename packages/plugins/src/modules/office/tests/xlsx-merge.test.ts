import { describe, expect, it } from 'vitest';
import { XlsxFormatEngine } from '../../../../../office/src/xlsx-format';

function workbook() {
  const engine = new XlsxFormatEngine();
  const { document } = engine.create('merge') as { document: Uint8Array };
  const metadata = engine.inspect(document).metadata as { sheets: Array<{ sheetId: string }> };
  const sheetId = metadata.sheets[0]!.sheetId;
  const apply = (source: Uint8Array, commands: unknown[]) =>
    engine.apply(source, commands as never) as {
      document: Uint8Array;
      metadata: { sheets: Array<{ mergedCells?: string[] }> };
    };
  const merged = (result: { metadata: { sheets: Array<{ mergedCells?: string[] }> } }) =>
    result.metadata.sheets[0]!.mergedCells;
  const merge = (source: Uint8Array, range: string) =>
    apply(source, [{ type: 'mergeCells', sheetId, range }]);
  return { apply, merged, merge, sheetId, document };
}

describe('xlsx merge ranges', () => {
  it('absorbs the merged blocks a new range covers instead of rejecting the edit', () => {
    const { merge, merged, document } = workbook();
    const vertical = merge(document, 'B2:B3');
    expect(merged(vertical)).toEqual(['B2:B3']);

    const absorbed = merge(vertical.document, 'B2:C4');
    expect(merged(absorbed)).toEqual(['B2:C4']);
  });

  it('keeps merged blocks the new range does not touch', () => {
    const { merge, merged, document } = workbook();
    const first = merge(document, 'A1:B1');
    const second = merge(first.document, 'C1:D1');
    expect(merged(second)).toEqual(['A1:B1', 'C1:D1']);

    const third = merge(second.document, 'E1:F2');
    expect(merged(third)).toEqual(['A1:B1', 'C1:D1', 'E1:F2']);
  });

  it('still refuses an unmerge that only partly covers a merged block', () => {
    const { merge, apply, sheetId, document } = workbook();
    const vertical = merge(document, 'B2:B3');
    expect(() =>
      apply(vertical.document, [{ type: 'unmergeCells', sheetId, range: 'B2:C4' }])
    ).toThrow(/overlaps an existing merged cell/);
  });

  it('still refuses a merge that would drop the value of a covered cell', () => {
    const { apply, merge, sheetId, document } = workbook();
    // B2 is the anchor and keeps its value; C2 is covered by the new range.
    const filled = apply(document, [{ type: 'setTableCell', sheetId, cell: 'C2', value: '占位' }]);
    expect(() => merge(filled.document, 'B2:C3')).toThrow(/含有内容或公式/);
  });

  it('explains which populated cell prevents merging I10:I11 without changing either value', () => {
    const { apply, merge, sheetId, document } = workbook();
    const filled = apply(document, [
      { type: 'setTableCell', sheetId, cell: 'I10', number: 1 },
      { type: 'setTableCell', sheetId, cell: 'I11', number: 2 }
    ]);
    const original = filled.document.slice();
    expect(() => merge(filled.document, 'I10:I11')).toThrow(
      '无法合并 I10:I11：单元格 I11 含有内容或公式。合并只保留左上角单元格的内容，请先移走或清空其他单元格的内容后重试。'
    );
    expect(filled.document).toEqual(original);
    const cleared = apply(filled.document, [
      { type: 'setTableCell', sheetId, cell: 'I11', value: '' }
    ]);
    expect(merge(cleared.document, 'I10:I11').metadata.sheets[0]!.mergedCells).toEqual(['I10:I11']);
  });
});
