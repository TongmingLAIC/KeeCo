import type { CSSProperties } from 'react';
import type { OfficeCommand, XlsxCellFormat, XlsxSheet } from '@keeco/shared/api/types/office';
import { sheetCellPosition } from './officeSheetWindow';

/** Split the workbook's sheet list into the tabs the strip shows and the ones
 * the 取消隐藏 submenu offers. Hidden tabs keep their order so unhiding one
 * puts it back where it was. */
export function officeSheetTabs(sheets: XlsxSheet[]): {
  visible: XlsxSheet[];
  hidden: XlsxSheet[];
} {
  return {
    visible: sheets.filter((sheet) => !sheet.visibility && !sheet.hidden),
    hidden: sheets.filter(
      (sheet) => sheet.visibility === 'hidden' || (!sheet.visibility && sheet.hidden)
    )
  };
}

export function sheetColumnName(column: number): string {
  let name = '';
  for (let value = column; value > 0; value = Math.floor((value - 1) / 26))
    name = String.fromCharCode(65 + ((value - 1) % 26)) + name;
  return name;
}

/** A cell's horizontal alignment as a CSS text-align value. The engine passes
 *  alignment@horizontal through verbatim, so an imported sheet can carry the
 *  Excel-only values CSS does not know: distributed maps to justify (two-end
 *  alignment), centerContinuous to center, and fill has no CSS equivalent. */
export function sheetCellTextAlign(
  align: string | undefined
): 'left' | 'right' | 'center' | 'justify' | undefined {
  switch (align) {
    case 'left':
    case 'right':
    case 'center':
    case 'justify':
      return align;
    case 'distributed':
      return 'justify';
    case 'centerContinuous':
      return 'center';
    default:
      return undefined;
  }
}

/** Excel's shrinkToFit keeps the cell text on one line by scaling it to the
 *  column width. CSS has no shrink-to-fit, so a fixed step down plus a single
 *  line is the closest native approximation, matching how the Word renderers
 *  handle a table cell's tcFitText. Returns an empty style when unset. */
export function sheetShrinkStyle(
  format: { shrinkToFit?: boolean; fontSizePt?: number } | undefined
): { fontSize?: string; whiteSpace?: 'nowrap' } {
  if (!format?.shrinkToFit) return {};
  return {
    fontSize: format.fontSizePt ? `${format.fontSizePt * 0.85}pt` : '0.85em',
    whiteSpace: 'nowrap'
  };
}

/** The hover text for a formula cell: the formula itself, plus — when the
 * engine deferred the result — why it could not yet produce a trustworthy
 * value. Undefined for ordinary cells. */
export function sheetFormulaTitle(cell?: {
  formula?: string;
  calculation?: string;
  calculationReason?: string;
}): string | undefined {
  if (!cell?.formula) return undefined;
  if (cell.calculation !== 'deferred') return `=${cell.formula}`;
  return `=${cell.formula} · ${cell.calculationReason ?? '结果待重算'}`;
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
  let columns = 1;
  const appendField = (value: string) => {
    const row = rows.at(-1)!;
    row.push(value);
    columns = Math.max(columns, row.length);
    if (rows.length * columns > 5000) throw new Error('一次最多粘贴 5000 个单元格。');
  };
  let field = '';
  let fieldStarted = false;
  let quoted = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (char === '"' && (quoted || !fieldStarted)) {
      fieldStarted = true;
      if (quoted && text[index + 1] === '"') {
        field += '"';
        index++;
      } else quoted = !quoted;
    } else if (!quoted && (char === '\t' || char === '\n' || char === '\r')) {
      appendField(field);
      field = '';
      fieldStarted = false;
      if (char !== '\t') {
        if (char === '\r' && text[index + 1] === '\n') index++;
        rows.push([]);
      }
    } else {
      field += char;
      fieldStarted = true;
    }
  }
  if (quoted) throw new Error('粘贴内容的引号没有闭合。');
  if (rows.length > 1 && !rows.at(-1)!.length && !fieldStarted) rows.pop();
  else appendField(field);
  return rows.map((row) => Array.from({ length: columns }, (_, index) => row[index] ?? ''));
}

const SHEET_MAX_CELL_LENGTH = 32767;

export function sheetCellInputValue(value: string): string | number {
  // Preserve identifiers, leading zeros and precision beyond 15 digits.
  return /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value) && value.replace(/[-.]/g, '').length <= 15
    ? Number(value)
    : value;
}

type SheetRect = { top: number; bottom: number; left: number; right: number };

