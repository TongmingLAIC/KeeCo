import { invokeOffice } from '@keeco/plugins/documents/client/api/office';
import { type OfficeDocument, type XlsxSheet } from '@keeco/shared/api/types/office';
import { sheetColumnName, sheetReferenceRange } from './officeSheetEditing';
import { sheetCellPosition, sheetWindowCovers } from './officeSheetWindow';

const MAX_CELLS = 100_000;
const MAX_BYTES = 8 * 1024 * 1024;
type Cell = XlsxSheet['cells'][number];
export type SheetCopyProgress = { completed: number; total: number };

/** Copy is a snapshot of the selected revision plus the user's local edits at the gesture. */
export function prepareSheetClipboard(
  document: OfficeDocument,
  sheetId: string,
  address: string,
  draft: Readonly<Record<string, string>>
) {
  const range = sheetReferenceRange(address);
  if (!range) throw new Error('请选择有效的单元格区域。');
  const rowCount = range.bottom - range.top + 1;
  const columnCount = range.right - range.left + 1;
  if (rowCount * columnCount > MAX_CELLS)
    throw new Error('一次最多复制 100,000 格，请缩小选区或下载工作簿。');
  const source = document.result?.inspect?.sheets?.find((sheet) => sheet.sheetId === sheetId);
  if (!source) throw new Error('未能读取所选工作表，请刷新后重试。');
  const values = { ...draft };
  const cells = new Map(source.cells.map((cell) => [cell.cell, cell]));
  const complete =
    source.truncated === false &&
    source.window?.rowStart === 1 &&
    source.window.columnStart === 1 &&
    source.window.rowCount >= source.rowCount &&
    source.window.columnCount >= (source.columnCount ?? 0);
  const covers = (row: number, column: number, rows: number, columns: number) =>
    complete ||
    sheetWindowCovers(
      source,
      Boolean(document.result?.inspect?.partial || source.truncated),
      row,
      column,
      rows,
      columns
    );
  const valueOf = (cell: string, sourceCells: Map<string, Cell>) => {
    const key = `cell:${sheetId}:${cell}`;
    if (Object.hasOwn(values, key)) return values[key]!;
    const value = sourceCells.get(cell);
    if (value?.truncated)
      throw new Error(`${cell} 内容未完整载入，未复制。请下载工作簿获取完整内容。`);
    return value?.formula ? `=${value.formula}` : (value?.value ?? value?.rawValue ?? '');
  };
  const serialize = (sourceCells: Map<string, Cell>) => {
    const lines: string[] = [];
    let bytes = 0;
    const encoder = new TextEncoder();
    for (let row = range.top; row <= range.bottom; row++) {
      const fields: string[] = [];
      for (let column = range.left; column <= range.right; column++) {
        const value = valueOf(`${sheetColumnName(column)}${row}`, sourceCells);
        fields.push(/["\t\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);
      }
      const line = fields.join('\t') + '\n';
      bytes += encoder.encode(line).byteLength;
      if (bytes > MAX_BYTES) throw new Error('选区内容超过 8 MB，请缩小选区或下载工作簿。');
      lines.push(line);
    }
    // A final row terminator preserves trailing blank rows in Excel/WPS TSV paste.
    return lines.join('');
  };
  const immediate = covers(range.top, range.left, rowCount, columnCount)
    ? serialize(cells)
    : undefined;
  return {
    label: `${source.name} · ${range.address}`,
    cellCount: rowCount * columnCount,
    immediate,
    async read(signal: AbortSignal, progress: (value: SheetCopyProgress) => void) {
      signal.throwIfAborted();
      if (immediate !== undefined) return immediate;
      const windows: {
        rowStart: number;
        columnStart: number;
        rowCount: number;
        columnCount: number;
      }[] = [];
      for (let rowStart = range.top; rowStart <= range.bottom; rowStart += 50)
        for (let columnStart = range.left; columnStart <= range.right; columnStart += 20)
          windows.push({
            rowStart,
            columnStart,
            rowCount: Math.min(50, range.bottom - rowStart + 1),
            columnCount: Math.min(20, range.right - columnStart + 1)
          });
      let completed = 0;
      progress({ completed, total: windows.length });
      // Keep native Office compute pressure bounded; never request outside the selected rectangle.
      for (const window of windows) {
        signal.throwIfAborted();
        if (!covers(window.rowStart, window.columnStart, window.rowCount, window.columnCount)) {
          const received = await invokeOffice(
            'inspect',
            {
              documentId: document.documentId,
              targetVersion: document.version,
              target: { sheetId, ...window }
            },
            undefined,
            signal
          );
          signal.throwIfAborted();
          if (
            received.documentId !== document.documentId ||
            received.version !== document.version ||
            received.digest !== document.digest ||
            received.format !== 'xlsx'
          )
            throw new Error('文档版本发生变化，未复制。请刷新后重新选择。');
          const next = received.result?.inspect?.sheets?.find((sheet) => sheet.sheetId === sheetId);
          if (
            !next ||
            !sheetWindowCovers(
              next,
              true,
              window.rowStart,
              window.columnStart,
              window.rowCount,
              window.columnCount
            )
          )
            throw new Error('选区未完整读取，未复制。请重试。');
          // Missing entries in a verified window are blank cells, not data from an older cache.
          for (let row = window.rowStart; row < window.rowStart + window.rowCount; row++)
            for (
              let column = window.columnStart;
              column < window.columnStart + window.columnCount;
              column++
            )
              cells.delete(`${sheetColumnName(column)}${row}`);
          for (const cell of next.cells) {
            const position = sheetCellPosition(cell.cell);
            if (
              position &&
              position.row >= window.rowStart &&
              position.row < window.rowStart + window.rowCount &&
              position.column >= window.columnStart &&
              position.column < window.columnStart + window.columnCount
            )
              cells.set(cell.cell, cell);
          }
        }
        progress({ completed: ++completed, total: windows.length });
      }
      signal.throwIfAborted();
      return serialize(cells);
    }
  };
}
