import type { OfficeCommand, XlsxCellFormat } from '@keeco/shared/api/types/office';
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

/** Value supplied by the latest range write if the cell's own draft were removed. */
export function stagedRangeValue(
  staged: Record<string, OfficeCommand[]>,
  sheetId: string,
  cell: string
): string | undefined {
  const position = sheetCellPosition(cell);
  if (!position) return;
  let value: string | undefined;
  for (const [key, commands] of Object.entries(staged)) {
    if (key === `cell:${sheetId}:${cell}`) continue;
    for (const command of commands) {
      if (command.type !== 'setRangeValues' || command.sheetId !== sheetId) continue;
      const range = sheetRange(String(command.range));
      if (!range || !Array.isArray(command.values)) continue;
      const row = command.values[position.row - range.top];
      const written = Array.isArray(row) ? row[position.column - range.left] : undefined;
      if (written !== undefined) value = String(written ?? '');
    }
  }
  return value;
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

type SortableCell = {
  value?: string;
  rawValue?: string;
  displayValue?: string;
  formula?: string;
  truncated?: boolean;
  calculation?: string;
};

/** Built-in number formats arrive as ids; the format painter writes the code back. */
const SHEET_NUMBER_FORMATS: Record<number, string> = {
  1: '0',
  2: '0.00',
  3: '#,##0',
  4: '#,##0.00',
  9: '0%',
  10: '0.00%'
};
const SHEET_FORMAT_FIELDS = [
  'bold',
  'italic',
  'underline',
  'strike',
  'wrapText',
  'textRotation',
  'fontSizePt',
  'fontName',
  'textColor',
  'fillColor',
  'align',
  'vertical',
  'border',
  'styleName'
] as const;

/** Copy a cell's visible format into a patch the engine accepts; empty and
 * default values are dropped so the painter only writes what it can see. */
export function sheetFormatPatch(
  source: XlsxCellFormat | Record<string, unknown>
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const key of SHEET_FORMAT_FIELDS) {
    const value = source[key];
    if (value !== undefined && value !== '' && value !== 'transparent')
      Object.assign(patch, { [key]: value });
  }
  const numberFormat =
    typeof source.numberFormat === 'string'
      ? source.numberFormat
      : (SHEET_NUMBER_FORMATS[Number(source.numberFormatId ?? 0)] ?? '');
  if (numberFormat) patch.numberFormat = numberFormat;
  return patch;
}

/** Excel column width counts characters of the default font; CJK glyphs take
 * roughly twice the width of a Latin character. The estimate keeps a little
 * padding so the widest value is not clipped. */
const SHEET_MIN_COLUMN_WIDTH = 3;
const SHEET_MAX_COLUMN_WIDTH = 255;
function sheetTextWidth(text: string): number {
  let width = 0;
  for (const character of text) width += /[\u1100-\uffff]/.test(character) ? 2 : 1;
  return width;
}

/**
 * Fit each selected column to the widest value already loaded in the window.
 * Only cells the reader can see are measured, so a column whose longest value
 * sits outside the current window keeps its previous width.
 */
export function sheetAutoColumnWidths(
  cells: Map<string, SortableCell>,
  range: { left: number; right: number; top: number; bottom: number }
): Array<{ column: string; width: number }> {
  const widths: Array<{ column: string; width: number }> = [];
  for (let column = range.left; column <= range.right; column += 1) {
    let widest = 0;
    for (let row = range.top; row <= range.bottom; row += 1) {
      const cell = cells.get(`${sheetColumnName(column)}${row}`);
      if (!cell) continue;
      const text =
        cell.calculation === 'deferred'
          ? '待重算'
          : (cell.displayValue ?? cell.value ?? cell.rawValue ?? '');
      widest = Math.max(widest, sheetTextWidth(text));
    }
    if (!widest) continue;
    const width = Math.min(SHEET_MAX_COLUMN_WIDTH, Math.max(SHEET_MIN_COLUMN_WIDTH, widest + 2));
    widths.push({ column: sheetColumnName(column), width });
  }
  return widths;
}

/**
 * Find the next loaded cell whose display text contains `needle`, scanning
 * row-major from the cell after `after` and wrapping to the top. Only the
 * cells already loaded in the window are searched, so the result is always a
 * cell the reader can jump to without another round trip.
 */