function subtractRectFromRangeCommand(
  command: OfficeCommand,
  sheetId: string,
  cut: SheetRect
): OfficeCommand[] {
  if (
    command.type !== 'setRangeValues' ||
    command.sheetId !== sheetId ||
    !Array.isArray(command.values)
  )
    return [command];
  const matrix = command.values as unknown[][];
  const bounds = sheetReferenceRange(String(command.range));
  if (!bounds) return [command];
  const interTop = Math.max(bounds.top, cut.top);
  const interBottom = Math.min(bounds.bottom, cut.bottom);
  const interLeft = Math.max(bounds.left, cut.left);
  const interRight = Math.min(bounds.right, cut.right);
  if (interTop > interBottom || interLeft > interRight) return [command];
  const slice = (top: number, bottom: number, left: number, right: number): OfficeCommand[] => {
    if (top > bottom || left > right) return [];
    const values = matrix
      .slice(top - bounds.top, bottom - bounds.top + 1)
      .map((row) =>
        Array.isArray(row) ? row.slice(left - bounds.left, right - bounds.left + 1) : []
      );
    return [
      {
        ...command,
        range: `${sheetColumnName(left)}${top}:${sheetColumnName(right)}${bottom}`,
        values
      }
    ];
  };
  return [
    ...slice(bounds.top, interTop - 1, bounds.left, bounds.right),
    ...slice(interTop, interBottom, bounds.left, interLeft - 1),
    ...slice(interTop, interBottom, interRight + 1, bounds.right),
    ...slice(interBottom + 1, bounds.bottom, bounds.left, bounds.right)
  ];
}

function cellInRect(cell: string, cut: SheetRect): boolean {
  const position = sheetCellPosition(cell);
  return Boolean(
    position &&
    position.row >= cut.top &&
    position.row <= cut.bottom &&
    position.column >= cut.left &&
    position.column <= cut.right
  );
}

/**
 * Reconcile staged sheet value edits so restoring or overwriting a cell excludes
 * those coordinates from earlier staged range pastes/clears (and vice versa),
 * while keeping insertion order up to date.
 */
export function stageSheetCommands(
  staged: Record<string, OfficeCommand[]>,
  key: string,
  commands: OfficeCommand[]
): Record<string, OfficeCommand[]> {
  const ordered = { ...staged };
  delete ordered[key];
  let sheetId = '';
  let cut: SheetRect | undefined;
  let cutCellEntries = false;
  if (key.startsWith('cell:')) {
    const [, parsedSheet, cell] = key.split(':');
    sheetId = parsedSheet ?? '';
    const pos = cell ? sheetCellPosition(cell) : undefined;
    if (pos) cut = { top: pos.row, bottom: pos.row, left: pos.column, right: pos.column };
  } else if (key.startsWith('paste:') || key.startsWith('clear:')) {
    const firstColon = key.indexOf(':');
    const secondColon = key.indexOf(':', firstColon + 1);
    if (secondColon > firstColon) {
      sheetId = key.slice(firstColon + 1, secondColon);
      cut = sheetReferenceRange(key.slice(secondColon + 1));
      cutCellEntries = true;
    }
  }
  if (sheetId && cut) {
    const cellPrefix = `cell:${sheetId}:`;
    const pastePrefix = `paste:${sheetId}:`;
    const clearPrefix = `clear:${sheetId}:`;
    for (const [entryKey, entryCommands] of Object.entries(ordered)) {
      if (
        entryKey.startsWith(pastePrefix) ||
        (entryKey.startsWith(clearPrefix) && (key.startsWith('clear:') || !commands.length))
      ) {
        const next = entryCommands.flatMap((cmd) =>
          subtractRectFromRangeCommand(cmd, sheetId, cut)
        );
        if (next.length) ordered[entryKey] = next;
        else delete ordered[entryKey];
      } else if (cutCellEntries && entryKey.startsWith(cellPrefix)) {
        const entryCell = entryKey.slice(cellPrefix.length);
        if (cellInRect(entryCell, cut)) delete ordered[entryKey];
      }
    }
  }
  return { ...ordered, [key]: commands };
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
      if ([...value].length > SHEET_MAX_CELL_LENGTH) throw new Error('单元格文字超过 32767 字符。');
      values[
        `cell:${sheetId}:${sheetColumnName(start.column + columnIndex)}${start.row + rowIndex}`
      ] = value;
      return sheetCellInputValue(value);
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
  format?: XlsxCellFormat;
};

/**
 * Excel stores built-in number formats as an id and only redeclares the code in
 * `numFmts` when the workbook overrides it, so an untouched date, scientific or
 * text cell carries nothing but `numberFormatId`. Resolving the id here is what
 * lets the toolbar name the format and the painter copy it. Accounting ids
 * 41–44 use the standard built-in codes; explicit workbook codes take precedence.
 * Currency ids 5–8 remain unresolved because their codes depend on the locale.
 */
