import type { OfficeCommand } from '@keeco/shared/api/types/office';
import { sheetCellPosition } from './officeSheetWindow';

export function sheetColumnName(column: number): string {
  let name = '';
  for (let value = column; value > 0; value = Math.floor((value - 1) / 26))
    name = String.fromCharCode(65 + ((value - 1) % 26)) + name;
  return name;
}

function parseSheetRange(value: string, maxCells?: number) {
  const parts = value.trim().toUpperCase().split(':');
  if (parts.length > 2) return;
  const start = sheetCellPosition(parts[0] ?? '');
  const end = sheetCellPosition(parts[1] ?? parts[0] ?? '');
  if (!start || !end) return;
  const left = Math.min(start.column, end.column),
    right = Math.max(start.column, end.column);
  const top = Math.min(start.row, end.row),
    bottom = Math.max(start.row, end.row);
  if (maxCells && (right - left + 1) * (bottom - top + 1) > maxCells) return;
  return {
    left,
    right,
    top,
    bottom,
    address: `${sheetColumnName(left)}${top}:${sheetColumnName(right)}${bottom}`
  };
}

/** Commands stay bounded, while references can be read in 50×20 windows. */
export function sheetRange(value: string) {
  return parseSheetRange(value, 5000);
}

export function sheetReferenceRange(value: string) {
  return parseSheetRange(value);
}

/** Excel/WPS clipboard TSV supports quoted tabs, newlines and doubled quotes. */
export function parseSheetClipboard(text: string): string[][] {
  if (text.length > 1_000_000) throw new Error('粘贴内容过大，请分成较小区域。');
  const rows: string[][] = [[]];
  let field = '',
    quoted = false;
  const source = text.replace(/\r\n?/g, '\n');
  for (let index = 0; index < source.length; index++) {
    const char = source[index]!;
    if (char === '"' && (quoted || field === '')) {
      if (quoted && source[index + 1] === '"') {
        field += '"';
        index++;
      } else quoted = !quoted;
    } else if (!quoted && (char === '\t' || char === '\n')) {
      rows.at(-1)!.push(field);
      field = '';
      if (char === '\n') rows.push([]);
    } else field += char;
  }
  if (quoted) throw new Error('粘贴内容的引号没有闭合。');
  rows.at(-1)!.push(field);
  if (source.endsWith('\n') && rows.at(-1)?.length === 1 && rows.at(-1)?.[0] === '') rows.pop();
  const columns = Math.max(1, ...rows.map((row) => row.length));
  if (rows.length * columns > 5000) throw new Error('一次最多粘贴 5000 个单元格。');
  return rows.map((row) => Array.from({ length: columns }, (_, index) => row[index] ?? ''));
}

export function sheetPaste(
  sheetId: string,
  origin: string,
  text: string
): { command: OfficeCommand; values: Record<string, string>; range: string } {
  const start = sheetCellPosition(origin);
  if (!start) throw new Error('请选择有效的起始单元格。');
  const rows = parseSheetClipboard(text);
  const endRow = start.row + rows.length - 1,
    endColumn = start.column + rows[0]!.length - 1;
  if (endRow > 1048576 || endColumn > 16384) throw new Error('粘贴区域超出工作表边界。');
  const range = `${sheetColumnName(start.column)}${start.row}:${sheetColumnName(endColumn)}${endRow}`;
  const values: Record<string, string> = {};
  const data = rows.map((row, rowIndex) =>
    row.map((value, columnIndex) => {
      if ([...value].length > 32767) throw new Error('单元格文字超过 32767 字符。');
      values[
        `cell:${sheetId}:${sheetColumnName(start.column + columnIndex)}${start.row + rowIndex}`
      ] = value;
      // Preserve identifiers, leading zeros and precision beyond 15 digits.
      return /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value) && value.replace(/[-.]/g, '').length <= 15
        ? Number(value)
        : value;
    })
  );
  return {
    command: { type: 'setRangeValues', sheetId, range, values: data, parseFormulas: true },
    values,
    range
  };
}

type SortableCell = { value?: string; rawValue?: string; formula?: string };

/**
 * Sorting is a client-side reordering: the selection's cells are read, sorted by
 * the first column (numbers before text, like Excel), and written back with one
 * setRangeValues command. The header row stays in place when `header` is set.
 */
export function sheetSortValues(
  cells: Map<string, SortableCell>,
  sheetId: string,
  range: string,
  descending: boolean,
  header: boolean
): { command: OfficeCommand; values: Record<string, string> } | undefined {
  const area = sheetRange(range);
  if (!area) return;
  const first = header ? area.top + 1 : area.top;
  if (first >= area.bottom) return;
  for (let row = area.top; row <= area.bottom; row += 1) {
    for (let column = area.left; column <= area.right; column += 1) {
      if (!cells.has(`${sheetColumnName(column)}${row}`)) return;
    }
  }
  const textOf = (row: number, column: number) => {
    const cell = cells.get(`${sheetColumnName(column)}${row}`);
    if (!cell) return '';
    return cell.formula ? `=${cell.formula}` : (cell.value ?? cell.rawValue ?? '');
  };
  const rows: string[][] = [];
  for (let row = first; row <= area.bottom; row += 1) {
    const values: string[] = [];
    for (let column = area.left; column <= area.right; column += 1)
      values.push(textOf(row, column));
    rows.push(values);
  }
  const numeric = (value: string) => {
    const number = Number(value);
    return value.trim() !== '' && Number.isFinite(number) ? number : undefined;
  };
  rows.sort((left, right) => {
    const a = numeric(left[0] ?? ''),
      b = numeric(right[0] ?? '');
    // Excel sorts numbers before text and blanks last within their own kind.
    const order =
      a !== undefined && b !== undefined
        ? a - b
        : a !== undefined
          ? -1
          : b !== undefined
            ? 1
            : (left[0] ?? '').localeCompare(right[0] ?? '');
    return descending ? -order : order;
  });
  const values: Record<string, string> = {};
  const data = rows.map((row, rowIndex) =>
    row.map((value, columnIndex) => {
      const address = `${sheetColumnName(area.left + columnIndex)}${first + rowIndex}`;
      values[`cell:${sheetId}:${address}`] = value;
      const number = numeric(value);
      // Preserve identifiers and leading zeros by only converting plain numbers.
      return number !== undefined && value.replace(/[-.]/g, '').length <= 15 ? number : value;
    })
  );
  return {
    command: {
      type: 'setRangeValues',
      sheetId,
      range: `${sheetColumnName(area.left)}${first}:${sheetColumnName(area.right)}${area.bottom}`,
      values: data,
      parseFormulas: true
    },
    values
  };
}