export function sheetFindCell(
  cells: Map<string, SortableCell>,
  needle: string,
  after?: string
): string | undefined {
  const query = needle.trim().toLowerCase();
  if (!query) return;
  const start = after ? sheetCellPosition(after) : undefined;
  const entries = [...cells.entries()]
    .map(([address, cell]) => {
      const position = sheetCellPosition(address);
      const text = cell.formula ? `=${cell.formula}` : (cell.value ?? cell.rawValue ?? '');
      return position ? { address, position, text: text.toLowerCase() } : undefined;
    })
    .filter(
      (
        entry
      ): entry is { address: string; position: { row: number; column: number }; text: string } =>
        entry !== undefined && entry.text.includes(query)
    )
    .sort((left, right) =>
      left.position.row !== right.position.row
        ? left.position.row - right.position.row
        : left.position.column - right.position.column
    );
  if (!entries.length) return;
  if (!start) return entries[0]!.address;
  const later = entries.find(
    (entry) =>
      entry.position.row > start.row ||
      (entry.position.row === start.row && entry.position.column > start.column)
  );
  return (later ?? entries[0]!).address;
}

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
  header: boolean,
  /** Zero-based column inside the range whose values drive the order. */
  sortColumn = 0
): { command: OfficeCommand; values: Record<string, string> } | undefined {
  const area = sheetRange(range);
  if (!area) return;
  const first = header ? area.top + 1 : area.top;
  if (first >= area.bottom) return;
  const keyIndex = Math.trunc(sortColumn);
  if (!Number.isInteger(keyIndex) || keyIndex < 0 || keyIndex > area.right - area.left) return;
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
    const a = numeric(left[keyIndex] ?? ''),
      b = numeric(right[keyIndex] ?? '');
    // Excel sorts numbers before text and blanks last within their own kind.
    const order =
      a !== undefined && b !== undefined
        ? a - b
        : a !== undefined
          ? -1
          : b !== undefined
            ? 1
            : (left[keyIndex] ?? '').localeCompare(right[keyIndex] ?? '');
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

export type SheetDelimiter = 'comma' | 'tab' | 'semicolon' | 'space';

/** Labels stay next to the kinds so the menu and the split agree on the set. */
export const sheetDelimiters: ReadonlyArray<readonly [SheetDelimiter, string]> = [
  ['comma', '逗号'],
  ['tab', '制表符'],
  ['semicolon', '分号'],
  ['space', '空格']
];

const SHEET_DELIMITERS: Record<SheetDelimiter, string> = {
  comma: ',',
  tab: '\t',
  semicolon: ';',
  space: ' '
};

/**
 * Text to Columns splits the selection's leftmost column into the cells to its
 * right, the way Excel's wizard does; the parts stay on the rows the reader
 * picked. Empty fields are kept and nothing is trimmed. Returns undefined when
 * no row contains the delimiter, so a stray click cannot rewrite the column.
 */
export function sheetSplitValues(
  cells: Map<string, SortableCell>,
  sheetId: string,
  range: string,
  delimiter: SheetDelimiter,
  loadedRange?: string
): { command: OfficeCommand; values: Record<string, string>; range: string } | undefined {
  const area = sheetRange(range);
  if (!area) return;
  const loaded = loadedRange ? sheetReferenceRange(loadedRange) : undefined;
  const known = (row: number, column: number) =>
    cells.has(`${sheetColumnName(column)}${row}`) ||
    Boolean(
      loaded &&
      row >= loaded.top &&
      row <= loaded.bottom &&
      column >= loaded.left &&
      column <= loaded.right
    );
  const separator = SHEET_DELIMITERS[delimiter];
  const rows: string[][] = [];
  let width = 0;
  for (let row = area.top; row <= area.bottom; row += 1) {
    const cell = cells.get(`${sheetColumnName(area.left)}${row}`);
    if (!known(row, area.left) || cell?.formula || cell?.truncated) return;
    const text = cell?.rawValue ?? cell?.value ?? '';
    const parts = text.split(separator);
    width = Math.max(width, parts.length);
    rows.push(parts);
  }
  if (width < 2) return;
  const right = area.left + width - 1;
  if (right > 16384 || width * rows.length > 5000) return;
  // Never treat an unloaded destination as empty or overwrite adjacent data.
  for (let row = area.top; row <= area.bottom; row += 1) {
    for (let column = area.left + 1; column <= right; column += 1) {
      const existing = cells.get(`${sheetColumnName(column)}${row}`);
      if (
        !known(row, column) ||
        existing?.formula ||
        existing?.truncated ||
        (existing?.rawValue ?? existing?.value ?? existing?.displayValue ?? '') !== ''
      )
        return;
    }
  }
  const address = `${sheetColumnName(area.left)}${area.top}:${sheetColumnName(right)}${area.bottom}`;
  const values: Record<string, string> = {};
  const data = rows.map((parts, rowIndex) =>
    Array.from({ length: width }, (_, columnIndex) => {
      const value = parts[columnIndex] ?? '';
      values[`cell:${sheetId}:${sheetColumnName(area.left + columnIndex)}${area.top + rowIndex}`] =
        value;
      // Keep identifiers, leading zeros and precision beyond 15 digits as text.
      return /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value) && value.replace(/[-.]/g, '').length <= 15
        ? Number(value)
        : value;
    })
  );
  return {
    command: { type: 'setRangeValues', sheetId, range: address, values: data },
    values,
    range: address
  };
}