const SHEET_NUMBER_FORMATS: Record<number, string> = {
  1: '0',
  2: '0.00',
  3: '#,##0',
  4: '#,##0.00',
  9: '0%',
  10: '0.00%',
  11: '0.00E+00',
  12: '# ?/?',
  13: '# ??/??',
  // Matches the service's built-in table, which also names id 14 for agents.
  14: 'm/d/yyyy',
  15: 'd-mmm-yy',
  16: 'd-mmm',
  17: 'mmm-yy',
  18: 'h:mm AM/PM',
  19: 'h:mm:ss AM/PM',
  20: 'h:mm',
  21: 'h:mm:ss',
  22: 'm/d/yy h:mm',
  37: '#,##0 ;(#,##0)',
  38: '#,##0 ;[Red](#,##0)',
  39: '#,##0.00;(#,##0.00)',
  40: '#,##0.00;[Red](#,##0.00)',
  41: '_(* #,##0_);_(* (#,##0);_(* "-"_);_(@_)',
  42: '_("$"* #,##0_);_("$"* (#,##0);_("$"* "-"_);_(@_)',
  43: '_(* #,##0.00_);_(* (#,##0.00);_(* "-"??_);_(@_)',
  44: '_("$"* #,##0.00_);_("$"* (#,##0.00);_("$"* "-"??_);_(@_)',
  45: 'mm:ss',
  46: '[h]:mm:ss',
  47: 'mmss.0',
  48: '##0.0E+0',
  49: '@'
};

/** Format code a built-in number-format id stands for; empty when the workbook has to name it. */
export function sheetNumberFormat(id: number): string {
  return SHEET_NUMBER_FORMATS[id] ?? '';
}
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
    // A command can only draw a full box, so a partly ruled cell passes on no border.
    if (key === 'border' && source.borderEdges) continue;
    const value = source[key];
    if (value !== undefined && value !== '' && value !== 'transparent')
      Object.assign(patch, { [key]: value });
  }
  const numberFormat =
    typeof source.numberFormat === 'string'
      ? source.numberFormat
      : sheetNumberFormat(Number(source.numberFormatId ?? 0));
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
 * The browser supplies font-measured widths in column units; callers without a
 * rendered cell fall back to the character-width estimate.
 * Only cells the reader can see are measured, so a column whose longest value
 * sits outside the current window keeps its previous width.
 */
export function sheetAutoColumnWidths(
  cells: Map<string, SortableCell>,
  range: { left: number; right: number; top: number; bottom: number },
  measureWidth?: (text: string, address: string) => number | undefined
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
      const measured = measureWidth?.(text, `${sheetColumnName(column)}${row}`);
      widest = Math.max(
        widest,
        measured ?? Math.max(...text.split(/\r\n?|\n/).map(sheetTextWidth))
      );
    }
    if (!widest) continue;
    const width = Math.min(SHEET_MAX_COLUMN_WIDTH, Math.max(SHEET_MIN_COLUMN_WIDTH, widest + 2));
    widths.push({ column: sheetColumnName(column), width });
  }
  return widths;
}

export function sheetAutoRowHeights(
  cells: ReadonlyMap<string, SortableCell>,
  range: { left: number; right: number; top: number; bottom: number },
  columnWidths: Readonly<Record<string, number>> = {},
  defaultHeight = 15
): Array<{ row: number; height: number }> {
  const heights: Array<{ row: number; height: number }> = [];
  for (let row = range.top; row <= range.bottom; row += 1) {
    let height = defaultHeight;
    for (let column = range.left; column <= range.right; column += 1) {
      const name = sheetColumnName(column);
      const cell = cells.get(`${name}${row}`);
      if (!cell) continue;
      const text =
        cell.calculation === 'deferred'
          ? '待重算'
          : (cell.displayValue ?? cell.value ?? cell.rawValue ?? '');
      if (!text) continue;
      const fontSize = cell.format?.fontSizePt ?? 11;
      const fontScale = Number.isFinite(fontSize) && fontSize > 0 ? fontSize / 11 : 1;
      const width = Math.max(1, columnWidths[name] ?? 8.43);
      let lines = 0;
      for (const line of text.split(/\r\n?|\n/)) {
        lines += cell.format?.wrapText
          ? Math.max(1, Math.ceil((sheetTextWidth(line) * fontScale) / width))
          : 1;
      }
      height = Math.max(height, lines * defaultHeight * fontScale);
    }
    heights.push({
      row,
      height: Math.min(409, height > defaultHeight ? Math.ceil(height) : height)
    });
  }
  return heights;
}

/**
 * Find matching loaded cells in row-major order, skipping formula cells.
 * The same results drive navigation and the count shown in the find panel.
 * Matching ignores case and trims the query, as replacement does.
 */
export function sheetFindMatches(cells: Map<string, SortableCell>, needle: string): string[] {
  const matcher = sheetSearchMatcher(needle);
  if (!matcher) return [];
  return [...cells.entries()]
    .filter(([, cell]) => !cell.formula && matcher.test(cell.value ?? cell.rawValue ?? ''))
    .map(([address]) => ({ address, position: sheetCellPosition(address) }))
    .filter(
      (entry): entry is { address: string; position: { row: number; column: number } } =>
        entry.position !== undefined
    )
    .sort((left, right) =>
      left.position.row !== right.position.row
        ? left.position.row - right.position.row
        : left.position.column - right.position.column
    )
    .map((entry) => entry.address);
}

