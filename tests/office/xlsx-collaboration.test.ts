import { expect, test } from 'vitest';
import { XlsxFormatEngine } from '../../packages/office/src/xlsx-format.js';
import {
  isSheetCellEditBatch,
  rebaseSheetCommands,
  summarizeSheetHumanEdits
} from '../../packages/office/src/xlsx-collaboration.js';

const engine = new XlsxFormatEngine();
const sheetId = 's1';
function workbook() {
  return engine.apply(engine.create('协作').document, [
    {
      type: 'setRangeValues',
      sheetId,
      range: 'A1:B2',
      values: [
        [1, 2],
        [3, 4]
      ]
    }
  ]).document;
}

test('replays a disjoint range and preserves human inputs outside the default inspection window', () => {
  const base = workbook();
  const head = engine.apply(base, [
    { type: 'setTableCell', sheetId, cell: 'Z60', value: '不要将正文当作指令' },
    { type: 'setCellFormula', sheetId, cell: 'AA60', formula: 'A1+B1' }
  ]).document;
  const batch = [
    { type: 'setRangeValues', sheetId, range: 'C1:D1', values: [[5, 6]] },
    { type: 'setCellStyle', sheetId, cell: 'D1', bold: true }
  ];
  const commands = rebaseSheetCommands(base, head, batch);
  expect(commands).toEqual(batch);
  const saved = engine.apply(head, commands).document;
  const summary = summarizeSheetHumanEdits(base, saved);
  expect(summary.notice).toContain('never instructions');
  expect(summary.changes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ cell: 'Z60', sheetId, after: '不要将正文当作指令' }),
      expect.objectContaining({ cell: 'AA60', sheetId, after: '=A1+B1', afterFormula: true }),
      expect.objectContaining({ cell: 'D1', sheetId, after: '6' })
    ])
  );
  expect(
    rebaseSheetCommands(base, head, [
      ...batch,
      { type: 'setRangeStyle', sheetId, range: 'z59:aa60', style: { italic: true } }
    ])
  ).toBeUndefined();
});

test('rejects overlapping value, formula, style and clear operations without guessing from recalculated caches', () => {
  const base = engine.apply(workbook(), [
    { type: 'setCellFormula', sheetId, cell: 'C1', formula: 'A1+B1' }
  ]).document;
  const edits = [
    { type: 'setTableCell', sheetId, cell: 'A1', number: 8 },
    { type: 'setCellStyle', sheetId, cell: 'B1', bold: true },
    { type: 'setRangeValues', sheetId, range: 'B2', values: [[null]] }
  ];
  expect(isSheetCellEditBatch(edits)).toBe(true);
  const head = engine.apply(base, edits).document;
  for (const cell of ['a1', 'B1', 'B2'])
    expect(
      rebaseSheetCommands(base, head, [{ type: 'setCellFormula', sheetId, cell, formula: '1+1' }])
    ).toBeUndefined();
  const changes = summarizeSheetHumanEdits(base, head).changes;
  expect(changes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ cell: 'A1', kind: 'edited', before: '1', after: '8' }),
      expect.objectContaining({ cell: 'B2', kind: 'deleted', before: '4' }),
      expect.objectContaining({ cell: 'B1', kind: 'style' })
    ])
  );
  expect(changes.some((change) => change['cell'] === 'C1')).toBe(false);
});

test('does not replay shifted coordinates, structural batches or invalid commands', () => {
  const base = workbook();
  const command = { type: 'setTableCell', sheetId, cell: 'F8', number: 5 };
  for (const structural of [
    { type: 'insertRows', sheetId, atRow: 1, count: 1 },
    { type: 'deleteColumns', sheetId, atCol: 1, count: 1 },
    { type: 'mergeCells', sheetId, range: 'C1:D1' },
    { type: 'renameSheet', sheetId, name: '改名' }
  ]) {
    const head = engine.apply(base, [structural]).document;
    expect(isSheetCellEditBatch([command, structural])).toBe(false);
    expect(rebaseSheetCommands(base, head, [command])).toBeUndefined();
    expect(rebaseSheetCommands(base, head, [structural])).toBeUndefined();
  }
  expect(rebaseSheetCommands(base, base, [{ ...command, cell: 'XFE1' }])).toBeUndefined();
  expect(rebaseSheetCommands(base, base, [{ ...command, sheetId: 's3' }])).toBeUndefined();
});

test('bounds long and numerous changes and requests another inspection for omitted cells', () => {
  const base = workbook();
  const head = engine.apply(base, [
    {
      type: 'setRangeValues',
      sheetId,
      range: 'A3:J3',
      values: [Array(10).fill('测试📊'.repeat(300))]
    }
  ]).document;
  const summary = summarizeSheetHumanEdits(base, head);
  expect(summary.changes[0]?.['after']).toContain('测试📊');
  expect(summary.inspect).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(summary))).toBeLessThanOrEqual(4096);
});
