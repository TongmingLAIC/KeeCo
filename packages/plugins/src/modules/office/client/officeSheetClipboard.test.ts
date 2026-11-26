import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invokeOffice } from '@keeco/plugins/documents/client/api/office';
import { type OfficeDocument } from '@keeco/shared/api/types/office';
import { prepareSheetClipboard } from './officeSheetClipboard';
import { parseSheetClipboard, sheetPaste } from './officeSheetEditing';
vi.mock('@keeco/plugins/documents/client/api/office', () => ({ invokeOffice: vi.fn() }));
export function clipboardDocument(): OfficeDocument {
  return {
    documentId: 'book',
    version: 3,
    digest: 'revision-three',
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        partial: true,
        sheets: [
          {
            sheetId: 's1',
            name: '数据',
            rowCount: 60,
            columnCount: 22,
            truncated: true,
            cells: [{ cell: 'A1', value: '原值' }],
            window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 }
          }
        ]
      }
    }
  };
}
beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.restoreAllMocks());
it('rejects oversized clipboard ranges with the cell-limit message', () => {
  expect(() => parseSheetClipboard('x\n'.repeat(200_000))).toThrow('一次最多粘贴 5000 个单元格。');
  expect(() => parseSheetClipboard('x\t'.repeat(4999) + 'x\ny')).toThrow(
    '一次最多粘贴 5000 个单元格。'
  );
  expect(parseSheetClipboard('x\n'.repeat(5000))).toHaveLength(5000);
});
it('copies all four window intersections at one revision and overlays captured drafts', async () => {
  const document = clipboardDocument();
  vi.mocked(invokeOffice).mockImplementation(async (_operation, input) => ({
    ...document,
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            ...document.result!.inspect!.sheets![0],
            cells: [
              { cell: 'V60', value: 'saved' },
              { cell: 'U1', value: '00123' },
              { cell: 'A51', value: 'two\nlines\t"quoted"' },
              { cell: 'A52', value: '4', formula: '2*2' },
              { cell: 'A1', value: 'outside request must not replace cache' }
            ],
            window: input.target as never
          }
        ]
      }
    }
  }));
  const drafts = { 'cell:s1:V60': '未保存修改' };
  const copy = prepareSheetClipboard(document, 's1', 'A1:V60', drafts);
  expect(copy.immediate).toBeUndefined();
  drafts['cell:s1:V60'] = 'later edit';
  const progress = vi.fn();
  const text = await copy.read(new AbortController().signal, progress);
  const rows = parseSheetClipboard(text);
  expect(rows).toHaveLength(60);
  expect(rows.every((row) => row.length === 22)).toBe(true);
  expect(rows[0][0]).toBe('原值');
  expect(rows[0][20]).toBe('00123');
  expect(rows[50][0]).toBe('two\nlines\t"quoted"');
  expect(rows[51][0]).toBe('=2*2');
  expect(rows[59][21]).toBe('未保存修改');
  expect(invokeOffice).toHaveBeenCalledTimes(3);
  for (const [, input] of vi.mocked(invokeOffice).mock.calls)
    expect(input).toMatchObject({ documentId: 'book', targetVersion: 3 });
  expect(vi.mocked(invokeOffice).mock.calls.map(([, input]) => input.target)).toEqual([
    { sheetId: 's1', rowStart: 1, columnStart: 21, rowCount: 50, columnCount: 2 },
    { sheetId: 's1', rowStart: 51, columnStart: 1, rowCount: 10, columnCount: 20 },
    { sheetId: 's1', rowStart: 51, columnStart: 21, rowCount: 10, columnCount: 2 }
  ]);
  expect(progress).toHaveBeenLastCalledWith({ completed: 4, total: 4 });
});
it('copies complete cached sheets and preserves trailing empty rows without network reads', () => {
  const document = clipboardDocument();
  const sheet = document.result!.inspect!.sheets![0];
  sheet.truncated = false;
  sheet.window = { rowStart: 1, columnStart: 1, rowCount: 60, columnCount: 22 };
  const result = prepareSheetClipboard(document, 's1', 'V58:V60', {});
  expect(parseSheetClipboard(result.immediate!)).toEqual([[''], [''], ['']]);
  expect(invokeOffice).not.toHaveBeenCalled();
});
it.each(['version', 'digest', 'window', 'sheet'])(
  'refuses %s mismatches instead of assembling partial content',
  async (mismatch) => {
    const document = clipboardDocument();
    const received = structuredClone(document);
    if (mismatch === 'version') received.version++;
    if (mismatch === 'digest') received.digest = 'changed';
    if (mismatch === 'sheet') received.result!.inspect!.sheets![0].sheetId = 'other';
    vi.mocked(invokeOffice).mockResolvedValue(received);
    await expect(
      prepareSheetClipboard(document, 's1', 'A1:V60', {}).read(
        new AbortController().signal,
        () => {}
      )
    ).rejects.toThrow();
    expect(invokeOffice).toHaveBeenCalledTimes(1);
  }
);
it('stops after an in-flight window when cancelled and never reads subsequent windows', async () => {
  const document = clipboardDocument();
  let finish!: (value: OfficeDocument) => void;
  vi.mocked(invokeOffice).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  const controller = new AbortController();
  const result = prepareSheetClipboard(document, 's1', 'A1:V60', {}).read(
    controller.signal,
    () => {}
  );
  controller.abort();
  finish(document);
  await expect(result).rejects.toThrow();
  expect(invokeOffice).toHaveBeenCalledTimes(1);
});
it('rejects truncated cell contents and oversize copies before touching the clipboard', () => {
  const document = clipboardDocument();
  document.result!.inspect!.sheets![0].cells[0].truncated = true;
  expect(() => prepareSheetClipboard(document, 's1', 'A1', {})).toThrow('未完整载入');
  expect(
    prepareSheetClipboard(document, 's1', 'A1', { 'cell:s1:A1': '完整本地草稿' }).immediate
  ).toBe('完整本地草稿\n');
  expect(() => prepareSheetClipboard(document, 's1', 'A1:A100001', {})).toThrow('100,000');
  expect(() =>
    prepareSheetClipboard(document, 's1', 'A1', { 'cell:s1:A1': 'x'.repeat(8 * 1024 * 1024) })
  ).toThrow('8 MB');
});

it('preserves line endings inside quoted cells, handles CRLF/CR row terminators, and keeps a final quoted empty row', () => {
  expect(parseSheetClipboard('"line 1\r\nline 2\rline 3"\tcell\r\n""')).toEqual([
    ['line 1\r\nline 2\rline 3', 'cell'],
    ['', '']
  ]);
  expect(parseSheetClipboard('a\tb\r\nc\td\r\n')).toEqual([
    ['a', 'b'],
    ['c', 'd']
  ]);
  expect(parseSheetClipboard('a\rb\r')).toEqual([['a'], ['b']]);
  expect(parseSheetClipboard('a\rb')).toEqual([['a'], ['b']]);
  expect(parseSheetClipboard('"ends with CR\r"\r\n')).toEqual([['ends with CR\r']]);
  expect(sheetPaste('s1', 'A1', '"line 1\r\nline 2\rline 3"\r\n""').command).toMatchObject({
    range: 'A1:A2',
    values: [['line 1\r\nline 2\rline 3'], ['']]
  });
  expect(sheetPaste('s1', 'A1', '12345678901234.5\r\n1').command).toMatchObject({
    range: 'A1:A2',
    values: [[12345678901234.5], [1]]
  });
});