/** Find the next match after the active cell, wrapping to the first match. */
export function sheetFindCell(
  cells: Map<string, SortableCell>,
  needle: string,
  after?: string
): string | undefined {
  const entries = sheetFindMatches(cells, needle);
  const start = after ? sheetCellPosition(after) : undefined;
  if (!start) return entries[0];
  return (
    entries.find((address) => {
      const position = sheetCellPosition(address)!;
      return (
        position.row > start.row || (position.row === start.row && position.column > start.column)
      );
    }) ?? entries[0]
  );
}

/**
 * Replace every occurrence of `needle` in the loaded cells' text with
 * `replacement`, the text half of Excel's 查找和替换. Matching is trimmed and
 * case-insensitive like `sheetFindCell`, except `truncated` cells stay findable
 * while replacement skips them so partial excerpts cannot overwrite full text.
 *
 * Formula cells are skipped: their text is a computed value, and rewriting it
 * would silently discard the formula. `truncated` cells and results over the
 * 32767 character limit are skipped too. Returns undefined when nothing changed.
 */
export function sheetReplaceValues(
  cells: Map<string, SortableCell>,
  sheetId: string,
  find: string,
  replacement: string
):
  | {
      commands: OfficeCommand[];
      values: Record<string, string>;
      replaced: number;
      skippedTruncated: number;
    }
  | undefined {
  const matcher = sheetSearchMatcher(find, true);
  if (!matcher) return;
  const replacementCps = [...replacement].length;
  const changed: Record<string, string> = {};
  const commands: OfficeCommand[] = [];
  let replaced = 0;
  let skippedTruncated = 0;
  for (const [address, cell] of cells) {
    if (cell.formula) continue;
    const text = cell.value ?? cell.rawValue ?? '';
    if (cell.truncated) {
      if (matcher.test(text)) skippedTruncated += 1;
      continue;
    }
    const next = matcher.replace(text, replacement, replacementCps);
    if (next === undefined || next === text) continue;
    changed[`cell:${sheetId}:${address}`] = next;
    commands.push({ type: 'setRangeValues', sheetId, range: address, values: [[next]] });
    replaced += 1;
  }
  if (!replaced) return;
  return { commands, values: changed, replaced, skippedTruncated };
}

const SHEET_SEARCH_REGEX_MAX_UNITS = 500;

// Code points whose ECMAScript `/iu` simple case folding differs from
// `toUpperCase().toLowerCase()` / `toLowerCase()`.
const SPECIAL_UNICODE_FOLDS: Readonly<Record<number, number>> = {
  0x0131: 0x0131, // dotless ı stays distinct from i
  0x1fd3: 0x0390, // ΐ -> ΐ
  0x1fe3: 0x03b0, // ΰ -> ΰ
  0xfb06: 0xfb05 // ﬆ -> ﬅ
};

const bmpNonAsciiFolds = new Uint32Array(0x10000);
const nonAsciiAstralFoldCache = new Map<number, number>();
const nonAsciiAstralRing = new Uint32Array(4096);
let nonAsciiAstralCursor = 0;

function foldNonAsciiCodePoint(code: number): number {
  if (code <= 0xffff) {
    const cached = bmpNonAsciiFolds[code]!;
    if (cached) return cached;
  } else {
    const cached = nonAsciiAstralFoldCache.get(code);
    if (cached !== undefined) return cached;
  }
  const special = SPECIAL_UNICODE_FOLDS[code];
  let folded: number;
  if (special !== undefined) {
    folded = special;
  } else {
    const ch = String.fromCodePoint(code);
    const upper = ch.toUpperCase();
    const mapped = [...upper].length === 1 ? upper.toLowerCase() : ch.toLowerCase();
    folded = mapped.codePointAt(0)!;
  }
  if (code <= 0xffff) {
    bmpNonAsciiFolds[code] = folded;
  } else {
    if (nonAsciiAstralFoldCache.size >= 4096) {
      const evict = nonAsciiAstralRing[nonAsciiAstralCursor]!;
      if (evict) nonAsciiAstralFoldCache.delete(evict);
    }
    nonAsciiAstralRing[nonAsciiAstralCursor] = code;
    nonAsciiAstralCursor = (nonAsciiAstralCursor + 1) & 4095;
    nonAsciiAstralFoldCache.set(code, folded);
  }
  return folded;
}

/**
 * Tokenize text into case-folded integer code-point units with UTF-16
 * [start, end] spans and code-point counts, matching ECMAScript `/iu` plus
 * `İ` (U+0130) <-> `i\u0307` / `I\u0307` without conflating `İ` with plain `i`.
 */
function tokenizeSearchUnits(text: string): {
  codes: Uint32Array;
  starts: number[];
  ends: number[];
  cps: number[];
} {
  const codes: number[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  const cps: number[] = [];
  for (let index = 0; index < text.length;) {
    const charCode = text.charCodeAt(index);
    if (charCode < 0x80) {
      if ((charCode === 0x69 || charCode === 0x49) && text.charCodeAt(index + 1) === 0x0307) {
        codes.push(0x0130);
        starts.push(index);
        ends.push(index + 2);
        cps.push(2);
        index += 2;
        continue;
      }
      codes.push(charCode >= 0x41 && charCode <= 0x5a ? charCode + 32 : charCode);
      starts.push(index);
      ends.push(index + 1);
      cps.push(1);
      index += 1;
      continue;
    }
    const code = text.codePointAt(index)!;
    const nextIndex = index + (code > 0xffff ? 2 : 1);
    codes.push(code === 0x0130 ? 0x0130 : foldNonAsciiCodePoint(code));
    starts.push(index);
    ends.push(nextIndex);
    cps.push(1);
    index = nextIndex;
  }
  return { codes: Uint32Array.from(codes), starts, ends, cps };
}

function buildKmpLps(pattern: Uint32Array): Int32Array {
  const lps = new Int32Array(pattern.length);
  for (let i = 1, len = 0; i < pattern.length;) {
    if (pattern[i] === pattern[len]) {
      len += 1;
      lps[i] = len;
      i += 1;
    } else if (len > 0) {
      len = lps[len - 1]!;
    } else {
      i += 1;
    }
  }
  return lps;
}

/** Zero-allocation streaming KMP for find-only scans over cell text. */
function matchKmpFind(text: string, qCodes: Uint32Array, lps: Int32Array): boolean {
  const m = qCodes.length;
  const n = text.length;
  if (n < m) return false;
  let index = 0;
  let j = 0;
  while (index < n) {
    let key: number;
    const charCode = text.charCodeAt(index);
    if (charCode < 0x80) {
      if ((charCode === 0x69 || charCode === 0x49) && text.charCodeAt(index + 1) === 0x0307) {
        key = 0x0130;
        index += 2;
      } else {
        key = charCode >= 0x41 && charCode <= 0x5a ? charCode + 32 : charCode;
        index += 1;
      }
    } else {
      const code = text.codePointAt(index)!;
      const nextIndex = index + (code > 0xffff ? 2 : 1);
      key = code === 0x0130 ? 0x0130 : foldNonAsciiCodePoint(code);
      index = nextIndex;
    }
    while (j > 0 && key !== qCodes[j]) j = lps[j - 1]!;
    if (key === qCodes[j]) {
      j += 1;
      if (j === m) return true;
    }
  }
  return false;
}

function matchKmpReplace(
  text: string,
  qCodes: Uint32Array,
  lps: Int32Array,
  replacement: string,
  replacementCps: number
): string | undefined {
  if (!matchKmpFind(text, qCodes, lps)) return undefined;
  const { codes, starts, ends, cps } = tokenizeSearchUnits(text);
  const cpPrefix = new Int32Array(codes.length + 1);
  for (let k = 0; k < cps.length; k += 1) cpPrefix[k + 1] = cpPrefix[k]! + cps[k]!;
  let i = 0;
  let j = 0;
  let emitUnit = 0;
  let emitUtf16 = 0;
  let outCps = 0;
  let matched = false;
  let out = '';
  while (i < codes.length) {
    if (codes[i] === qCodes[j]) {
      i += 1;
      j += 1;
      if (j === qCodes.length) {
        matched = true;
        const matchUnitStart = i - j;
        outCps += cpPrefix[matchUnitStart]! - cpPrefix[emitUnit]! + replacementCps;
        // Bail out before allocating oversized replacement strings.
        if (outCps > SHEET_MAX_CELL_LENGTH) return undefined;
        out += text.slice(emitUtf16, starts[matchUnitStart]!) + replacement;
        emitUnit = i;
        emitUtf16 = ends[i - 1]!;
        j = 0;
      }
    } else if (j > 0) {
      j = lps[j - 1]!;
    } else {
      i += 1;
    }
  }
  if (!matched) return undefined;
  outCps += cpPrefix[codes.length]! - cpPrefix[emitUnit]!;
  if (outCps > SHEET_MAX_CELL_LENGTH) return undefined;
  return out + text.slice(emitUtf16);
}

function countCodePoints(text: string, from: number, to: number): number {
  let count = 0;
  for (let index = from; index < to;) {
    const code = text.codePointAt(index)!;
    index += code > 0xffff ? 2 : 1;
    count += 1;
  }
  return count;
}

function replaceWithPattern(
  text: string,
  pattern: RegExp,
  replacement: string,
  replacementCps: number
): string | undefined {
  pattern.lastIndex = 0;
  let match = pattern.exec(text);
  if (!match) return undefined;
  let emitUtf16 = 0;
  let outCps = 0;
  let out = '';
  while (match) {
    outCps += countCodePoints(text, emitUtf16, match.index) + replacementCps;
    if (outCps > SHEET_MAX_CELL_LENGTH) return undefined;
    out += text.slice(emitUtf16, match.index) + replacement;
    emitUtf16 = match.index + match[0].length;
    if (match[0].length === 0) break;
    match = pattern.exec(text);
  }
  outCps += countCodePoints(text, emitUtf16, text.length);
  if (outCps > SHEET_MAX_CELL_LENGTH) return undefined;
  return out + text.slice(emitUtf16);
}

function compileCheckedPattern(query: string, global: boolean): RegExp | undefined {
  const source = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  try {
    const pattern = new RegExp(source, global ? 'giu' : 'iu');
    pattern.test('a');
    pattern.test('\u4e2d');
    pattern.lastIndex = 0;
    return pattern;
  } catch {
    return undefined;
  }
}

/**
 * Compile a Unicode case-insensitive literal matcher shared by find,
 * navigation, and replacement. Short queries free of `i`/`I`/`İ`/`\u0307`
 * use native `/iu` RegExp for SIMD scan speed; `i`/`I`/dotted-I/combining-dot
 * and long queries use streaming linear-time KMP with identical case folding.
 */
function sheetSearchMatcher(
  needle: string,
  global = false
):
  | {
      test: (text: string) => boolean;
      replace: (text: string, replacement: string, replacementCps: number) => string | undefined;
    }
  | undefined {
  const query = needle.trim();
  if (!query || query.length > SHEET_MAX_CELL_LENGTH * 2) return undefined;
  const qCodes = tokenizeSearchUnits(query).codes;
  if (qCodes.length > SHEET_MAX_CELL_LENGTH) return undefined;
  const hasDottedFamily =
    query.includes('i') ||
    query.includes('I') ||
    query.includes('\u0130') ||
    query.includes('\u0307');
  if (!hasDottedFamily && qCodes.length <= SHEET_SEARCH_REGEX_MAX_UNITS) {
    const pattern = compileCheckedPattern(query, global);
    if (pattern) {
      return {
        test: (text) => {
          pattern.lastIndex = 0;
          return pattern.test(text);
        },
        replace: (text, replacement, replacementCps) =>
          replaceWithPattern(text, pattern, replacement, replacementCps)
      };
    }
  }
  const lps = buildKmpLps(qCodes);
  return {
    test: (text) => matchKmpFind(text, qCodes, lps),
    replace: (text, replacement, replacementCps) =>
      matchKmpReplace(text, qCodes, lps, replacement, replacementCps)
  };
}

/**
 * The client sorts the row numbers by the chosen column. The engine moves the
 * original cell contents in that order, after applying any staged edits.
 * The header row stays in place when `header` is set.
 *
 * The sheet data omits cells that carry no value, formula or style, so an
 * absent entry is not necessarily unloaded. `loadedRange` names the cells the
 * caller has actually loaded: inside it an absent cell is a real blank that
 * sorts as an empty value. Outside it the sort is refused because the order
 * cannot be determined. Without `loadedRange` only present cells count as
 * loaded, which keeps the conservative reading for callers that cannot describe
 * their window.
 */
export function sheetSortValues(
  cells: Map<string, SortableCell>,
  sheetId: string,
  range: string,
  descending: boolean,
  header: boolean,
  /** Zero-based column inside the range whose values drive the order. */
  sortColumn = 0,
  /** Cells the caller has loaded; defaults to only the cells present in `cells`. */
  loadedRange?: string
): { command: OfficeCommand } | undefined {
  const area = sheetRange(range);
  if (!area) return;
  const first = header ? area.top + 1 : area.top;
  if (first >= area.bottom) return;
  const keyIndex = Math.trunc(sortColumn);
  if (!Number.isInteger(keyIndex) || keyIndex < 0 || keyIndex > area.right - area.left) return;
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
  for (let row = area.top; row <= area.bottom; row += 1) {
    for (let column = area.left; column <= area.right; column += 1) {
      const cell = cells.get(`${sheetColumnName(column)}${row}`);
      if (!known(row, column) || (row >= first && cell?.truncated)) return;
    }
  }
  const rows = Array.from({ length: area.bottom - first + 1 }, (_, offset) => {
    const row = first + offset;
    const cell = cells.get(`${sheetColumnName(area.left + keyIndex)}${row}`);
    const key = cell?.formula ? `=${cell.formula}` : (cell?.value ?? cell?.rawValue ?? '');
    return { row, key };
  });
  const numeric = (value: string) => {
    const number = Number(value);
    return value.trim() !== '' && Number.isFinite(number) ? number : undefined;
  };
  rows.sort((left, right) => {
    const a = numeric(left.key),
      b = numeric(right.key);
    // Preserve the toolbar's numeric-first comparison and locale-based text order.
    const order =
      a !== undefined && b !== undefined
        ? a - b
        : a !== undefined
          ? -1
          : b !== undefined
            ? 1
            : left.key.localeCompare(right.key);
    return descending ? -order : order;
  });
  return {
    command: {
      type: 'reorderRangeRows',
      sheetId,
      range: `${sheetColumnName(area.left)}${first}:${sheetColumnName(area.right)}${area.bottom}`,
      sourceRows: rows.map(({ row }) => row)
    }
  };
}

/**
 * Excel's 删除重复项: keep the first row of each distinct full-row key inside the
 * selection and delete every later duplicate. Works bottom-up so each `deleteRows`
 * command sees the original row numbers. Returns the commands and the count of
 * rows removed, or undefined when nothing is loaded, the range is a single row,
 * or a row holds a truncated/unread cell (deleting it blind could lose data).
 */
export function sheetDedupeRows(
  cells: Map<string, SortableCell>,
  sheetId: string,
  range: string,
  header: boolean,
  loadedRange?: string
): { commands: OfficeCommand[]; removed: number } | undefined {
  const area = sheetRange(range);
  if (!area) return;
  const first = header ? area.top + 1 : area.top;
  if (first > area.bottom) return;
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
  const rowKey = (row: number): string | undefined => {
    const parts: string[] = [];
    for (let column = area.left; column <= area.right; column += 1) {
      const cell = cells.get(`${sheetColumnName(column)}${row}`);
      if (!known(row, column) || cell?.truncated) return undefined;
      parts.push(cell?.formula ? `=${cell.formula}` : (cell?.value ?? cell?.rawValue ?? ''));
    }
    return parts.join('\u0000');
  };
  const seen = new Set<string>();
  const duplicates: number[] = [];
  for (let row = first; row <= area.bottom; row += 1) {
    const key = rowKey(row);
    if (key === undefined) return;
    if (seen.has(key)) duplicates.push(row);
    else seen.add(key);
  }
  if (!duplicates.length) return { commands: [], removed: 0 };
  // Merge consecutive duplicate rows into one deleteRows band per run.
  const commands: OfficeCommand[] = [];
  let start = duplicates[0]!;
  let previous = start;
  const flush = () =>
    commands.push({ type: 'deleteRows', sheetId, atRow: start, count: previous - start + 1 });
  for (const row of duplicates.slice(1)) {
    if (row === previous + 1) {
      previous = row;
      continue;
    }
    flush();
    start = row;
    previous = row;
  }
  flush();
  // Each deleteRows shifts later rows up, so delete the highest band first and
  // every remaining band keeps its original row number.
  commands.reverse();
  return { commands, removed: duplicates.length };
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
    // rawValue is the shared-string index, or '' for inline text; value holds the text.
    const text = cell?.value ?? cell?.rawValue ?? '';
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
        (existing?.value ?? existing?.rawValue ?? existing?.displayValue ?? '') !== ''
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
      return sheetCellInputValue(value);
    })
  );
  return {
    command: { type: 'setRangeValues', sheetId, range: address, values: data },
    values,
    range: address
  };
}

/**
 * Number formats offered in the format menu. The first group is what most
 * sheets need; the rest mirror Excel's own built-ins. The label is the
 * translator key, the value is the OOXML format code the engine stores — any
 * code works, so this table is the only place to add one.
 */
export const SHEET_NUMBER_FORMAT_OPTIONS: ReadonlyArray<{ code: string; label: string }> = [
  { code: '', label: '常规' },
  { code: '0', label: '整数' },
  { code: '0.00', label: '两位小数' },
  { code: '0%', label: '百分比' },
  { code: '0.00%', label: '百分比 · 两位小数' },
  { code: '#,##0.##', label: '千位分隔' },
  { code: '#,##0.00', label: '千位分隔 · 两位小数' },
  // Currency symbols are literal text, so the format quotes them as Excel does.
  { code: '"¥"#,##0.00', label: '货币 · 两位小数' },
  { code: '#,##0.00_);[Red](#,##0.00)', label: '会计专用 · 两位小数' },
  { code: '0.00E+00', label: '科学计数' },
  { code: 'yyyy-mm-dd', label: '日期' },
  { code: 'yyyy-mm-dd hh:mm', label: '日期和时间' },
  { code: 'hh:mm:ss', label: '时间' },
  { code: '@', label: '文本' }
];

/**
 * Menu entries for the format dropdown. A format the sheet already carries but
 * the table does not list is appended so the select never shows a blank label.
 */
export function sheetNumberFormatOptions(current: string): Array<{ value: string; label: string }> {
  const options = SHEET_NUMBER_FORMAT_OPTIONS.map(({ code, label }) => ({ value: code, label }));
  if (!SHEET_NUMBER_FORMAT_OPTIONS.some(({ code }) => code === current))
    options.push({ value: current, label: current });
  return options;
}

/**
 * A CSS background for a cell's OOXML fill pattern (fills@patternType). Solid
 * fills use the flat fill colour, so they return undefined. Strokes use a
 * neutral grey that reads on any fill colour; Excel's pattern foreground colour
 * is not part of the inspected format.
 */
export function sheetFillPatternImage(
  pattern: string | undefined
): { image: string; size?: string } | undefined {
  if (!pattern || pattern === 'solid') return undefined;
  const stroke = 'rgba(0, 0, 0, 0.28)'; // token-exempt: Excel pattern ink must match the printed sheet across app themes.
  switch (pattern) {
    case 'gray125':
    case 'gray0625':
    case 'lightGray':
    case 'mediumGray':
    case 'darkGray':
      return {
        image: 'radial-gradient(circle, rgba(0,0,0,0.32) 1px, transparent 1px)',
        size: '4px 4px'
      };
    case 'lightUp':
    case 'darkUp':
      return { image: `repeating-linear-gradient(45deg, ${stroke} 0 1px, transparent 1px 5px)` };
    case 'lightDown':
    case 'darkDown':
      return { image: `repeating-linear-gradient(-45deg, ${stroke} 0 1px, transparent 1px 5px)` };
    case 'lightHorizontal':
    case 'darkHorizontal':
      return { image: `repeating-linear-gradient(0deg, ${stroke} 0 1px, transparent 1px 5px)` };
    case 'lightVertical':
    case 'darkVertical':
      return { image: `repeating-linear-gradient(90deg, ${stroke} 0 1px, transparent 1px 5px)` };
    default:
      return undefined;
  }
}

const BORDER_WIDTHS: Record<string, number> = {
  thin: 1,
  medium: 2,
  thick: 3,
  double: 3,
  dashed: 1,
  dotted: 1
};
const borderRule = (style: string, ink: string) =>
  `${BORDER_WIDTHS[style]}px ${['double', 'dashed', 'dotted'].includes(style) ? style : 'solid'} ${ink}`;

/** The rules a cell stores, each on its own side in its own colour. */
export function sheetCellBorder(
  format: XlsxCellFormat | undefined,
  ink = 'currentColor'
): CSSProperties {
  if (!format?.border || !BORDER_WIDTHS[format.border]) return {};
  if (!format.borderEdges) return { border: borderRule(format.border, ink) };
  const { top, right, bottom, left } = format.borderEdges;
  const edge = (value?: string) => {
    if (!value) return undefined;
    const [style, color = ink] = value.split(' ');
    return borderRule(style!, color);
  };
  return {
    ...(top && { borderTop: edge(top) }),
    ...(right && { borderRight: edge(right) }),
    ...(bottom && { borderBottom: edge(bottom) }),
    ...(left && { borderLeft: edge(left) })
  };
}

/** The same rules for the editable grid. Solid ones are inset shadows, which leave cell sizes
 * unchanged and share the property with the ring around the active cell. */
export function sheetGridBorder(
  format: XlsxCellFormat,
  active: boolean,
  paint: (color: string) => string | undefined
): CSSProperties {
  if (!format.border || !BORDER_WIDTHS[format.border]) return {};
  const edges =
    format.borderEdges ??
    ({
      top: format.border,
      right: format.border,
      bottom: format.border,
      left: format.border
    } satisfies XlsxCellFormat['borderEdges']);
  const style: CSSProperties = {};
  const shadows = active ? ['var(--office-active-cell-ring)'] : [];
  for (const [side, value] of Object.entries(edges)) {
    const [rule, color] = value.split(' ');
    const ink = (color && paint(color)) || 'currentColor';
    const width = BORDER_WIDTHS[rule!]!;
    if (rule === 'dashed' || rule === 'dotted')
      Object.assign(style, {
        [`border${side[0]!.toUpperCase()}${side.slice(1)}`]: borderRule(rule, ink)
      });
    else {
      const x = side === 'left' ? width : side === 'right' ? -width : 0;
      const y = side === 'top' ? width : side === 'bottom' ? -width : 0;
      shadows.push(`inset ${x}px ${y}px 0 0 ${ink}`);
    }
  }
  if (shadows.length) style.boxShadow = shadows.join(', ');
  return style;
}

/**
 * A CSS background for a cell's diagonal border (border@diagonal). The gradient
 * stops sit just either side of the line so it reads as a single stroke.
 */
export function sheetDiagonalBorderImage(
  diagonal: 'up' | 'down' | 'both' | undefined
): string | undefined {
  const strokes = [
    diagonal === 'up' || diagonal === 'both'
      ? 'linear-gradient(to top right, transparent 49%, currentColor 49%, currentColor 51%, transparent 51%)'
      : '',
    diagonal === 'down' || diagonal === 'both'
      ? 'linear-gradient(to bottom right, transparent 49%, currentColor 49%, currentColor 51%, transparent 51%)'
      : ''
  ].filter(Boolean);
  return strokes.length ? strokes.join(', ') : undefined;
}

/**
 * Step the decimal places of a numeric format code, mirroring Excel's
 * Increase/Decrease Decimal buttons. `0`, `0.0`, `0.00` … grow or shrink one
 * decimal; a percent keeps its `%`; a General or text cell falls back to a
 * plain decimal number. Non-numeric formats (dates, currency symbols) are
 * left alone because changing their precision would corrupt the meaning.
 */
export function stepDecimalPlaces(code: string, delta: 1 | -1): string {
  const current = code || '0';
  const match = /^(.*?)([0#])(?:\.([0#]*))?(%?)$/.exec(current);
  // Only the plain number/percent shape is safe to retarget; anything with a
  // thousands separator, literal text or date tokens is returned unchanged.
  if (!match || /[^0#.%]/.test(current)) return code;
  const [, prefix, integerDigit, decimals = '', percent] = match;
  const places = Math.min(10, Math.max(0, decimals.length + delta));
  const decimalPart = places > 0 ? `.${'0'.repeat(places)}` : '';
  return `${prefix}${integerDigit}${decimalPart}${percent}`;
}
