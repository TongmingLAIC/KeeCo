import { assertDocumentResources, documentByteBudget } from '@keeco/document/portable';
import { packagePath as posix } from './package-path.js';
import {
  OfficeError,
  renderStoredChart,
  assertOfficeControlBudget,
  applyBytePatches,
  attr,
  directChildren,
  escapeXmlText,
  parseXml,
  walkElements,
  zipFromParts,
  isOfficeThemeId,
  officeChartStyle,
  paintThemeXml,
  recolorStoredPart,
  recolorXlsxStyles,
  themeVariantColors,
  type XmlElement
} from '@keeco/office-kernel';
import { officePlatform } from './platform.js';
import { OoxmlPackage } from './ooxml-package.js';
import { tableStyleResolver, type TableStyleRule } from './xlsx-table-style.js';
import { calculateSheetCells, displaySheetValue, type CalculatedCell } from './xlsx-calculation.js';
import {
  namedCellStyleIndex,
  parseXlsxStylePatch,
  prepareXlsxStyles,
  xlsxStylePart,
  XlsxStyleRegistry,
  type XlsxStylePatch
} from './xlsx-style.js';

const SHEET = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';
const CHART = 'http://schemas.openxmlformats.org/drawingml/2006/chart';
/** Microsoft extension namespaces for extended validation formulas (x14) and
 * sparkline formulas (`xm:f`). */
const SHEET_X14 = 'http://schemas.microsoft.com/office/spreadsheetml/2009/9/main';
const SHEET_XM = 'http://schemas.microsoft.com/office/excel/2006/main';
const WORKSHEET_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml';
const DC = 'http://purl.org/dc/elements/1.1/';
const CORE_PROPERTIES = 'http://schemas.openxmlformats.org/package/2006/metadata/core-properties';
const WINDOW_ROWS = 50;
const WINDOW_COLUMNS = 20;

type SheetVisibility = 'visible' | 'hidden' | 'veryHidden';

interface SheetEntry {
  id: string;
  name: string;
  part: string;
  visibility: SheetVisibility;
}

interface SheetCell {
  cell: string;
  row: number;
  column: number;
  value: string;
  rawValue: string;
  formula: string;
  type: string;
  style: number;
}

interface ParsedSheet {
  cells: SheetCell[];
  rowCount: number;
  columnCount: number;
  expandedCells: number;
  protected: boolean;
  formula: boolean;
  sortConstraint: boolean;
  mergedCells: string[];
  frozenRows: number;
  frozenColumns: number;
  autoFilter?: string;
  /** Worksheet tab color as #RRGGBB, read from sheetPr/tabColor. */
  tabColor?: string;
  /** True when the tab carries any tabColor, including theme or indexed colors
   * that expose no rgb value, so the UI can offer to clear it. */
  tabColored?: boolean;
}

export interface XlsxInspectTarget {
  sheetId: string;
  cell?: string;
  rowStart?: number;
  columnStart?: number;
  rowCount?: number;
  columnCount?: number;
}

interface XlsxResult {
  document: Uint8Array;
  metadata: Record<string, unknown>;
}

type CellEdit =
  | { type: 'addSheet'; name: string }
  | { type: 'renameSheet'; sheetId: string; name: string }
  | { type: 'deleteSheet'; sheetId: string }
  | { type: 'duplicateSheet'; sheetId: string; name?: string }
  | { type: 'setSheetVisibility'; sheetId: string; visibility: 'visible' | 'hidden' }
  | { type: 'setSheetTabColor'; sheetId: string; color?: string }
  | { type: 'setTableCell'; sheetId: string; cell: string; value?: string; number?: number }
  | { type: 'setCellFormula'; sheetId: string; cell: string; formula: string }
  | ({ type: 'setCellStyle'; sheetId: string; cell: string } & XlsxStylePatch)
  | { type: 'setRangeStyle'; sheetId: string; range: string; style: XlsxStylePatch }
  | { type: 'deleteChart'; sheetId: string; chartId: string }
  | { type: 'moveChart'; sheetId: string; chartId: string; deltaX: number; deltaY: number }
  | { type: 'setColumnWidth'; sheetId: string; column: string; width: number }
  | { type: 'setColumnHidden'; sheetId: string; column: string; hidden: boolean }
  | { type: 'setRowHeight'; sheetId: string; row: number; height: number }
  | { type: 'setRowHidden'; sheetId: string; row: string; hidden: boolean }
  | { type: 'mergeCells'; sheetId: string; range: string }
  | { type: 'unmergeCells'; sheetId: string; range: string }
  | { type: 'setAutoFilter'; sheetId: string; range: string; enabled: boolean }
  | {
      type: 'setTable';
      sheetId: string;
      range: string;
      name?: string;
      styleName?: string;
      totalsRow?: boolean;
    }
  | { type: 'removeTable'; sheetId: string; tableName: string }
  | { type: 'setTableStyle'; sheetId: string; tableName: string; styleName: string }
  | {
      type: 'insertChart';
      sheetId: string;
      range: string;
      chartType?: 'column' | 'bar' | 'line' | 'pie';
      title?: string;
    }
  | {
      type: 'setRangeValues';
      sheetId: string;
      range: string;
      values: Array<Array<string | number | boolean | null>>;
      parseFormulas?: boolean;
    }
  | { type: 'freezePanes'; sheetId: string; frozenRows: number; frozenColumns: number }
  | { type: 'moveSheet'; sheetId: string; toIndex: number };
type CellValueEdit = Extract<CellEdit, { type: 'setTableCell' | 'setCellFormula' }>;

function parseCellEdits(raw: unknown): CellEdit[] {
  assertOfficeControlBudget(raw);
  if (!Array.isArray(raw) || raw.length < 1)
    throw new OfficeError('operationInvalid', 'Spreadsheet commands must be a bounded array.');
  let rangeCells = 0;
  return raw.map((item: unknown) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item))
      throw new OfficeError('operationInvalid', 'Spreadsheet command is invalid.');
    const command = item as Record<string, unknown>;
    if (
      ![
        'setTableCell',
        'setCellFormula',
        'setCellStyle',
        'setRangeStyle',
        'setColumnWidth',
        'setColumnHidden',
        'setRowHidden',
        'setRowHeight',
        'mergeCells',
        'unmergeCells',
        'setAutoFilter',
        'setTable',
        'setTableStyle',
        'removeTable',
        'insertChart',
        'moveChart',
        'deleteChart',
        'setRangeValues',
        'freezePanes',
        'addSheet',
        'renameSheet',
        'deleteSheet',
        'moveSheet',
        'duplicateSheet',
        'setSheetVisibility',
        'setSheetTabColor'
      ].includes(String(command['type']))
    )
      throw new OfficeError('operationUnsupported', 'Spreadsheet command is not implemented yet.');
    if (command['type'] === 'addSheet' || command['type'] === 'renameSheet') {
      if (
        Object.keys(command).some(
          (key) =>
            !['type', 'name', ...(command['type'] === 'renameSheet' ? ['sheetId'] : [])].includes(
              key
            )
        ) ||
        !validSheetName(command['name']) ||
        (command['type'] === 'renameSheet' &&
          (typeof command['sheetId'] !== 'string' || !/^s[1-9][0-9]*$/.test(command['sheetId'])))
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet sheet name or target is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'deleteSheet') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId'].includes(key)) ||
        typeof command['sheetId'] !== 'string' ||
        !/^s[1-9][0-9]*$/.test(command['sheetId'])
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet sheet target is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'moveSheet') {
      // toIndex is the zero-based position in the visible tab order.
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'toIndex'].includes(key)) ||
        typeof command['sheetId'] !== 'string' ||
        !/^s[1-9][0-9]*$/.test(command['sheetId']) ||
        boundedInteger(command['toIndex'], 0, 16_383) === null
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet sheet position is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'duplicateSheet') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'name'].includes(key)) ||
        typeof command['sheetId'] !== 'string' ||
        !/^s[1-9][0-9]*$/.test(command['sheetId']) ||
        (command['name'] !== undefined && !validSheetName(command['name']))
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet sheet copy is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setSheetVisibility') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'visibility'].includes(key)) ||
        typeof command['sheetId'] !== 'string' ||
        !/^s[1-9][0-9]*$/.test(command['sheetId']) ||
        !['visible', 'hidden'].includes(String(command['visibility']))
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet sheet visibility is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setSheetTabColor') {
      const color = command['color'];
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'color'].includes(key)) ||
        typeof command['sheetId'] !== 'string' ||
        !/^s[1-9][0-9]*$/.test(command['sheetId']) ||
        (color !== undefined && !(typeof color === 'string' && /^#[0-9a-fA-F]{6}$/.test(color)))
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet tab color is invalid.');
      return command as CellEdit;
    }
    if (typeof command['sheetId'] !== 'string' || !/^s[1-9][0-9]*$/.test(command['sheetId']))
      throw new OfficeError('operationInvalid', 'Spreadsheet sheet target is invalid.');
    if (command['type'] === 'duplicateSheet') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'name'].includes(key)) ||
        (command['name'] !== undefined && !validSheetName(command['name']))
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet sheet name is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setSheetVisibility') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'visibility'].includes(key)) ||
        (command['visibility'] !== 'visible' && command['visibility'] !== 'hidden')
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet sheet visibility is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setCellStyle' || command['type'] === 'setRangeStyle') {
      const { type, sheetId, cell, range, style, ...properties } = command;
      if (type === 'setCellStyle') {
        if (
          typeof cell !== 'string' ||
          !cellPosition(cell) ||
          range !== undefined ||
          style !== undefined
        )
          throw new OfficeError('operationInvalid', 'Spreadsheet style target is invalid.');
        rangeCells++;
        assertDocumentResources(rangeCells * 128, 'Excel 范围编辑');
        return { type, sheetId, cell, ...parseXlsxStylePatch(properties) } as CellEdit;
      }
      const bounds = typeof range === 'string' ? rangeBounds(range) : null;
      if (!bounds || cell !== undefined || Object.keys(properties).length)
        throw new OfficeError('operationInvalid', 'Spreadsheet style range is invalid.');
      rangeCells += (bounds.right - bounds.left + 1) * (bounds.bottom - bounds.top + 1);
      assertDocumentResources(rangeCells * 128, 'Excel 范围编辑');
      return { type, sheetId, range, style: parseXlsxStylePatch(style) } as CellEdit;
    }
    if (command['type'] === 'setTable') {
      const bounds = typeof command['range'] === 'string' ? rangeBounds(command['range']) : null;
      const totalsRow = command['totalsRow'] === undefined ? false : command['totalsRow'];
      const name = command['name'];
      const styleName = command['styleName'];
      if (
        Object.keys(command).some(
          (key) => !['type', 'sheetId', 'range', 'name', 'styleName', 'totalsRow'].includes(key)
        ) ||
        typeof command['sheetId'] !== 'string' ||
        !/^s[1-9][0-9]*$/.test(command['sheetId']) ||
        !bounds ||
        bounds.bottom - bounds.top + 1 < (totalsRow === true ? 3 : 2) ||
        typeof totalsRow !== 'boolean' ||
        (name !== undefined && (typeof name !== 'string' || !validTableName(name))) ||
        (styleName !== undefined && (typeof styleName !== 'string' || !validTableName(styleName)))
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet table is invalid.');
      rangeCells += (bounds.right - bounds.left + 1) * (bounds.bottom - bounds.top + 1);
      assertDocumentResources(rangeCells * 128, 'Excel 范围编辑');
      return command as CellEdit;
    }
    if (command['type'] === 'moveChart' || command['type'] === 'deleteChart') {
      if (
        Object.keys(command).some(
          (key) =>
            !(
              command['type'] === 'deleteChart'
                ? ['type', 'sheetId', 'chartId']
                : ['type', 'sheetId', 'chartId', 'deltaX', 'deltaY']
            ).includes(key)
        ) ||
        typeof command['sheetId'] !== 'string' ||
        !/^s[1-9][0-9]*$/.test(command['sheetId']) ||
        typeof command['chartId'] !== 'string' ||
        !/^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/.test(command['chartId']) ||
        (command['type'] === 'moveChart' &&
          ![command['deltaX'], command['deltaY']].every(
            (value) =>
              typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1_000_000
          ))
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet chart position is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setTableStyle' || command['type'] === 'removeTable') {
      if (
        Object.keys(command).some(
          (key) =>
            !(
              command['type'] === 'removeTable'
                ? ['type', 'sheetId', 'tableName']
                : ['type', 'sheetId', 'tableName', 'styleName']
            ).includes(key)
        ) ||
        typeof command['sheetId'] !== 'string' ||
        !/^s[1-9][0-9]*$/.test(command['sheetId']) ||
        typeof command['tableName'] !== 'string' ||
        !validTableName(command['tableName']) ||
        (command['type'] === 'setTableStyle' &&
          (typeof command['styleName'] !== 'string' || !validTableName(command['styleName'])))
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet table style is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'insertChart') {
      const bounds = typeof command['range'] === 'string' ? rangeBounds(command['range']) : null;
      const chartType = command['chartType'] === undefined ? 'column' : command['chartType'];
      const title = command['title'];
      if (
        Object.keys(command).some(
          (key) => !['type', 'sheetId', 'range', 'chartType', 'title'].includes(key)
        ) ||
        typeof command['sheetId'] !== 'string' ||
        !/^s[1-9][0-9]*$/.test(command['sheetId']) ||
        !bounds ||
        bounds.bottom <= bounds.top ||
        bounds.right <= bounds.left ||
        !['column', 'bar', 'line', 'pie'].includes(String(chartType)) ||
        (chartType === 'pie' && bounds.right - bounds.left > 1) ||
        (title !== undefined &&
          (typeof title !== 'string' ||
            title.trim() === '' ||
            [...title].length > 80 ||
            !validCellText(title)))
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet chart is invalid.');
      rangeCells += (bounds.right - bounds.left + 1) * (bounds.bottom - bounds.top + 1);
      assertDocumentResources(rangeCells * 128, 'Excel 范围编辑');
      return { ...command, chartType } as CellEdit;
    }
    if (command['type'] === 'freezePanes') {
      if (
        Object.keys(command).some(
          (key) => !['type', 'sheetId', 'frozenRows', 'frozenColumns'].includes(key)
        ) ||
        boundedInteger(command['frozenRows'], 0, 1_048_575) === null ||
        boundedInteger(command['frozenColumns'], 0, 16_383) === null
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet frozen panes are invalid.');
      return command as CellEdit;
    }
    if (
      command['type'] === 'mergeCells' ||
      command['type'] === 'unmergeCells' ||
      command['type'] === 'setAutoFilter' ||
      command['type'] === 'setRangeValues'
    ) {
      const bounds = typeof command['range'] === 'string' ? rangeBounds(command['range']) : null;
      if (
        Object.keys(command).some(
          (key) =>
            ![
              'type',
              'sheetId',
              'range',
              ...(command['type'] === 'setAutoFilter' ? ['enabled'] : []),
              ...(command['type'] === 'setRangeValues' ? ['values', 'parseFormulas'] : [])
            ].includes(key)
        ) ||
        (command['type'] === 'setAutoFilter' && typeof command['enabled'] !== 'boolean') ||
        !bounds
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet range is invalid.');
      if (command['type'] === 'setRangeValues') {
        const values = command['values'];
        if (
          !Array.isArray(values) ||
          values.length !== bounds.bottom - bounds.top + 1 ||
          (command['parseFormulas'] !== undefined &&
            typeof command['parseFormulas'] !== 'boolean') ||
          values.some(
            (row) =>
              !Array.isArray(row) ||
              row.length !== bounds.right - bounds.left + 1 ||
              row.some((value: unknown) => {
                if (value === null || typeof value === 'boolean') return false;
                if (typeof value === 'number') return !Number.isFinite(value);
                if (typeof value !== 'string') return true;
                if ([...value].length > 32_767 || !validCellText(value)) return true;
                return (
                  command['parseFormulas'] === true &&
                  value.startsWith('=') &&
                  (value.slice(1).trim() === '' || value.length > 8_192)
                );
              })
          )
        )
          throw new OfficeError('operationInvalid', 'Spreadsheet range values are invalid.');
      }
      rangeCells += (bounds.right - bounds.left + 1) * (bounds.bottom - bounds.top + 1);
      assertDocumentResources(rangeCells * 128, 'Excel 范围编辑');
      return command as CellEdit;
    }
    if (command['type'] === 'setColumnWidth') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'column', 'width'].includes(key)) ||
        typeof command['column'] !== 'string' ||
        columnBounds(command['column']) === null ||
        typeof command['width'] !== 'number' ||
        !Number.isFinite(command['width']) ||
        command['width'] < 0 ||
        command['width'] > 255
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet column width is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setColumnHidden') {
      if (
        Object.keys(command).some(
          (key) => !['type', 'sheetId', 'column', 'hidden'].includes(key)
        ) ||
        typeof command['column'] !== 'string' ||
        columnBounds(command['column']) === null ||
        typeof command['hidden'] !== 'boolean'
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet column visibility is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setRowHidden') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'row', 'hidden'].includes(key)) ||
        typeof command['row'] !== 'string' ||
        rowBounds(command['row']) === null ||
        typeof command['hidden'] !== 'boolean'
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet row visibility is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setRowHeight') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'row', 'height'].includes(key)) ||
        boundedInteger(command['row'], 1, 1_048_576) === null ||
        typeof command['height'] !== 'number' ||
        !Number.isFinite(command['height']) ||
        command['height'] < 0 ||
        command['height'] > 409
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet row height is invalid.');
      return command as CellEdit;
    }
    if (typeof command['cell'] !== 'string' || !cellPosition(command['cell']))
      throw new OfficeError('operationInvalid', 'Spreadsheet cell target is invalid.');
    if (command['type'] === 'setTableCell') {
      if (
        Object.keys(command).some(
          (key) => !['type', 'sheetId', 'cell', 'value', 'number'].includes(key)
        ) ||
        (typeof command['value'] === 'string') === (typeof command['number'] === 'number') ||
        (typeof command['value'] === 'string' &&
          ([...command['value']].length > 32_767 || !validCellText(command['value']))) ||
        (typeof command['number'] === 'number' && !Number.isFinite(command['number']))
      )
        throw new OfficeError(
          'operationInvalid',
          'Spreadsheet setTableCell requires exactly one cell value (text value or numeric number), with type, sheetId and cell only. Example: {type:"setTableCell",sheetId:"s1",cell:"B2",number:120}; omit valueType.'
        );
    } else if (
      Object.keys(command).some((key) => !['type', 'sheetId', 'cell', 'formula'].includes(key)) ||
      typeof command['formula'] !== 'string' ||
      command['formula'].replace(/^=/, '').trim() === '' ||
      command['formula'].length > 8_192 ||
      !validCellText(command['formula'])
    )
      throw new OfficeError('operationInvalid', 'Spreadsheet formula is invalid.');
    return command as CellEdit;
  });
}

function validSheetName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim() !== '' &&
    [...value].length <= 31 &&
    validCellText(value) &&
    ![...value].some((symbol) => ['[', ']', ':', '*', '?', '/', '\\'].includes(symbol)) &&
    !value.startsWith("'") &&
    !value.endsWith("'")
  );
}

function validTableName(value: string): boolean {
  return (
    value.length > 0 &&
    [...value].length <= 32 &&
    validCellText(value) &&
    !/^[0-9]/.test(value) &&
    !value.includes(' ') &&
    !['R', 'C'].includes(value) &&
    cellPosition(value) === null &&
    ![...value].some((symbol) => ['[', ']', ':', '*', '?', '/', '\\', '"', "'"].includes(symbol))
  );
}

function validCellText(value: string): boolean {
  return [...value].every((symbol) => {
    const code = symbol.codePointAt(0)!;
    return (
      (code >= 32 || code === 9 || code === 10 || code === 13) &&
      !(code >= 0xd800 && code <= 0xdfff) &&
      code !== 0xfffe &&
      code !== 0xffff
    );
  });
}

function child(parent: XmlElement, local: string): XmlElement | undefined {
  return directChildren(parent, SHEET, local)[0];
}

function text(element: XmlElement): string {
  let result = '';
  for (const node of element.children) {
    if (node.kind === 'text') result += node.text;
    else if (node.kind === 'element') result += text(node);
  }
  return result;
}

function cellPosition(value: string): { row: number; column: number } | null {
  const match = /^([A-Za-z]{1,3})([1-9][0-9]{0,6})$/.exec(value);
  if (!match) return null;
  let column = 0;
  for (const letter of match[1]!.toUpperCase()) column = column * 26 + letter.charCodeAt(0) - 64;
  const row = Number(match[2]);
  return column <= 16_384 && row <= 1_048_576 ? { row, column } : null;
}

function columnPosition(value: string): number | null {
  if (!/^[A-Za-z]{1,3}$/.test(value)) return null;
  let column = 0;
  for (const letter of value.toUpperCase()) column = column * 26 + letter.charCodeAt(0) - 64;
  return column <= 16_384 ? column : null;
}

/** Column or contiguous `A:C` range; single letters stay 1:1 for row-heights and widths. */
function columnBounds(value: string): { left: number; right: number } | null {
  const parts = value.split(':');
  if (parts.length > 2) return null;
  const left = columnPosition(parts[0] ?? '');
  const right = columnPosition(parts[1] ?? parts[0] ?? '');
  if (left === null || right === null || right < left) return null;
  return { left, right };
}

/** `3` or `3:7`, the same address shape setColumnHidden uses for columns. */
function rowBounds(value: string): { top: number; bottom: number } | null {
  const parts = value.split(':');
  if (parts.length > 2) return null;
  const parse = (text: string | undefined) => {
    if (text === undefined || !/^[1-9]\d{0,6}$/.test(text)) return null;
    return boundedInteger(Number(text), 1, 1_048_576);
  };
  const top = parse(parts[0]);
  const bottom = parse(parts[1] ?? parts[0]);
  if (top === null || bottom === null || bottom < top) return null;
  return { top, bottom };
}

interface RangeBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function rangeBounds(value: string): RangeBounds | null {
  const parts = value.split(':');
  if (parts.length > 2) return null;
  const first = cellPosition(parts[0] ?? '');
  const last = cellPosition(parts[1] ?? parts[0] ?? '');
  if (!first || !last || last.row < first.row || last.column < first.column) return null;
  return { left: first.column, top: first.row, right: last.column, bottom: last.row };
}

function cellName(row: number, column: number): string {
  let value = column;
  let name = '';
  while (value > 0) {
    value -= 1;
    name = String.fromCharCode(65 + (value % 26)) + name;
    value = Math.floor(value / 26);
  }
  return `${name}${row}`;
}

function boundedInteger(value: unknown, min: number, max: number): number | null {
  return Number.isInteger(value) && (value as number) >= min && (value as number) <= max
    ? (value as number)
    : null;
}

function parseTarget(raw: unknown): XlsxInspectTarget | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw))
    throw new OfficeError('operationInvalid', 'Spreadsheet target must be an object.');
  const target = raw as Record<string, unknown>;
  if (
    Object.keys(target).some(
      (key) =>
        !['sheetId', 'cell', 'rowStart', 'columnStart', 'rowCount', 'columnCount'].includes(key)
    ) ||
    typeof target['sheetId'] !== 'string' ||
    !/^s[1-9][0-9]*$/.test(target['sheetId']) ||
    (target['cell'] !== undefined &&
      (typeof target['cell'] !== 'string' || !cellPosition(target['cell'])))
  )
    throw new OfficeError('operationInvalid', 'Spreadsheet target is invalid.');
  for (const [key, max] of [
    ['rowStart', 1_048_576],
    ['columnStart', 16_384],
    ['rowCount', 1_048_576],
    ['columnCount', 16_384]
  ] as const) {
    if (target[key] !== undefined && boundedInteger(target[key], 1, max) === null)
      throw new OfficeError('operationInvalid', 'Spreadsheet window is invalid.');
  }
  if (
    target['cell'] !== undefined &&
    ['rowStart', 'columnStart', 'rowCount', 'columnCount'].some((key) => target[key] !== undefined)
  )
    throw new OfficeError('operationInvalid', 'Spreadsheet cell and window selectors conflict.');
  return target as unknown as XlsxInspectTarget;
}

function sheetVisibility(sheet: XmlElement): SheetVisibility {
  const state = attr(sheet, 'state') ?? 'visible';
  if (state === 'visible' || state === 'hidden' || state === 'veryHidden') return state;
  throw new OfficeError('operationUnsupported', 'Workbook sheet visibility is unsupported.');
}

function workbookSheets(archive: OoxmlPackage): SheetEntry[] {
  const workbook = parseXml(archive.part('xl/workbook.xml'));
  const relations = parseXml(archive.part('xl/_rels/workbook.xml.rels'));
  if (
    workbook.ns !== SHEET ||
    workbook.localName !== 'workbook' ||
    relations.ns !== PACKAGE_REL ||
    relations.localName !== 'Relationships'
  )
    throw new OfficeError('packageInvalid', 'Workbook package roots are invalid.');
  const rels = new Map<string, string>();
  for (const relationship of directChildren(relations, PACKAGE_REL, 'Relationship')) {
    const id = attr(relationship, 'Id');
    const type = attr(relationship, 'Type');
    const target = attr(relationship, 'Target');
    if (!type?.endsWith('/worksheet')) continue;
    if (!id || !target || attr(relationship, 'TargetMode') === 'External' || /[\\:?#]/.test(target))
      throw new OfficeError('packageInvalid', 'Worksheet relationship is invalid.');
    const part = target.startsWith('/')
      ? posix.normalize(target).slice(1)
      : posix.normalize(posix.join('xl', target));
    if (!part.startsWith('xl/worksheets/') || rels.has(id) || !archive.has(part))
      throw new OfficeError('packageInvalid', 'Worksheet relationship escapes its package.');
    rels.set(id, part);
  }
  const sheets = child(workbook, 'sheets');
  if (!sheets) throw new OfficeError('packageInvalid', 'Workbook has no sheets list.');
  const entries = directChildren(sheets, SHEET, 'sheet');
  if (entries.length < 1)
    throw new OfficeError('packageInvalid', 'Workbook must contain a worksheet.');
  const used = new Set<string>();
  return entries.map((sheet) => {
    const numeric = attr(sheet, 'sheetId');
    const name = attr(sheet, 'name');
    const relation = attr(sheet, 'id', REL);
    const part = relation ? rels.get(relation) : undefined;
    if (!numeric || !/^[1-9][0-9]*$/.test(numeric) || !name || !part || used.has(numeric))
      throw new OfficeError('unsupportedFeature', 'Workbook contains an unsupported worksheet.');
    used.add(numeric);
    return { id: `s${numeric}`, name, part, visibility: sheetVisibility(sheet) };
  });
}

function sharedStrings(archive: OoxmlPackage): string[] {
  if (!archive.has('xl/sharedStrings.xml')) return [];
  const root = parseXml(archive.part('xl/sharedStrings.xml'));
  if (root.ns !== SHEET || root.localName !== 'sst')
    throw new OfficeError('packageInvalid', 'Shared strings root is invalid.');
  const items = directChildren(root, SHEET, 'si');
  assertDocumentResources(items.length * 128, 'Excel 索引读取');
  return items.map((item) => {
    let value = '';
    walkElements(item, (element) => {
      if (element.ns === SHEET && element.localName === 't') value += text(element);
    });
    return value;
  });
}

function color(element: XmlElement | undefined): string | undefined {
  if (!element) return undefined;
  const rgb = attr(element, 'rgb');
  return rgb && /^[0-9a-fA-F]{8}$/.test(rgb) ? `#${rgb.slice(2).toUpperCase()}` : undefined;
}

function flag(element: XmlElement | undefined): boolean | undefined {
  return element ? !['0', 'false'].includes(attr(element, 'val') ?? '1') : undefined;
}

const NAMED_NUMBER_FORMATS: Record<number, string> = {
  1: '0',
  2: '0.00',
  3: '#,##0',
  4: '#,##0.00',
  9: '0%',
  10: '0.00%'
};

function cellStyleNote(
  xf: XmlElement,
  fills: XmlElement[],
  borders: XmlElement[],
  numberFormats: Map<number, string>
): string | undefined {
  const applied = (name: string) => {
    const value = attr(xf, name);
    return value === undefined || !['0', 'false'].includes(value);
  };
  const notes: string[] = [];
  if (applied('applyNumberFormat')) {
    const id = Number(attr(xf, 'numFmtId') ?? 0);
    const code = numberFormats.get(id) ?? NAMED_NUMBER_FORMATS[id];
    if (id !== 0 && code) notes.push(code);
  }
  if (applied('applyFill')) {
    const pattern = child(fills[Number(attr(xf, 'fillId') ?? 0)] ?? xf, 'patternFill');
    if (pattern && attr(pattern, 'patternType') === 'solid') notes.push('填充');
  }
  if (applied('applyBorder')) {
    const border = borders[Number(attr(xf, 'borderId') ?? 0)];
    const edges = border
      ? (['top', 'bottom', 'left', 'right'] as const).filter((edge) => {
          const side = child(border, edge);
          const style = side ? attr(side, 'style') : undefined;
          return style !== undefined && style !== 'none';
        })
      : [];
    if (edges.length === 1 && edges[0] === 'top') notes.push('上边线');
    else if (edges.length === 1 && edges[0] === 'bottom') notes.push('下边线');
    else if (edges.length > 0) notes.push('边框');
  }
  return notes.length > 0 ? notes.join(' ') : undefined;
}

function namedCellStyles(archive: OoxmlPackage): Array<{ name: string; note?: string }> {
  const part = xlsxStylePart(archive);
  if (!part) return [];
  const root = parseXml(archive.part(part));
  if (root.ns !== SHEET || root.localName !== 'styleSheet') return [];
  const catalog = child(root, 'cellStyles');
  if (!catalog) return [];
  const numberFormats = new Map<number, string>();
  const formatList = child(root, 'numFmts');
  for (const item of formatList ? directChildren(formatList, SHEET, 'numFmt') : []) {
    const id = Number(attr(item, 'numFmtId'));
    const code = attr(item, 'formatCode');
    if (Number.isInteger(id) && id >= 0 && code) numberFormats.set(id, code);
  }
  const fills = child(root, 'fills') ? directChildren(child(root, 'fills')!, SHEET, 'fill') : [];
  const borders = child(root, 'borders')
    ? directChildren(child(root, 'borders')!, SHEET, 'border')
    : [];
  const definitions = child(root, 'cellStyleXfs')
    ? directChildren(child(root, 'cellStyleXfs')!, SHEET, 'xf')
    : [];
  const styles: Array<{ name: string; note?: string }> = [];
  for (const item of directChildren(catalog, SHEET, 'cellStyle')) {
    if (styles.length >= 40) break;
    const name = attr(item, 'name');
    if (!name) continue;
    const xf = definitions[Number(attr(item, 'xfId') ?? 0)];
    const note = xf ? cellStyleNote(xf, fills, borders, numberFormats) : undefined;
    styles.push(note ? { name, note } : { name });
  }
  return styles;
}

function styleViews(archive: OoxmlPackage): Array<Record<string, unknown>> {
  const part = xlsxStylePart(archive);
  if (!part) return [{}];
  const root = parseXml(archive.part(part));
  if (root.ns !== SHEET || root.localName !== 'styleSheet')
    throw new OfficeError('packageInvalid', 'Workbook styles root is invalid.');
  const fonts = child(root, 'fonts') ? directChildren(child(root, 'fonts')!, SHEET, 'font') : [];
  const fills = child(root, 'fills') ? directChildren(child(root, 'fills')!, SHEET, 'fill') : [];
  const borders = child(root, 'borders')
    ? directChildren(child(root, 'borders')!, SHEET, 'border')
    : [];
  const numberFormats = new Map<number, string>();
  const formats = child(root, 'numFmts');
  for (const item of formats ? directChildren(formats, SHEET, 'numFmt') : []) {
    const id = Number(attr(item, 'numFmtId'));
    const code = attr(item, 'formatCode');
    if (Number.isInteger(id) && id >= 0 && code !== undefined) numberFormats.set(id, code);
  }
  const xfs = child(root, 'cellXfs');
  const items = xfs ? directChildren(xfs, SHEET, 'xf') : [];
  assertDocumentResources(items.length * 128, 'Excel 索引读取');
  if (items.length === 0) return [{}];
  const parentContainer = child(root, 'cellStyleXfs');
  const parents = parentContainer ? directChildren(parentContainer, SHEET, 'xf') : [];
  return items.map((xf) => {
    const parent = parents[Number(attr(xf, 'xfId') ?? 0)];
    const owner = (apply: string) =>
      parent && ['0', 'false'].includes(attr(xf, apply) ?? '') ? parent : xf;
    const componentId = (key: string, apply: string) =>
      Number(attr(owner(apply), key) ?? (parent ? attr(parent, key) : undefined) ?? 0);
    const view: Record<string, unknown> = {};
    const font = fonts[componentId('fontId', 'applyFont')];
    if (font) {
      for (const [field, local] of [
        ['bold', 'b'],
        ['italic', 'i'],
        ['underline', 'u'],
        ['strike', 'strike']
      ] as const) {
        const value =
          local === 'u' && attr(child(font, local) ?? font, 'val') === 'none'
            ? false
            : flag(child(font, local));
        if (value !== undefined) view[field] = value;
      }
      const sizeElement = child(font, 'sz');
      const size = sizeElement ? Number(attr(sizeElement, 'val')) : NaN;
      if (Number.isFinite(size) && size > 0) view['fontSizePt'] = size;
      const name = child(font, 'name');
      if (name && attr(name, 'val')) view['fontName'] = attr(name, 'val');
      const textColor = color(child(font, 'color'));
      if (textColor) view['textColor'] = textColor;
    }
    const fill = fills[componentId('fillId', 'applyFill')];
    const pattern = fill ? child(fill, 'patternFill') : undefined;
    if (pattern && attr(pattern, 'patternType') === 'solid') {
      const fillColor = color(child(pattern, 'fgColor'));
      if (fillColor) view['fillColor'] = fillColor;
    }
    const alignment = child(owner('applyAlignment'), 'alignment');
    if (alignment) {
      const horizontal = attr(alignment, 'horizontal');
      const vertical = attr(alignment, 'vertical');
      if (horizontal) view['align'] = horizontal;
      if (vertical) view['vertical'] = vertical;
      const rotation = attr(alignment, 'textRotation');
      if (rotation !== undefined) {
        const value = Number(rotation);
        if (Number.isInteger(value) && ((value >= 0 && value <= 180) || value === 255))
          view['textRotation'] = value;
      }
      const wrap = attr(alignment, 'wrapText');
      if (wrap !== undefined) view['wrapText'] = !['0', 'false'].includes(wrap);
    }
    const border = borders[componentId('borderId', 'applyBorder')];
    if (
      border &&
      ['left', 'right', 'top', 'bottom'].some((edge) => {
        const side = child(border, edge);
        return side && attr(side, 'style') === 'thin';
      })
    )
      view['border'] = 'thin';
    const numberId = componentId('numFmtId', 'applyNumberFormat');
    if (numberFormats.has(numberId)) view['numberFormat'] = numberFormats.get(numberId);
    else view['numberFormatId'] = numberId;
    return view;
  });
}

function sheetData(archive: OoxmlPackage, entry: SheetEntry, strings: string[]): ParsedSheet {
  const root = parseXml(archive.part(entry.part));
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const data = child(root, 'sheetData');
  const cells: SheetCell[] = [];
  const columns = columnRanges(root).ranges;
  let rowCount = 0;
  let columnCount = 0;
  let expandedCells = 0;
  let formula = false;
  let sortConstraint = false;
  let implicitRow = 0;
  for (const row of data ? directChildren(data, SHEET, 'row') : []) {
    const rowNumber = attr(row, 'r') === undefined ? implicitRow + 1 : Number(attr(row, 'r'));
    if (!Number.isInteger(rowNumber) || rowNumber <= implicitRow || rowNumber > 1_048_576)
      throw new OfficeError('packageInvalid', 'Worksheet row index is invalid.');
    implicitRow = rowNumber;
    rowCount = Math.max(rowCount, rowNumber);
    let implicitColumn = 0;
    let rowColumns = 0;
    for (const cell of directChildren(row, SHEET, 'c')) {
      const reference = attr(cell, 'r');
      const position = reference
        ? cellPosition(reference)
        : { row: rowNumber, column: implicitColumn + 1 };
      if (!position || position.row !== rowNumber || position.column <= implicitColumn)
        throw new OfficeError('packageInvalid', 'Worksheet cell reference is invalid.');
      implicitColumn = position.column;
      rowColumns = Math.max(rowColumns, position.column);
      columnCount = Math.max(columnCount, position.column);
      const valueNode = child(cell, 'v');
      const formulaNode = child(cell, 'f');
      const type = attr(cell, 't') ?? 'n';
      const rawValue = valueNode ? text(valueNode) : '';
      let value = rawValue;
      if (type === 's') {
        const index = Number(rawValue);
        if (!Number.isInteger(index) || index < 0 || index >= strings.length)
          throw new OfficeError('packageInvalid', 'Shared string index is invalid.');
        value = strings[index]!;
      } else if (type === 'inlineStr') {
        value = '';
        const inline = child(cell, 'is');
        if (inline)
          walkElements(inline, (element) => {
            if (element.ns === SHEET && element.localName === 't') value += text(element);
          });
      } else if (type === 'b')
        value = rawValue === '1' ? 'TRUE' : rawValue === '0' ? 'FALSE' : rawValue;
      else if (!['n', 'str', 'e', 'd'].includes(type))
        throw new OfficeError('unsupportedFeature', 'Worksheet uses an unsupported cell type.');
      const rowStyle = !['0', 'false'].includes(attr(row, 'customFormat') ?? '1')
        ? attr(row, 's')
        : undefined;
      const column = columns.find(
        (item) => position.column >= item.min && position.column <= item.max
      );
      const style = Number(
        attr(cell, 's') ?? rowStyle ?? (column ? attr(column.element, 'style') : undefined) ?? 0
      );
      if (!Number.isInteger(style) || style < 0)
        throw new OfficeError('packageInvalid', 'Worksheet cell style index is invalid.');
      const formulaText = formulaNode ? text(formulaNode).replace(/^=/, '') : '';
      if (formulaNode) formula = true;
      if (value === '' && formulaText === '' && style === 0) continue;
      cells.push({
        cell: cellName(rowNumber, position.column),
        row: rowNumber,
        column: position.column,
        value,
        rawValue,
        formula: formulaText,
        type,
        style
      });
    }
    expandedCells += rowColumns;
  }
  walkElements(root, (element) => {
    if (element.ns !== SHEET) return;
    if (
      ['hyperlink', 'conditionalFormatting', 'dataValidation', 'drawing'].includes(
        element.localName
      )
    )
      sortConstraint = true;
  });
  const mergedCells = child(root, 'mergeCells')
    ? directChildren(child(root, 'mergeCells')!, SHEET, 'mergeCell').map(
        (element) => attr(element, 'ref') ?? ''
      )
    : [];
  const autoFilterRef = child(root, 'autoFilter');
  const autoFilter = autoFilterRef ? attr(autoFilterRef, 'ref') : undefined;
  const sheetPr = child(root, 'sheetPr');
  const tabColorNode = sheetPr ? child(sheetPr, 'tabColor') : undefined;
  const tabRgb = tabColorNode ? attr(tabColorNode, 'rgb') : undefined;
  const tabColor =
    tabRgb && /^(?:[0-9a-fA-F]{2})?([0-9a-fA-F]{6})$/.test(tabRgb)
      ? `#${tabRgb.slice(-6).toUpperCase()}`
      : undefined;
  // A tab can also be colored through theme or indexed colors, which carry no
  // rgb value. Report that the tab is colored so the UI can still clear it.
  const tabColored = tabColorNode !== undefined;
  const view = child(root, 'sheetViews')?.children.find(
    (item): item is XmlElement =>
      item.kind === 'element' && item.ns === SHEET && item.localName === 'sheetView'
  );
  const pane = view ? child(view, 'pane') : undefined;
  const frozen = pane && attr(pane, 'state') === 'frozen';
  return {
    cells,
    rowCount,
    columnCount,
    expandedCells,
    protected: child(root, 'sheetProtection') !== undefined,
    formula,
    sortConstraint,
    mergedCells,
    frozenRows: frozen ? Number(attr(pane!, 'ySplit') ?? 0) : 0,
    frozenColumns: frozen ? Number(attr(pane!, 'xSplit') ?? 0) : 0,
    ...(autoFilter ? { autoFilter } : {}),
    ...(tabColor ? { tabColor } : {}),
    ...(tabColored ? { tabColored } : {})
  };
}

function calculatedSheetValues(sheet: ParsedSheet, visibleCells: SheetCell[]) {
  return calculateSheetCells(
    sheet.cells,
    visibleCells.filter((cell) => cell.formula).map((cell) => cell.cell)
  );
}

function cachedDisagrees(
  cell: SheetCell,
  fresh: { rawValue: string; type: string } | undefined
): boolean {
  if (!cell.formula || !fresh || cell.rawValue === '') return false;
  if (fresh.type === 'n' && cell.type === 'n') {
    const cached = Number(cell.rawValue);
    const next = Number(fresh.rawValue);
    if (!Number.isFinite(cached) || !Number.isFinite(next)) return false;
    return Math.abs(cached - next) > 1e-6;
  }
  return cell.rawValue !== fresh.rawValue;
}

// The default view reads one height per row and one width per column, so its
// size follows the used sheet. These bounds keep one stray cell from expanding it.
const DEFAULT_WINDOW_ROWS = 5_000;
const DEFAULT_WINDOW_COLUMNS = 100;

function windowFor(target: XlsxInspectTarget | null): {
  rowStart: number;
  columnStart: number;
  rowCount: number;
  columnCount: number;
} {
  const cell = target?.cell ? cellPosition(target.cell) : null;
  const rowStart = cell?.row ?? target?.rowStart ?? 1;
  const columnStart = cell?.column ?? target?.columnStart ?? 1;
  return {
    rowStart,
    columnStart,
    rowCount: Math.min(cell ? 1 : (target?.rowCount ?? WINDOW_ROWS), 1_048_577 - rowStart),
    columnCount: Math.min(cell ? 1 : (target?.columnCount ?? WINDOW_COLUMNS), 16_385 - columnStart)
  };
}

function expansionSafe(sheet: ParsedSheet, window: ReturnType<typeof windowFor>): boolean {
  // Sparse coordinates do not allocate preceding rows/columns. Only actual
  // cells plus the requested dense operation contribute to the memory estimate.
  return (sheet.cells.length + window.rowCount * window.columnCount) * 128 <= documentByteBudget();
}

function definedNameViews(archive: OoxmlPackage): { name: string; refersTo: string }[] {
  const names = child(parseXml(archive.part('xl/workbook.xml')), 'definedNames');
  if (!names) return [];
  return directChildren(names, SHEET, 'definedName')
    .map((element) => ({
      name: attr(element, 'name') ?? '',
      refersTo: text(element).trim().slice(0, 200)
    }))
    .filter((item) => item.name !== '' && item.name !== '_xlnm._FilterDatabase')
    .slice(0, 40);
}

function workbookSafety(archive: OoxmlPackage): {
  protected: boolean;
  namedReferences: boolean;
  packageConstraint: boolean;
  commentConstraint: boolean;
} {
  const root = parseXml(archive.part('xl/workbook.xml'));
  const names = child(root, 'definedNames');
  const namedReferences = Boolean(
    names &&
    directChildren(names, SHEET, 'definedName').some(
      (element) => attr(element, 'name') !== '_xlnm._FilterDatabase'
    )
  );
  const parts = archive.names();
  const protection = child(root, 'workbookProtection');
  // Some Office writers emit an empty protection element even for an
  // unprotected workbook. Only explicit locks (or unknown protection metadata)
  // constrain editing; keep the original element untouched in the package.
  const protectedWorkbook = Boolean(
    protection?.attrs.some((attribute) => {
      if (attribute.ns === 'http://www.w3.org/2000/xmlns/') return false;
      return !(
        ['lockStructure', 'lockWindows', 'lockRevision'].includes(attribute.localName) &&
        ['0', 'false', 'off'].includes(attribute.value)
      );
    })
  );
  return {
    protected: protectedWorkbook,
    namedReferences,
    packageConstraint: parts.some((name) =>
      ['xl/charts/', 'xl/pivot', 'xl/tables/', 'xl/externalLinks/'].some((prefix) =>
        name.startsWith(prefix)
      )
    ),
    commentConstraint: parts.some((name) =>
      ['xl/comments', 'xl/threadedComments'].some((prefix) => name.startsWith(prefix))
    )
  };
}

function xmlAttribute(value: string): string {
  return escapeXmlText(value).replaceAll('"', '&quot;');
}

function openMarkup(element: XmlElement, changes: Record<string, string>): string {
  const attributes = new Map(element.attrs.map((item) => [item.rawName, item.value]));
  for (const [name, value] of Object.entries(changes)) attributes.set(name, value);
  const rendered = [...attributes]
    .map(([name, value]) => ` ${name}="${xmlAttribute(value)}"`)
    .join('');
  return `<${element.rawName}${rendered}${element.end === element.openEnd ? '/>' : '>'}`;
}

function columnMarkup(element: XmlElement, changes: Record<string, string>): string {
  const open = openMarkup(element, changes);
  return open.endsWith('/>') ? open : `${open.slice(0, -1)}/>`;
}

interface ColumnRange {
  min: number;
  max: number;
  element: XmlElement;
}

function columnRanges(root: XmlElement): { container?: XmlElement; ranges: ColumnRange[] } {
  const containers = directChildren(root, SHEET, 'cols');
  if (containers.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple column groups.');
  const container = containers[0];
  if (!container) return { ranges: [] };
  const ranges: ColumnRange[] = [];
  let previous = 0;
  for (const node of container.children) {
    if (node.kind !== 'element') {
      if (node.kind === 'text' && node.text.trim() === '') continue;
      throw new OfficeError('operationUnsupported', 'Column group has unsupported content.');
    }
    if (node.ns !== SHEET || node.localName !== 'col' || node.children.length > 0)
      throw new OfficeError('operationUnsupported', 'Column group has unsupported content.');
    const min = Number(attr(node, 'min'));
    const max = Number(attr(node, 'max'));
    if (
      !Number.isInteger(min) ||
      !Number.isInteger(max) ||
      min <= previous ||
      max < min ||
      max > 16_384
    )
      throw new OfficeError('packageInvalid', 'Worksheet column range is invalid.');
    ranges.push({ min, max, element: node });
    previous = max;
  }
  return { container, ranges };
}

function dimensionView(
  source: Uint8Array,
  window: ReturnType<typeof windowFor>
): {
  columnWidths: Record<string, number>;
  rowHeights: Record<number, number>;
  defaultRowHeight: number;
  hiddenColumns?: string[];
  hiddenRows?: number[];
} {
  const root = parseXml(source);
  const defaults = child(root, 'sheetFormatPr');
  const defaultColumn = Number(attr(defaults ?? root, 'defaultColWidth') ?? 8.43);
  const defaultRow = Number(attr(defaults ?? root, 'defaultRowHeight') ?? 15);
  if (!Number.isFinite(defaultColumn) || !Number.isFinite(defaultRow))
    throw new OfficeError('packageInvalid', 'Worksheet default dimensions are invalid.');
  const columns = columnRanges(root).ranges;
  const columnWidths: Record<string, number> = {};
  const rowHeights: Record<number, number> = {};
  const hiddenColumns: string[] = [];
  const hiddenRows: number[] = [];
  for (
    let column = window.columnStart;
    column < window.columnStart + window.columnCount;
    column += 1
  ) {
    const setting = columns.find((range) => column >= range.min && column <= range.max);
    const width = setting ? Number(attr(setting.element, 'width') ?? defaultColumn) : defaultColumn;
    if (!Number.isFinite(width) || width < 0 || width > 255)
      throw new OfficeError('packageInvalid', 'Worksheet column width is invalid.');
    const key = cellName(1, column).replace(/[0-9]+$/, '');
    columnWidths[key] = width;
    if (setting && ['1', 'true'].includes(attr(setting.element, 'hidden') ?? ''))
      hiddenColumns.push(key);
  }
  const data = child(root, 'sheetData');
  const heights = new Map<number, number>();
  let implicit = 0;
  for (const row of data ? directChildren(data, SHEET, 'row') : []) {
    const number = attr(row, 'r') === undefined ? implicit + 1 : Number(attr(row, 'r'));
    if (!Number.isInteger(number) || number <= implicit || number > 1_048_576)
      throw new OfficeError('packageInvalid', 'Worksheet row index is invalid.');
    implicit = number;
    if (number < window.rowStart || number >= window.rowStart + window.rowCount) continue;
    const height = Number(attr(row, 'ht') ?? defaultRow);
    if (!Number.isFinite(height) || height < 0 || height > 409)
      throw new OfficeError('packageInvalid', 'Worksheet row height is invalid.');
    heights.set(number, height);
    if (['1', 'true'].includes(attr(row, 'hidden') ?? '')) hiddenRows.push(number);
  }
  for (let row = window.rowStart; row < window.rowStart + window.rowCount; row += 1)
    rowHeights[row] = heights.get(row) ?? defaultRow;
  return {
    columnWidths,
    rowHeights,
    defaultRowHeight: defaultRow,
    ...(hiddenColumns.length ? { hiddenColumns } : {}),
    ...(hiddenRows.length ? { hiddenRows } : {})
  };
}

function patchColumnWidth(
  source: Uint8Array,
  columns: { left: number; right: number },
  width: number
): Uint8Array {
  let patched = source;
  for (let column = columns.left; column <= columns.right; column += 1)
    patched = patchSingleColumnWidth(patched, column, width);
  return patched;
}

function patchSingleColumnWidth(source: Uint8Array, column: number, width: number): Uint8Array {
  const root = parseXml(source);
  const data = child(root, 'sheetData');
  if (!data) throw new OfficeError('operationUnsupported', 'Worksheet has no editable sheet data.');
  const { container, ranges } = columnRanges(root);
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  const target = ranges.find((range) => column >= range.min && column <= range.max);
  if (target) {
    const before =
      target.min < column
        ? columnMarkup(target.element, { min: String(target.min), max: String(column - 1) })
        : '';
    const selected = columnMarkup(target.element, {
      min: String(column),
      max: String(column),
      width: String(width),
      customWidth: '1'
    });
    const after =
      target.max > column
        ? columnMarkup(target.element, { min: String(column + 1), max: String(target.max) })
        : '';
    return applyBytePatches(source, [
      {
        start: target.element.start,
        end: target.element.end,
        bytes: encode(before + selected + after)
      }
    ]);
  }
  const name = container?.prefix
    ? `${container.prefix}:col`
    : root.prefix
      ? `${root.prefix}:col`
      : 'col';
  const markup = `<${name} min="${column}" max="${column}" width="${width}" customWidth="1"/>`;
  if (!container) {
    const group = root.prefix ? `${root.prefix}:cols` : 'cols';
    return applyBytePatches(source, [
      { start: data.start, end: data.start, bytes: encode(`<${group}>${markup}</${group}>`) }
    ]);
  }
  if (container.end === container.openEnd) {
    return applyBytePatches(source, [
      {
        start: container.start,
        end: container.end,
        bytes: encode(`${openMarkup(container, {}).slice(0, -2)}>${markup}</${container.rawName}>`)
      }
    ]);
  }
  const next = ranges.find((range) => range.min > column);
  const offset = next?.element.start ?? container.closeStart;
  return applyBytePatches(source, [{ start: offset, end: offset, bytes: encode(markup) }]);
}

function patchColumnHidden(
  source: Uint8Array,
  columns: { left: number; right: number },
  hidden: boolean
): Uint8Array {
  const root = parseXml(source);
  const data = child(root, 'sheetData');
  if (!data) throw new OfficeError('operationUnsupported', 'Worksheet has no editable sheet data.');
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  const { container, ranges } = columnRanges(root);
  const name = container?.prefix
    ? `${container.prefix}:col`
    : root.prefix
      ? `${root.prefix}:col`
      : 'col';
  const hiddenCol = (min: number, max: number): string =>
    `<${name} min="${min}" max="${max}" hidden="${hidden ? '1' : '0'}"/>`;
  if (!container) {
    const group = root.prefix ? `${root.prefix}:cols` : 'cols';
    return applyBytePatches(source, [
      {
        start: data.start,
        end: data.start,
        bytes: encode(`<${group}>${hiddenCol(columns.left, columns.right)}</${group}>`)
      }
    ]);
  }
  let markup = '';
  let column = columns.left;
  for (const range of ranges) {
    if (range.max < columns.left) {
      markup += columnMarkup(range.element, {});
      continue;
    }
    // Emit missing default columns before the next explicit column range.
    if (column <= columns.right && range.min > column) {
      const end = Math.min(columns.right, range.min - 1);
      markup += hiddenCol(column, end);
      column = end + 1;
    }
    if (range.min > columns.right) {
      markup += columnMarkup(range.element, {});
      continue;
    }
    const before = Math.max(range.min, columns.left);
    const after = Math.min(range.max, columns.right);
    if (before > range.min)
      markup += columnMarkup(range.element, { min: String(range.min), max: String(before - 1) });
    markup += columnMarkup(range.element, {
      min: String(before),
      max: String(after),
      hidden: hidden ? '1' : '0'
    });
    if (after < range.max)
      markup += columnMarkup(range.element, { min: String(after + 1), max: String(range.max) });
    column = after + 1;
  }
  if (column <= columns.right) markup += hiddenCol(column, columns.right);
  if (container.end === container.openEnd)
    return applyBytePatches(source, [
      {
        start: container.start,
        end: container.end,
        bytes: encode(`${openMarkup(container, {}).slice(0, -2)}>${markup}</${container.rawName}>`)
      }
    ]);
  return applyBytePatches(source, [
    {
      start: container.children[0]?.start ?? container.closeStart,
      end: container.closeStart,
      bytes: encode(markup)
    }
  ]);
}

function patchRowHeight(source: Uint8Array, rowNumber: number, height: number): Uint8Array {
  const root = parseXml(source);
  const data = child(root, 'sheetData');
  if (!data) throw new OfficeError('operationUnsupported', 'Worksheet has no editable sheet data.');
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  let previous = 0;
  let selected: XmlElement | undefined;
  let next: XmlElement | undefined;
  for (const row of directChildren(data, SHEET, 'row')) {
    const number = attr(row, 'r') === undefined ? previous + 1 : Number(attr(row, 'r'));
    if (!Number.isInteger(number) || number <= previous || number > 1_048_576)
      throw new OfficeError('packageInvalid', 'Worksheet row index is invalid.');
    previous = number;
    if (number === rowNumber) selected = row;
    if (number > rowNumber && !next) next = row;
  }
  if (selected)
    return applyBytePatches(source, [
      {
        start: selected.start,
        end: selected.openEnd,
        bytes: encode(openMarkup(selected, { ht: String(height), customHeight: '1' }))
      }
    ]);
  const name = data.prefix ? `${data.prefix}:row` : 'row';
  const markup = `<${name} r="${rowNumber}" ht="${height}" customHeight="1"/>`;
  if (data.end === data.openEnd)
    return applyBytePatches(source, [
      {
        start: data.start,
        end: data.end,
        bytes: encode(`${openMarkup(data, {}).slice(0, -2)}>${markup}</${data.rawName}>`)
      }
    ]);
  const offset = next?.start ?? data.closeStart;
  return applyBytePatches(source, [{ start: offset, end: offset, bytes: encode(markup) }]);
}

/**
 * Hide or show a run of rows. An existing row keeps every other attribute, so a
 * custom height or style stays; a row that has no element yet is created right
 * before the next one, which is where OOXML expects a missing row.
 */
function patchRowHidden(
  source: Uint8Array,
  rows: { top: number; bottom: number },
  hidden: boolean
): Uint8Array {
  const root = parseXml(source);
  const data = child(root, 'sheetData');
  if (!data) throw new OfficeError('operationUnsupported', 'Worksheet has no editable sheet data.');
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  const name = data.prefix ? `${data.prefix}:row` : 'row';
  const existing = new Map<number, XmlElement>();
  let previous = 0;
  for (const row of directChildren(data, SHEET, 'row')) {
    const number = attr(row, 'r') === undefined ? previous + 1 : Number(attr(row, 'r'));
    if (!Number.isInteger(number) || number <= previous || number > 1_048_576)
      throw new OfficeError('packageInvalid', 'Worksheet row index is invalid.');
    previous = number;
    existing.set(number, row);
  }
  // Patch every row that already exists; they may carry heights and styles.
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  for (let number = rows.top; number <= rows.bottom; number += 1) {
    const row = existing.get(number);
    if (!row) continue;
    patches.push({
      start: row.start,
      end: row.openEnd,
      bytes: encode(openMarkup(row, { r: String(number), hidden: hidden ? '1' : '0' }))
    });
  }
  // Rows with no element have nothing to inherit, so only hidden ones need one.
  const missing: number[] = [];
  if (hidden)
    for (let number = rows.top; number <= rows.bottom; number += 1)
      if (!existing.has(number)) missing.push(number);
  // A self-closing <sheetData/> has no interior offset: open it around the new rows.
  if (missing.length > 0 && data.end === data.openEnd)
    return applyBytePatches(source, [
      {
        start: data.start,
        end: data.end,
        bytes: encode(
          `${openMarkup(data, {}).slice(0, -2)}>${missing.map((number) => `<${name} r="${number}" hidden="1"/>`).join('')}</${data.rawName}>`
        )
      }
    ]);
  for (const number of missing) {
    const next = [...existing.keys()].filter((value) => value > number).sort((a, b) => a - b)[0];
    const offset = next === undefined ? data.closeStart : existing.get(next)!.start;
    patches.push({
      start: offset,
      end: offset,
      bytes: encode(`<${name} r="${number}" hidden="1"/>`)
    });
  }
  return applyBytePatches(source, patches);
}

const WORKSHEET_CHILD_ORDER = [
  'sheetPr',
  'dimension',
  'sheetViews',
  'sheetFormatPr',
  'cols',
  'sheetData',
  'sheetCalcPr',
  'sheetProtection',
  'protectedRanges',
  'scenarios',
  'autoFilter',
  'sortState',
  'dataConsolidate',
  'customSheetViews',
  'mergeCells',
  'phoneticPr',
  'conditionalFormatting',
  'dataValidations',
  'hyperlinks',
  'printOptions',
  'pageMargins',
  'pageSetup',
  'headerFooter',
  'rowBreaks',
  'colBreaks',
  'customProperties',
  'cellWatches',
  'ignoredErrors',
  'smartTags',
  'drawing',
  'legacyDrawing',
  'legacyDrawingHF',
  'picture',
  'oleObjects',
  'controls',
  'webPublishItems',
  'tableParts',
  'extLst'
];

/** Set or clear `<sheetPr><tabColor rgb="FFRRGGBB"/></sheetPr>` on a sheet.
 * Excel reads the tab color from there, not from the workbook sheet list. */
function patchSheetTabColor(source: Uint8Array, color: string | undefined): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const props = directChildren(root, SHEET, 'sheetPr');
  if (props.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple sheet properties.');
  const existing = props[0];
  const tabColors = existing ? directChildren(existing, SHEET, 'tabColor') : [];
  if (tabColors.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple tab colors.');
  const tabColor = tabColors[0];
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  if (color === undefined) {
    if (!tabColor) return source;
    return applyBytePatches(source, [
      { start: tabColor.start, end: tabColor.end, bytes: new Uint8Array() }
    ]);
  }
  const rgb = `FF${color.slice(1).toUpperCase()}`;
  const markup = childMarkup(existing?.prefix ?? root.prefix, 'tabColor', { rgb });
  if (tabColor)
    return applyBytePatches(source, [
      { start: tabColor.start, end: tabColor.end, bytes: encode(markup) }
    ]);
  if (existing) {
    // tabColor is the first child of sheetPr in the OOXML sequence.
    if (existing.end === existing.openEnd)
      return applyBytePatches(source, [
        {
          start: existing.start,
          end: existing.end,
          bytes: encode(`${openMarkup(existing, {}).slice(0, -2)}>${markup}</${existing.rawName}>`)
        }
      ]);
    return applyBytePatches(source, [
      { start: existing.openEnd, end: existing.openEnd, bytes: encode(markup) }
    ]);
  }
  const name = root.prefix ? `${root.prefix}:sheetPr` : 'sheetPr';
  return insertWorksheetChild(source, root, 'sheetPr', `<${name}>${markup}</${name}>`);
}

function insertWorksheetChild(
  source: Uint8Array,
  root: XmlElement,
  local: string,
  markup: string
): Uint8Array {
  const position = WORKSHEET_CHILD_ORDER.indexOf(local);
  if (position < 0 || root.end === root.openEnd)
    throw new OfficeError('operationUnsupported', 'Worksheet structure cannot be safely extended.');
  let offset = root.closeStart;
  for (const node of root.children) {
    if (node.kind !== 'element') continue;
    const index = node.ns === SHEET ? WORKSHEET_CHILD_ORDER.indexOf(node.localName) : -1;
    if (index < 0)
      throw new OfficeError('operationUnsupported', 'Worksheet has an unknown direct extension.');
    if (index > position) {
      offset = node.start;
      break;
    }
  }
  return applyBytePatches(source, [
    { start: offset, end: offset, bytes: new TextEncoder().encode(markup) }
  ]);
}

function childMarkup(prefix: string, local: string, attributes: Record<string, string>): string {
  const name = prefix ? `${prefix}:${local}` : local;
  const attrs = Object.entries(attributes)
    .map(([key, value]) => ` ${key}="${xmlAttribute(value)}"`)
    .join('');
  return `<${name}${attrs}/>`;
}

/** The ranges of every table part that belongs to one worksheet, discovered
 * through its relationships so another sheet's tables are never considered. */
function worksheetTableRanges(archive: OoxmlPackage, worksheetPart: string): string[] {
  const ownerDirectory = worksheetPart.slice(0, worksheetPart.lastIndexOf('/'));
  const relationPart = posix.join(ownerDirectory, '_rels', `${posix.basename(worksheetPart)}.rels`);
  if (!archive.has(relationPart)) return [];
  const root = parseXml(archive.part(relationPart));
  if (root.ns !== PACKAGE_REL || root.localName !== 'Relationships') return [];
  const ranges: string[] = [];
  for (const relationship of directChildren(root, PACKAGE_REL, 'Relationship')) {
    if (!attr(relationship, 'Type')?.endsWith('/table')) continue;
    if (attr(relationship, 'TargetMode') === 'External') continue;
    const target = attr(relationship, 'Target');
    if (!target) continue;
    const part = target.startsWith('/')
      ? posix.normalize(target).slice(1)
      : posix.normalize(posix.join(ownerDirectory, target));
    if (!archive.has(part)) continue;
    const table = parseXml(archive.part(part));
    if (table.ns !== SHEET || table.localName !== 'table') continue;
    const ref = attr(table, 'ref');
    if (ref) ranges.push(ref);
  }
  return ranges;
}

function patchMergeCells(
  source: Uint8Array,
  command: Extract<CellEdit, { type: 'mergeCells' | 'unmergeCells' }>,
  parsed: ParsedSheet,
  /** Ranges of the worksheet's tables: Excel forbids a merge inside a table. */
  tableRanges: readonly string[] = []
): Uint8Array {
  const bounds = rangeBounds(command.range)!;
  if (
    !expansionSafe(parsed, {
      rowStart: bounds.top,
      columnStart: bounds.left,
      rowCount: bounds.bottom - bounds.top + 1,
      columnCount: bounds.right - bounds.left + 1
    })
  )
    throw new OfficeError(
      'unsupportedFeature',
      'Excel 本次编辑范围的单元格处理开销超过当前可用内存；请缩小本次范围，原文件未修改。'
    );
  const root = parseXml(source);
  const containers = directChildren(root, SHEET, 'mergeCells');
  if (containers.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple merge groups.');
  const container = containers[0];
  const existing = container ? directChildren(container, SHEET, 'mergeCell') : [];
  if (
    container &&
    container.children.some((node) =>
      node.kind === 'element'
        ? node.ns !== SHEET || node.localName !== 'mergeCell'
        : node.kind !== 'text' || node.text.trim() !== ''
    )
  )
    throw new OfficeError('operationUnsupported', 'Merge group has unsupported content.');
  const entries = existing.map((merge) => {
    const current = attr(merge, 'ref');
    const other = current ? rangeBounds(current) : null;
    if (!other)
      throw new OfficeError(
        'operationUnsupported',
        '现有合并区域的地址无效或超出 XLSX 行列坐标范围，原文件未修改。'
      );
    if (merge.children.length > 0)
      throw new OfficeError('operationUnsupported', 'Merge entry has unsupported content.');
    return { merge, other };
  });
  const intersects = (other: { top: number; bottom: number; left: number; right: number }) =>
    bounds.left <= other.right &&
    bounds.right >= other.left &&
    bounds.top <= other.bottom &&
    bounds.bottom >= other.top;
  // A table owns its cells and cannot hold a merge; Excel rejects the edit.
  // Checked in both directions: `placeExcelTable` refuses a merge it would
  // cover, and this refuses a merge laid over an existing table.
  if (command.type === 'mergeCells') {
    for (const ref of tableRanges) {
      const table = rangeBounds(ref);
      if (table && intersects(table))
        throw new OfficeError(
          'operationInvalid',
          '所选区域与表格重叠，表格内不能合并单元格。请先移除表格或选择表格之外的区域。'
        );
    }
  }
  if (command.type === 'unmergeCells') {
    const exact = entries.find(
      ({ other }) =>
        intersects(other) &&
        bounds.left === other.left &&
        bounds.right === other.right &&
        bounds.top === other.top &&
        bounds.bottom === other.bottom
    );
    if (entries.some(({ other }) => intersects(other) && other !== exact?.other))
      throw new OfficeError('operationInvalid', 'Range overlaps an existing merged cell.');
    if (!exact || !container) return source;
    if (existing.length === 1)
      return applyBytePatches(source, [
        { start: container.start, end: container.end, bytes: new Uint8Array() }
      ]);
    return applyBytePatches(source, [
      {
        start: container.start,
        end: container.openEnd,
        bytes: new TextEncoder().encode(
          openMarkup(container, { count: String(existing.length - 1) })
        )
      },
      { start: exact.merge.start, end: exact.merge.end, bytes: new Uint8Array() }
    ]);
  }
  for (const cell of parsed.cells) {
    if (
      cell.row < bounds.top ||
      cell.row > bounds.bottom ||
      cell.column < bounds.left ||
      cell.column > bounds.right ||
      (cell.row === bounds.top && cell.column === bounds.left)
    )
      continue;
    if (cell.value !== '' || cell.formula !== '')
      throw new OfficeError(
        'operationInvalid',
        `无法合并 ${command.range}：单元格 ${cell.cell} 含有内容或公式。合并只保留左上角单元格的内容，请先移走或清空其他单元格的内容后重试。`
      );
  }
  const ref = `${cellName(bounds.top, bounds.left)}:${cellName(bounds.bottom, bounds.right)}`;
  const prefix = container?.prefix ?? root.prefix;
  const markup = childMarkup(prefix, 'mergeCell', { ref });
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  if (!container) {
    const group = prefix ? `${prefix}:mergeCells` : 'mergeCells';
    return insertWorksheetChild(
      source,
      root,
      'mergeCells',
      `<${group} count="1">${markup}</${group}>`
    );
  }
  // Excel absorbs the merged blocks a new range covers instead of rejecting the
  // edit: drop every intersecting entry and record the new range (#259).
  const absorbed = entries.filter(({ other }) => intersects(other));
  const remaining = existing.filter((merge) => !absorbed.some(({ merge: gone }) => gone === merge));
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = absorbed.map(
    ({ merge }) => ({ start: merge.start, end: merge.end, bytes: new Uint8Array() })
  );
  if (container.end === container.openEnd) {
    patches.push({
      start: container.start,
      end: container.end,
      bytes: encode(
        `${openMarkup(container, { count: '1' }).slice(0, -2)}>${markup}</${container.rawName}>`
      )
    });
  } else {
    patches.push({
      start: container.start,
      end: container.openEnd,
      bytes: encode(openMarkup(container, { count: String(remaining.length + 1) }))
    });
    patches.push({ start: container.closeStart, end: container.closeStart, bytes: encode(markup) });
  }
  return applyBytePatches(source, patches);
}

function patchFrozenPanes(
  source: Uint8Array,
  frozenRows: number,
  frozenColumns: number
): Uint8Array {
  const root = parseXml(source);
  const containers = directChildren(root, SHEET, 'sheetViews');
  if (containers.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple view groups.');
  const container = containers[0];
  const views = container ? directChildren(container, SHEET, 'sheetView') : [];
  if (
    views.length > 1 ||
    (container &&
      container.children.some((node) =>
        node.kind === 'element'
          ? node.ns !== SHEET || node.localName !== 'sheetView'
          : node.kind !== 'text' || node.text.trim() !== ''
      ))
  )
    throw new OfficeError('operationUnsupported', 'Worksheet has complex view structures.');
  const view = views[0];
  if (
    view &&
    view.children.some((node) =>
      node.kind === 'element'
        ? node.ns !== SHEET || !['pane', 'selection'].includes(node.localName)
        : node.kind !== 'text' || node.text.trim() !== ''
    )
  )
    throw new OfficeError('operationUnsupported', 'Worksheet view has unsupported content.');
  const panes = view ? directChildren(view, SHEET, 'pane') : [];
  const current = panes[0];
  if (!current && frozenRows === 0 && frozenColumns === 0) return source;
  if (
    panes.length === 1 &&
    current &&
    ['frozen', 'frozenSplit'].includes(attr(current, 'state') ?? '') &&
    frozenRows === Number(attr(current, 'ySplit') ?? 0) &&
    frozenColumns === Number(attr(current, 'xSplit') ?? 0)
  )
    return source;
  const prefix = view?.prefix ?? container?.prefix ?? root.prefix;
  let body: string;
  if (frozenRows + frozenColumns > 0) {
    const pane = frozenColumns === 0 ? 'bottomLeft' : frozenRows === 0 ? 'topRight' : 'bottomRight';
    const active = cellName(frozenRows + 1, frozenColumns + 1);
    body =
      childMarkup(prefix, 'pane', {
        ...(frozenColumns ? { xSplit: String(frozenColumns) } : {}),
        ...(frozenRows ? { ySplit: String(frozenRows) } : {}),
        topLeftCell: active,
        activePane: pane,
        state: 'frozen'
      }) + childMarkup(prefix, 'selection', { pane, activeCell: active, sqref: active });
  } else {
    body = childMarkup(prefix, 'selection', { activeCell: 'A1', sqref: 'A1' });
  }
  const name = prefix ? `${prefix}:sheetView` : 'sheetView';
  const markup = view
    ? `${openMarkup(view, {}).replace(/\/>$/, '>')}${body}</${view.rawName}>`
    : `<${name} workbookViewId="0">${body}</${name}>`;
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  if (view)
    return applyBytePatches(source, [{ start: view.start, end: view.end, bytes: encode(markup) }]);
  if (container && container.end === container.openEnd)
    return applyBytePatches(source, [
      {
        start: container.start,
        end: container.end,
        bytes: encode(`${openMarkup(container, {}).slice(0, -2)}>${markup}</${container.rawName}>`)
      }
    ]);
  if (container)
    return applyBytePatches(source, [
      { start: container.closeStart, end: container.closeStart, bytes: encode(markup) }
    ]);
  const group = prefix ? `${prefix}:sheetViews` : 'sheetViews';
  return insertWorksheetChild(source, root, 'sheetViews', `<${group}>${markup}</${group}>`);
}

function patchAutoFilter(source: Uint8Array, range: RangeBounds, enabled: boolean): Uint8Array {
  const root = parseXml(source);
  const filters = directChildren(root, SHEET, 'autoFilter');
  if (filters.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple auto filters.');
  const existing = filters[0];
  if (!enabled) {
    if (!existing) return source;
    return applyBytePatches(source, [
      { start: existing.start, end: existing.end, bytes: new Uint8Array() }
    ]);
  }
  const ref = `${cellName(range.top, range.left)}:${cellName(range.bottom, range.right)}`;
  if (existing && attr(existing, 'ref') === ref) return source;
  if (existing && existing.children.length > 0)
    throw new OfficeError(
      'operationUnsupported',
      'Existing filter criteria cannot be silently replaced.'
    );
  const markup = childMarkup(existing?.prefix ?? root.prefix, 'autoFilter', { ref });
  if (existing)
    return applyBytePatches(source, [
      { start: existing.start, end: existing.end, bytes: new TextEncoder().encode(markup) }
    ]);
  return insertWorksheetChild(source, root, 'autoFilter', markup);
}

const WORKBOOK_CHILD_ORDER = [
  'fileVersion',
  'fileSharing',
  'workbookPr',
  'workbookProtection',
  'bookViews',
  'sheets',
  'functionGroups',
  'externalReferences',
  'definedNames',
  'calcPr',
  'oleSize',
  'customWorkbookViews',
  'pivotCaches',
  'smartTagPr',
  'smartTagTypes',
  'webPublishing',
  'fileRecoveryPr',
  'webPublishObjects',
  'extLst'
];

function insertWorkbookChild(
  source: Uint8Array,
  root: XmlElement,
  local: string,
  markup: string
): Uint8Array {
  const position = WORKBOOK_CHILD_ORDER.indexOf(local);
  if (position < 0 || root.end === root.openEnd)
    throw new OfficeError('operationUnsupported', 'Workbook structure cannot be safely extended.');
  let offset = root.closeStart;
  for (const node of root.children) {
    if (node.kind !== 'element') continue;
    const index = node.ns === SHEET ? WORKBOOK_CHILD_ORDER.indexOf(node.localName) : -1;
    if (index < 0)
      throw new OfficeError('operationUnsupported', 'Workbook has an unknown direct extension.');
    if (index > position) {
      offset = node.start;
      break;
    }
  }
  return applyBytePatches(source, [
    { start: offset, end: offset, bytes: new TextEncoder().encode(markup) }
  ]);
}

function workbookStructureSafety(
  archive: OoxmlPackage,
  catalog: SheetEntry[]
): { protected: boolean; structureSafe: boolean } {
  const safety = workbookSafety(archive);
  const strings = sharedStrings(archive);
  const sheets = catalog.map((sheet) => sheetData(archive, sheet, strings));
  const protectedWorkbook = safety.protected || sheets.some((sheet) => sheet.protected);
  // Formulas, defined names and the calculation chain no longer block a
  // rename: renameSheet rewrites every sheet reference it finds, including
  // the ones inside charts, tables and pivot caches, and deleteSheet turns
  // single-sheet references into #REF! while 3D spans shrink toward the
  // surviving neighbour, the same way Excel does. Deleting or duplicating a
  // sheet still needs the chart/table/pivot objects' lifecycle, so
  // `structureSafe` only governs delete and duplicate.
  return {
    protected: protectedWorkbook,
    structureSafe: !protectedWorkbook && !safety.packageConstraint
  };
}

/** Excel forbids sheet names that read like cell addresses, so those are always
 * quoted in formulas; everything else may stay bare. */
function bareSheetReference(name: string): boolean {
  return (
    /^[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_.\u0080-\uFFFF]*$/.test(name) &&
    cellPosition(name) === null &&
    !/^R\d+C\d+$/i.test(name)
  );
}

/** Render `Data!`, or `'Q1 Data'!` when any part needs quoting. Sheet names
 * never contain `:`, so a two-part token list is a 3D reference. */
function renderSheetReference(names: readonly string[]): string {
  if (names.every((name) => bareSheetReference(name))) return `${names.join(':')}!`;
  return `'${names.map((name) => name.replaceAll("'", "''")).join(':')}'!`;
}

/** Decides the fate of one sheet-name token inside a reference. `null` drops
 * the whole reference to `#REF!`, a string replaces that end, `undefined`
 * keeps it. `reference` carries the full token list and the position inside
 * it (0 is the start of a 3D reference, 1 its end), so resolvers can shrink
 * a 3D range toward the surviving sheet instead of failing the whole span. */
type SheetReferenceResolver = (
  name: string,
  reference: { names: readonly string[]; index: number }
) => string | null | undefined;

/** Resolve every end of a sheet reference: `null` drops the whole reference to
 * `#REF!` (deleted sheet), a string renames that end, `undefined` keeps it. The
 * result is `undefined` when nothing changes. */
function replaceSheetReferenceTokens(
  names: readonly string[],
  resolve: SheetReferenceResolver
): string | undefined {
  let changed = false;
  const next: string[] = [];
  for (const [index, name] of names.entries()) {
    const replacement = resolve(name, { names, index });
    if (replacement === null) return '#REF!';
    if (replacement === undefined) next.push(name);
    else {
      next.push(replacement);
      changed = true;
    }
  }
  return changed ? renderSheetReference(next) : undefined;
}

const sameSheetName = (left: string, right: string): boolean =>
  left.toLocaleLowerCase('en-US') === right.toLocaleLowerCase('en-US');

/** Build the delete resolver for a sheet at `deletedIndex` of the workbook's
 * tab `order`. A one-sheet reference dies to `#REF!`. A 3D reference loses one
 * end and shrinks to the sheet that sat next to the deleted tab, the way Excel
 * behaves: deleting a middle sheet leaves the span alone, deleting an end
 * pulls that end inward, and a span whose every member is the deleted sheet
 * collapses to `#REF!` rather than escaping to an unrelated neighbour. */
function deletedSheetResolver(
  order: readonly string[],
  deletedIndex: number
): SheetReferenceResolver {
  const deleted = order[deletedIndex] ?? '';
  return (referenced, reference) => {
    if (!sameSheetName(referenced, deleted)) return undefined;
    if (
      reference.names.length < 2 ||
      reference.names.every((name) => sameSheetName(name, deleted))
    )
      return null;
    // The hit end shrinks toward the tab that neighboured the deleted sheet;
    // when the deleted sheet sits at the edge of the workbook, fall back to
    // the neighbour on the other side.
    const inward = reference.index === 0 ? deletedIndex + 1 : deletedIndex - 1;
    const outward = reference.index === 0 ? deletedIndex - 1 : deletedIndex + 1;
    return order[inward] ?? order[outward] ?? null;
  };
}

const SHEET_REFERENCE_TOKEN = /[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_.\u0080-\uFFFF]*/y;

/**
 * Rewrite sheet references inside formula text while skipping double-quoted
 * string literals. Handles bare `Data!A1`, quoted `'Q1 Data'!A1` and both 3D
 * spellings (`Data:Summary!A1`, `'Q1 Data:Summary'!A1`).
 *
 * Identifiers and quoted names are consumed whole even when they turn out not
 * to be sheet references. Rescanning from inside a token would offer every
 * suffix of a longer name to `resolve`, so renaming `Data` would corrupt an
 * unrelated `OtherData!A1` into `OtherReport!A1`. Excel reads names by longest
 * match, and so does this scanner.
 */
function rewriteFormulaSheetReferences(
  formula: string,
  resolve: SheetReferenceResolver
): string {
  let output = '';
  let index = 0;
  // Scan one bare or quoted sheet-name token; returns the offset behind it.
  const scanName = (from: number): number => {
    if (formula[from] === "'") {
      let end = from + 1;
      while (end < formula.length) {
        if (formula[end] === "'") {
          if (formula[end + 1] === "'") {
            end += 2;
            continue;
          }
          return end + 1;
        }
        end += 1;
      }
      return end;
    }
    if (/[A-Za-z_\u0080-\uFFFF]/.test(formula[from] ?? '')) {
      SHEET_REFERENCE_TOKEN.lastIndex = from;
      const token = SHEET_REFERENCE_TOKEN.exec(formula);
      if (token) return SHEET_REFERENCE_TOKEN.lastIndex;
    }
    return from;
  };
  while (index < formula.length) {
    const char = formula[index]!;
    if (char === '"') {
      // String literal: copy verbatim; a doubled quote is an escaped quote.
      output += char;
      index += 1;
      while (index < formula.length) {
        output += formula[index];
        if (formula[index] === '"') {
          if (formula[index + 1] === '"') {
            output += '"';
            index += 2;
            continue;
          }
          index += 1;
          break;
        }
        index += 1;
      }
      continue;
    }
    if (char === '[') {
      // `[n]` (a cached link index) or `[Book2.xlsx]` (a workbook name) at the
      // start of a reference is an external workbook prefix: the sheet name
      // behind it belongs to the linked workbook, so a same-named local sheet
      // must never rewrite or invalidate it. Consume the prefix plus its
      // (optionally quoted, optionally 3D) sheet reference verbatim. After a
      // name character the bracket opens a structured reference such as
      // `Table1[Column]` and is left to the normal copy path. Workbook names
      // cannot contain `[` or `]`, so the bracket itself ends the name.
      const bracket = /^\[(\d{1,7}|[^[\]]{1,208})\]/.exec(formula.slice(index, index + 224));
      const previous = output[output.length - 1] ?? '';
      if (bracket && !/[A-Za-z0-9_.\u0080-\uFFFF]/.test(previous)) {
        let end = scanName(index + bracket[0].length);
        if (end > index + bracket[0].length && formula[end] === ':') {
          const second = scanName(end + 1);
          if (second > end + 1) end = second;
        }
        if (formula[end] === '!') end += 1;
        output += formula.slice(index, end);
        index = end;
        continue;
      }
    }
    let names: string[] | undefined;
    // `cursor` is the end of the token that must be consumed as a unit, whether
    // or not it resolves to a sheet reference.
    let cursor = index;
    if (char === "'") {
      let quotedName = '';
      cursor = index + 1;
      let closed = false;
      while (cursor < formula.length) {
        if (formula[cursor] === "'") {
          if (formula[cursor + 1] === "'") {
            quotedName += "'";
            cursor += 2;
            continue;
          }
          cursor += 1;
          closed = true;
          break;
        }
        quotedName += formula[cursor];
        cursor += 1;
      }
      const parts = quotedName.split(':');
      if (closed && quotedName !== '' && parts.length <= 2 && formula[cursor] === '!')
        names = parts;
      else if (!closed) cursor = index + 1;
    } else if (/[A-Za-z_\u0080-\uFFFF]/.test(char)) {
      SHEET_REFERENCE_TOKEN.lastIndex = index;
      const first = SHEET_REFERENCE_TOKEN.exec(formula);
      if (first) {
        cursor = SHEET_REFERENCE_TOKEN.lastIndex;
        names = [first[0]];
        if (formula[cursor] === ':') {
          SHEET_REFERENCE_TOKEN.lastIndex = cursor + 1;
          const second = SHEET_REFERENCE_TOKEN.exec(formula);
          if (second) {
            names.push(second[0]);
            cursor = SHEET_REFERENCE_TOKEN.lastIndex;
          } else names = undefined;
        }
        if (names && formula[cursor] !== '!') names = undefined;
      }
    }
    if (names) {
      const replaced = replaceSheetReferenceTokens(names, resolve);
      if (replaced !== undefined) {
        output += replaced;
        index = cursor + 1;
        continue;
      }
    }
    // Copy the scanned token verbatim and resume after it, never inside it.
    const next = Math.max(cursor, index + 1);
    output += formula.slice(index, next);
    index = next;
  }
  return output;
}

/** Worksheet elements whose text is formula syntax that can carry sheet
 * references: cell formulas plus data-validation and conditional-formatting
 * formulas. Shared-formula followers are empty and stay untouched. Internal
 * hyperlink targets live in the `location` attribute and are rewritten too. */
const REFERENCE_FORMULA_ELEMENTS = new Set(['f', 'formula', 'formula1', 'formula2']);
/** Extended conditional-formatting and validation formula elements (x14). */
const EXTENSION_FORMULA_ELEMENTS = new Set(['f', 'formula', 'formula1', 'formula2', 'fx']);

function rewriteWorksheetSheetReferences(
  source: Uint8Array,
  resolve: SheetReferenceResolver
): Uint8Array {
  const root = parseXml(source);
  const encoder = new TextEncoder();
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  walkElements(root, (element) => {
    // Extended validation and conditional-formatting formulas live in the
    // Microsoft x14 namespace; sparkline formulas are `xm:f` instead.
    const extensionFormula =
      (element.ns === SHEET_X14 && EXTENSION_FORMULA_ELEMENTS.has(element.localName)) ||
      (element.ns === SHEET_XM && element.localName === 'f');
    if (element.ns !== SHEET && !extensionFormula) return;
    if (element.ns === SHEET && element.localName === 'hyperlink') {
      // Internal hyperlinks carry their jump target in `location`; a reference
      // to a renamed sheet follows the new name and a deleted sheet
      // invalidates it to #REF!, matching how cell formulas are rewritten.
      // Relationship-backed hyperlinks address a separate target; their
      // optional location belongs to that target, not this workbook.
      if (attr(element, 'id', REL) !== undefined) return;
      const location = attr(element, 'location');
      if (location === undefined) return;
      if (location.length > 2048)
        throw new OfficeError(
          'operationUnsupported',
          'Worksheet hyperlink location exceeds the safe edit limit.'
        );
      const hash = location.startsWith('#');
      const body = hash ? location.slice(1) : location;
      const rewritten = rewriteFormulaSheetReferences(body, resolve);
      if (rewritten !== body)
        patches.push({
          start: element.start,
          end: element.openEnd,
          bytes: encoder.encode(
            openMarkup(element, { location: `${hash ? '#' : ''}${rewritten}` })
          )
        });
      return;
    }
    if (element.ns === SHEET && !REFERENCE_FORMULA_ELEMENTS.has(element.localName)) return;
    if (!extensionFormula && element.ns !== SHEET) return;
    if (element.end === element.openEnd) return;
    // An x14 formula element may hold plain text or wrap its text in an `xm:f`
    // leaf — which depends on the producer. `x14:formula1`/`formula2` appear in
    // extended data validation, `x14:formula` in extended conditional
    // formatting. Leave the container intact and let the walker rewrite the
    // `xm:f` leaf below; otherwise a wrapped formula rejects the whole rename
    // as "unsupported content".
    if (
      element.ns === SHEET_X14 &&
      EXTENSION_FORMULA_ELEMENTS.has(element.localName) &&
      element.children.some((node) => node.kind === 'element') &&
      element.children.every(
        (node) =>
          node.kind === 'text' ||
          (node.kind === 'element' && node.ns === SHEET_XM && node.localName === 'f')
      )
    )
      return;
    if (element.children.some((node) => node.kind === 'element' || node.kind === 'other'))
      throw new OfficeError('operationUnsupported', 'Worksheet formula has unsupported content.');
    const formula = text(element);
    if (formula.length > 8192)
      throw new OfficeError(
        'operationUnsupported',
        'Worksheet formula exceeds the safe edit limit.'
      );
    const rewritten = rewriteFormulaSheetReferences(formula, resolve);
    if (rewritten !== formula)
      patches.push({
        start: element.openEnd,
        end: element.closeStart,
        bytes: encoder.encode(escapeXmlText(rewritten))
      });
  });
  return patches.length === 0 ? source : applyBytePatches(source, patches);
}

/** Follow every package relationship to the parts that carry sheet names —
 * charts (`<c:f>` formulas), tables (calculated-column and totals formulas) and
 * pivot caches (`worksheetSource@sheet`). Discovering them through
 * relationships, not by directory listing, is what lets a rename keep the
 * objects themselves intact: only formula text and the source attribute
 * change. External-link relationships describe another workbook's own sheets
 * and are not collected. */
function renameDependentParts(archive: OoxmlPackage): {
  charts: string[];
  tables: string[];
  pivotCaches: string[];
} {
  const charts = new Set<string>();
  const tables = new Set<string>();
  const pivotCaches = new Set<string>();
  for (const name of archive.names()) {
    if (!name.includes('/_rels/') || !name.endsWith('.rels')) continue;
    // `xl/drawings/_rels/drawing1.xml.rels` belongs to `xl/drawings/drawing1.xml`;
    // relationship targets resolve relative to that owner part.
    const marker = name.lastIndexOf('/_rels/');
    const owner = name.slice(0, marker) + '/' + name.slice(marker + 7).replace(/\.rels$/, '');
    const ownerDirectory = owner.slice(0, owner.lastIndexOf('/'));
    const root = parseXml(archive.part(name));
    if (root.ns !== PACKAGE_REL || root.localName !== 'Relationships') continue;
    for (const relationship of directChildren(root, PACKAGE_REL, 'Relationship')) {
      const type = attr(relationship, 'Type');
      const target = attr(relationship, 'Target');
      if (!type || !target || attr(relationship, 'TargetMode') === 'External') continue;
      const part = target.startsWith('/')
        ? posix.normalize(target).slice(1)
        : posix.normalize(posix.join(ownerDirectory, target));
      if (!archive.has(part)) continue;
      if (type.endsWith('/chart')) charts.add(part);
      else if (type.endsWith('/table')) tables.add(part);
      else if (type.endsWith('/pivotCacheDefinition')) pivotCaches.add(part);
    }
  }
  return { charts: [...charts], tables: [...tables], pivotCaches: [...pivotCaches] };
}

/** Chart parts embed their series, category and title references as `<c:f>`
 * formula text; cached values, layout and styling carry no sheet names. */
function rewriteChartSheetReferences(
  source: Uint8Array,
  resolve: SheetReferenceResolver
): Uint8Array {
  const root = parseXml(source);
  const encoder = new TextEncoder();
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  walkElements(root, (element) => {
    if (element.ns !== CHART || element.localName !== 'f') return;
    if (element.end === element.openEnd) return;
    if (element.children.some((node) => node.kind === 'element' || node.kind === 'other'))
      throw new OfficeError('operationUnsupported', 'Chart formula has unsupported content.');
    const formula = text(element);
    if (formula.length > 8192)
      throw new OfficeError('operationUnsupported', 'Chart formula exceeds the safe edit limit.');
    const rewritten = rewriteFormulaSheetReferences(formula, resolve);
    if (rewritten !== formula)
      patches.push({
        start: element.openEnd,
        end: element.closeStart,
        bytes: encoder.encode(escapeXmlText(rewritten))
      });
  });
  return patches.length === 0 ? source : applyBytePatches(source, patches);
}

/** Table formulas that address cells explicitly use the same reference syntax
 * as worksheet formulas; `Table1[金额]` structured references carry no sheet
 * name at all and pass through the scanner unchanged. */
const TABLE_FORMULA_ELEMENTS = new Set(['calculatedColumnFormula', 'totalsRowFormula']);

function rewriteTableSheetReferences(
  source: Uint8Array,
  resolve: SheetReferenceResolver
): Uint8Array {
  const root = parseXml(source);
  const encoder = new TextEncoder();
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  walkElements(root, (element) => {
    if (element.ns !== SHEET || !TABLE_FORMULA_ELEMENTS.has(element.localName)) return;
    if (element.end === element.openEnd) return;
    if (element.children.some((node) => node.kind === 'element' || node.kind === 'other'))
      throw new OfficeError('operationUnsupported', 'Table formula has unsupported content.');
    const formula = text(element);
    if (formula.length > 8192)
      throw new OfficeError('operationUnsupported', 'Table formula exceeds the safe edit limit.');
    const rewritten = rewriteFormulaSheetReferences(formula, resolve);
    if (rewritten !== formula)
      patches.push({
        start: element.openEnd,
        end: element.closeStart,
        bytes: encoder.encode(escapeXmlText(rewritten))
      });
  });
  return patches.length === 0 ? source : applyBytePatches(source, patches);
}

/** A pivot cache names its source worksheet in `worksheetSource@sheet`; a
 * cache that sources through a defined name instead follows the rename in
 * workbook.xml already. */
function rewritePivotCacheSheetReferences(
  source: Uint8Array,
  resolve: SheetReferenceResolver
): Uint8Array {
  const root = parseXml(source);
  const encoder = new TextEncoder();
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  walkElements(root, (element) => {
    if (element.ns !== SHEET || element.localName !== 'worksheetSource') return;
    // A relationship-backed source belongs to another workbook. Its sheet
    // name must not follow a rename in this workbook, even if the names match.
    if (attr(element, 'id', REL) !== undefined) return;
    const sheetName = attr(element, 'sheet');
    if (sheetName === undefined) return;
    const replacement = resolve(sheetName, { names: [sheetName], index: 0 });
    if (replacement === undefined || replacement === null) return;
    patches.push({
      start: element.start,
      end: element.openEnd,
      bytes: encoder.encode(openMarkup(element, { sheet: replacement }))
    });
  });
  return patches.length === 0 ? source : applyBytePatches(source, patches);
}

function nextWorksheetIdentity(
  archive: OoxmlPackage,
  catalog: SheetEntry[]
): {
  sheetId: string;
  part: string;
} {
  const max = catalog.reduce((value, sheet) => {
    const id = BigInt(sheet.id.slice(1));
    return id > value ? id : value;
  }, 0n);
  if (max >= 2_147_483_647n)
    throw new OfficeError('operationUnsupported', 'Workbook sheet IDs exceed the safe range.');
  for (let index = 1; index <= 10_000; index += 1) {
    const part = `xl/worksheets/sheet${index}.xml`;
    if (!archive.has(part)) return { sheetId: String(max + 1n), part };
  }
  throw new OfficeError('operationUnsupported', 'Workbook worksheet parts exceed the safe range.');
}

function nextCopyName(source: string, catalog: SheetEntry[]): string {
  const used = new Set(catalog.map((sheet) => sheet.name.toLocaleLowerCase('en-US')));
  for (let index = 2; index <= 10_000; index += 1) {
    const suffix = ` (${index})`;
    let base = '';
    for (const character of source) {
      if (base.length + character.length + suffix.length > 31) break;
      base += character;
    }
    const candidate = base + suffix;
    if (!used.has(candidate.toLocaleLowerCase('en-US')) && validSheetName(candidate))
      return candidate;
  }
  throw new OfficeError('operationUnsupported', 'Worksheet copy names are exhausted.');
}

function workbookViewPatches(
  root: XmlElement,
  count: number,
  remap: (index: number) => number
) {
  const group = child(root, 'bookViews');
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  for (const view of group ? directChildren(group, SHEET, 'workbookView') : []) {
    const changes: Record<string, string> = {};
    for (const field of ['activeTab', 'firstSheet'] as const) {
      const index = Number(attr(view, field) ?? 0);
      if (!Number.isInteger(index) || index < 0 || index >= count)
        throw new OfficeError('packageInvalid', 'Workbook sheet view index is invalid.');
      const next = remap(index);
      if (next !== index) changes[field] = String(next);
    }
    if (Object.keys(changes).length > 0)
      patches.push({
        start: view.start,
        end: view.openEnd,
        bytes: new TextEncoder().encode(openMarkup(view, changes))
      });
  }
  return patches;
}

function insertDuplicateWorkbookSheet(
  source: Uint8Array,
  after: number,
  sheetId: string,
  name: string,
  relationId: string
): Uint8Array {
  const root = parseXml(source);
  const group = child(root, 'sheets');
  const entries = group ? directChildren(group, SHEET, 'sheet') : [];
  const anchor = entries[after];
  const prefix = group?.prefix ? `${group.prefix}:` : '';
  const rel = group?.prefix === 'r' ? 'rel' : 'r';
  const originalName = anchor && attr(anchor, 'name');
  if (!anchor || !originalName)
    throw new OfficeError('packageInvalid', 'Workbook sheet list is invalid.');
  const encode = new TextEncoder();
  const sheet = `<${prefix}sheet name="${xmlAttribute(name)}" sheetId="${sheetId}" xmlns:${rel}="${REL}" ${rel}:id="${xmlAttribute(relationId)}"/>`;
  const patches = [
    { start: anchor.end, end: anchor.end, bytes: encode.encode(sheet) },
    ...workbookViewPatches(root, entries.length, (index) => (index > after ? index + 1 : index))
  ];
  const parent = child(root, 'definedNames');
  const copies: string[] = [];
  const matchesOriginal = (referenced: string) =>
    referenced.toLocaleLowerCase('en-US') === originalName.toLocaleLowerCase('en-US')
      ? name
      : undefined;
  for (const definition of parent ? directChildren(parent, SHEET, 'definedName') : []) {
    const local = attr(definition, 'localSheetId');
    if (local === undefined) continue;
    const index = Number(local);
    if (!Number.isInteger(index) || index < 0 || index >= entries.length)
      throw new OfficeError('packageInvalid', 'Workbook name sheet index is invalid.');
    const opening = openMarkup(definition, { localSheetId: String(index + 1) });
    if (index > after) {
      patches.push({
        start: definition.start,
        end: definition.openEnd,
        bytes: encode.encode(opening)
      });
    } else if (index === after) {
      if (definition.children.some((node) => node.kind === 'element' || node.kind === 'other'))
        throw new OfficeError('operationUnsupported', 'Defined name has unsupported content.');
      const formula = text(definition);
      if (formula.length > 4096)
        throw new OfficeError('operationUnsupported', 'Defined name exceeds the safe edit limit.');
      copies.push(
        definition.end === definition.openEnd
          ? opening
          : opening +
              escapeXmlText(rewriteFormulaSheetReferences(formula, matchesOriginal)) +
              `</${definition.rawName}>`
      );
    }
  }
  if (parent && copies.length > 0)
    patches.push({
      start: parent.closeStart,
      end: parent.closeStart,
      bytes: encode.encode(copies.join(''))
    });
  return applyBytePatches(source, patches);
}

function deselectWorksheet(source: Uint8Array): Uint8Array {
  const views = child(parseXml(source), 'sheetViews');
  if (!views) return source;
  const encode = new TextEncoder();
  const patches = directChildren(views, SHEET, 'sheetView')
    .filter((view) => ['1', 'true'].includes(attr(view, 'tabSelected') ?? ''))
    .map((view) => ({
      start: view.start,
      end: view.openEnd,
      bytes: encode.encode(openMarkup(view, { tabSelected: '0' }))
    }));
  return patches.length === 0 ? source : applyBytePatches(source, patches);
}

function appendWorkbookSheet(
  source: Uint8Array,
  sheetId: string,
  name: string,
  relationId: string
): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'workbook')
    throw new OfficeError('packageInvalid', 'Workbook root is invalid.');
  const sheets = directChildren(root, SHEET, 'sheets');
  if (sheets.length !== 1)
    throw new OfficeError('packageInvalid', 'Workbook sheet list is invalid.');
  const existing = directChildren(sheets[0]!, SHEET, 'sheet')[0];
  if (!existing) throw new OfficeError('packageInvalid', 'Workbook has no worksheet.');
  const relationAttribute = existing.attrs.find(
    (item) => item.ns === REL && item.localName === 'id'
  )?.rawName;
  if (!relationAttribute)
    throw new OfficeError('packageInvalid', 'Workbook sheet relationship is invalid.');
  const prefix = existing.prefix ? `${existing.prefix}:` : '';
  const markup = `<${prefix}sheet name="${xmlAttribute(name)}" sheetId="${sheetId}" ${relationAttribute}="${xmlAttribute(relationId)}"/>`;
  const group = sheets[0]!;
  const bytes = new TextEncoder();
  if (group.end === group.openEnd)
    return applyBytePatches(source, [
      {
        start: group.start,
        end: group.end,
        bytes: bytes.encode(`${openMarkup(group, {}).slice(0, -2)}>${markup}</${group.rawName}>`)
      }
    ]);
  return applyBytePatches(source, [
    { start: group.closeStart, end: group.closeStart, bytes: bytes.encode(markup) }
  ]);
}

function appendWorksheetRelationship(
  source: Uint8Array,
  part: string
): { document: Uint8Array; relationId: string } {
  const root = parseXml(source);
  if (root.ns !== PACKAGE_REL || root.localName !== 'Relationships')
    throw new OfficeError('packageInvalid', 'Workbook relationships root is invalid.');
  const used = new Set(
    directChildren(root, PACKAGE_REL, 'Relationship').map((item) => attr(item, 'Id') ?? '')
  );
  let relationId = '';
  for (let index = 1; index <= 10_000; index += 1) {
    const candidate = `rId${index}`;
    if (!used.has(candidate)) {
      relationId = candidate;
      break;
    }
  }
  if (!relationId)
    throw new OfficeError('operationUnsupported', 'Workbook relationship IDs are exhausted.');
  const prefix = root.prefix ? `${root.prefix}:` : '';
  const markup = `<${prefix}Relationship Id="${relationId}" Type="${REL}/worksheet" Target="worksheets/${part.slice('xl/worksheets/'.length)}"/>`;
  const bytes = new TextEncoder();
  const document =
    root.end === root.openEnd
      ? applyBytePatches(source, [
          {
            start: root.start,
            end: root.end,
            bytes: bytes.encode(`${openMarkup(root, {}).slice(0, -2)}>${markup}</${root.rawName}>`)
          }
        ])
      : applyBytePatches(source, [
          { start: root.closeStart, end: root.closeStart, bytes: bytes.encode(markup) }
        ]);
  return { document, relationId };
}

function appendWorksheetContentType(source: Uint8Array, part: string): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== CONTENT_TYPES || root.localName !== 'Types')
    throw new OfficeError('packageInvalid', 'Workbook content types root is invalid.');
  if (
    directChildren(root, CONTENT_TYPES, 'Override').some(
      (item) => attr(item, 'PartName') === `/${part}`
    )
  )
    throw new OfficeError('packageInvalid', 'Workbook worksheet content type already exists.');
  const prefix = root.prefix ? `${root.prefix}:` : '';
  const markup = `<${prefix}Override PartName="/${part}" ContentType="${WORKSHEET_CONTENT_TYPE}"/>`;
  const bytes = new TextEncoder();
  if (root.end === root.openEnd)
    return applyBytePatches(source, [
      {
        start: root.start,
        end: root.end,
        bytes: bytes.encode(`${openMarkup(root, {}).slice(0, -2)}>${markup}</${root.rawName}>`)
      }
    ]);
  return applyBytePatches(source, [
    { start: root.closeStart, end: root.closeStart, bytes: bytes.encode(markup) }
  ]);
}

function openMarkupWithout(
  element: XmlElement,
  removed: readonly string[],
  changes: Record<string, string>
): string {
  const attributes = element.attrs
    .filter((item) => !removed.includes(item.rawName))
    .map((item) => [item.rawName, item.value] as const);
  const merged = new Map(attributes);
  for (const [name, value] of Object.entries(changes)) merged.set(name, value);
  const rendered = [...merged].map(([name, value]) => ` ${name}="${xmlAttribute(value)}"`).join('');
  return `<${element.rawName}${rendered}${element.end === element.openEnd ? '/>' : '>'}`;
}

function setWorkbookSheetVisibility(
  source: Uint8Array,
  index: number,
  visibility: 'visible' | 'hidden'
): Uint8Array {
  const root = parseXml(source);
  const group = child(root, 'sheets');
  const entries = group ? directChildren(group, SHEET, 'sheet') : [];
  const selected = entries[index];
  if (!selected) throw new OfficeError('packageInvalid', 'Workbook sheet list is invalid.');
  const encode = new TextEncoder();
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [
    {
      start: selected.start,
      end: selected.openEnd,
      bytes: encode.encode(
        visibility === 'hidden'
          ? openMarkup(selected, { state: 'hidden' })
          : openMarkupWithout(selected, ['state'], {})
      )
    }
  ];
  if (visibility === 'visible') return applyBytePatches(source, patches);

  const remainsVisible = (position: number) =>
    position !== index && sheetVisibility(entries[position]!) === 'visible';
  const fallback = entries.findIndex((_entry, position) => remainsVisible(position));
  if (fallback < 0)
    throw new OfficeError('operationInvalid', 'At least one visible worksheet must remain.');
  patches.push(
    ...workbookViewPatches(root, entries.length, (position) =>
      remainsVisible(position) ? position : fallback
    )
  );
  const updated = applyBytePatches(source, patches);
  if (child(root, 'bookViews') || remainsVisible(0)) return updated;
  const prefix = root.prefix ? `${root.prefix}:` : '';
  return insertWorkbookChild(
    updated,
    parseXml(updated),
    'bookViews',
    `<${prefix}bookViews><${prefix}workbookView activeTab="${fallback}" firstSheet="${fallback}"/></${prefix}bookViews>`
  );
}

function renameWorkbookSheet(
  source: Uint8Array,
  index: number,
  previous: string,
  name: string
): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'workbook')
    throw new OfficeError('packageInvalid', 'Workbook root is invalid.');
  const group = child(root, 'sheets');
  const sheet = group ? directChildren(group, SHEET, 'sheet')[index] : undefined;
  if (!sheet || attr(sheet, 'name') !== previous)
    throw new OfficeError('packageInvalid', 'Workbook sheet list changed unexpectedly.');
  const patches = [
    {
      start: sheet.start,
      end: sheet.openEnd,
      bytes: new TextEncoder().encode(openMarkup(sheet, { name }))
    }
  ];
  // Every defined name that addresses the renamed sheet follows it, including
  // the sheet-local `_xlnm._FilterDatabase` written by setAutoFilter.
  const names = child(root, 'definedNames');
  const encoder = new TextEncoder();
  const matchRenamed = (referenced: string): string | undefined =>
    referenced.toLocaleLowerCase('en-US') === previous.toLocaleLowerCase('en-US')
      ? name
      : undefined;
  for (const element of names ? directChildren(names, SHEET, 'definedName') : []) {
    if (element.end === element.openEnd) continue;
    if (element.children.some((item) => item.kind === 'element' || item.kind === 'other'))
      throw new OfficeError('operationUnsupported', 'Defined name has unsupported content.');
    const current = text(element);
    if (current.length > 4096)
      throw new OfficeError('operationUnsupported', 'Defined name exceeds the safe edit limit.');
    const rewritten = rewriteFormulaSheetReferences(current, matchRenamed);
    if (rewritten !== current)
      patches.push({
        start: element.openEnd,
        end: element.closeStart,
        bytes: encoder.encode(escapeXmlText(rewritten))
      });
  }
  return applyBytePatches(source, patches);
}

/**
 * Reorder the workbook's tab list. Only the `<sheet>` elements move: their
 * relationships, parts and names stay, so formulas and references keep working.
 * `toIndex` is the position in the new list. Positional bookmarks — the
 * workbookView tab indexes and a sheet-scoped definedName's localSheetId — are
 * remapped from the sheet identity rather than from a shifted number, so the
 * same worksheet stays active and keeps its scoped names.
 */
function moveWorkbookSheet(
  archive: OoxmlPackage,
  catalog: SheetEntry[],
  sheetId: string,
  toIndex: number
): Uint8Array | null {
  const source = archive.part('xl/workbook.xml');
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'workbook')
    throw new OfficeError('packageInvalid', 'Workbook root is invalid.');
  const groups = directChildren(root, SHEET, 'sheets');
  if (groups.length !== 1)
    throw new OfficeError('packageInvalid', 'Workbook sheet list is invalid.');
  const group = groups[0]!;
  const entries = directChildren(group, SHEET, 'sheet');
  if (entries.length !== catalog.length)
    throw new OfficeError('packageInvalid', 'Workbook sheet list changed unexpectedly.');
  const from = catalog.findIndex((sheet) => sheet.id === sheetId);
  if (from < 0) throw new OfficeError('targetMissing', 'Worksheet not found.');
  if (toIndex >= entries.length)
    throw new OfficeError('operationInvalid', 'Spreadsheet sheet position is out of range.');
  if (from === toIndex) return null;
  const remap = (value: number): number => {
    if (value === from) return toIndex;
    if (from < toIndex) return value > from && value <= toIndex ? value - 1 : value;
    return value >= toIndex && value < from ? value + 1 : value;
  };
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  const decoded = new TextDecoder();
  const ordered = entries.map((entry) => decoded.decode(source.subarray(entry.start, entry.end)));
  const [moving] = ordered.splice(from, 1);
  ordered.splice(toIndex, 0, moving!);
  // Replace the whole list in place; every other workbook child is untouched.
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [
    { start: group.openEnd, end: group.closeStart, bytes: encode(ordered.join('')) }
  ];
  const views = child(root, 'bookViews');
  for (const view of views ? directChildren(views, SHEET, 'workbookView') : []) {
    const changes: Record<string, string> = {};
    for (const field of ['activeTab', 'firstSheet'] as const) {
      const current = attr(view, field);
      if (current === undefined) continue;
      const value = Number(current);
      if (!Number.isInteger(value) || value < 0 || value >= entries.length)
        throw new OfficeError('packageInvalid', 'Workbook sheet view index is invalid.');
      changes[field] = String(remap(value));
    }
    if (Object.keys(changes).length > 0)
      patches.push({
        start: view.start,
        end: view.openEnd,
        bytes: encode(openMarkup(view, changes))
      });
  }
  const nameGroups = directChildren(root, SHEET, 'definedNames');
  if (nameGroups.length > 1)
    throw new OfficeError('packageInvalid', 'Workbook has multiple defined-name groups.');
  for (const nameGroup of nameGroups)
    for (const name of directChildren(nameGroup, SHEET, 'definedName')) {
      const local = attr(name, 'localSheetId');
      if (local === undefined) continue;
      const value = Number(local);
      if (!Number.isInteger(value) || value < 0 || value >= entries.length)
        throw new OfficeError('packageInvalid', 'Workbook defined-name sheet index is invalid.');
      patches.push({
        start: name.start,
        end: name.openEnd,
        bytes: encode(openMarkup(name, { localSheetId: String(remap(value)) }))
      });
    }
  return archive.replace('xl/workbook.xml', applyBytePatches(source, patches));
}

function deleteWorkbookSheet(
  source: Uint8Array,
  index: number,
  expected: SheetEntry
): { document: Uint8Array; relationshipId: string } {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'workbook')
    throw new OfficeError('packageInvalid', 'Workbook root is invalid.');
  const groups = directChildren(root, SHEET, 'sheets');
  if (groups.length !== 1)
    throw new OfficeError('packageInvalid', 'Workbook sheet list is invalid.');
  const entries = directChildren(groups[0]!, SHEET, 'sheet');
  const selected = entries[index];
  const relationshipId = selected ? attr(selected, 'id', REL) : undefined;
  if (
    !selected ||
    attr(selected, 'sheetId') !== expected.id.slice(1) ||
    attr(selected, 'name') !== expected.name ||
    !relationshipId ||
    entries.filter((entry) => attr(entry, 'id', REL) === relationshipId).length !== 1
  )
    throw new OfficeError('packageInvalid', 'Workbook sheet list changed unexpectedly.');
  const visible = entries
    .map((entry, position) => ({ entry, position }))
    .filter(({ entry, position }) => {
      const state = attr(entry, 'state') ?? 'visible';
      if (!['visible', 'hidden', 'veryHidden'].includes(state))
        throw new OfficeError('operationUnsupported', 'Workbook sheet visibility is unsupported.');
      return position !== index && state === 'visible';
    });
  if (visible.length === 0)
    throw new OfficeError('operationInvalid', 'At least one visible worksheet must remain.');
  const fallback = visible[0]!.position > index ? visible[0]!.position - 1 : visible[0]!.position;
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [
    { start: selected.start, end: selected.end, bytes: new Uint8Array() }
  ];
  const views = child(root, 'bookViews');
  for (const view of views ? directChildren(views, SHEET, 'workbookView') : []) {
    const changes: Record<string, string> = {};
    for (const field of ['activeTab', 'firstSheet'] as const) {
      const current = attr(view, field);
      if (current === undefined) continue;
      const value = Number(current);
      if (!Number.isInteger(value) || value < 0 || value >= entries.length)
        throw new OfficeError('packageInvalid', 'Workbook sheet view index is invalid.');
      changes[field] = String(value === index ? fallback : value > index ? value - 1 : value);
    }
    if (Object.keys(changes).length > 0)
      patches.push({
        start: view.start,
        end: view.openEnd,
        bytes: encode(openMarkup(view, changes))
      });
  }
  const nameGroups = directChildren(root, SHEET, 'definedNames');
  if (nameGroups.length > 1)
    throw new OfficeError('packageInvalid', 'Workbook has multiple defined-name groups.');
  const nameGroup = nameGroups[0];
  if (nameGroup) {
    const names = directChildren(nameGroup, SHEET, 'definedName');
    if (
      nameGroup.children.some((node) =>
        node.kind === 'element'
          ? node.ns !== SHEET || node.localName !== 'definedName'
          : node.kind !== 'text' || node.text.trim() !== ''
      )
    )
      throw new OfficeError('operationUnsupported', 'Workbook defined names cannot be remapped.');
    let removedNames = 0;
    const matchDeleted = deletedSheetResolver(
      entries.map((entry) => attr(entry, 'name') ?? ''),
      index
    );
    const namePatches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
    for (const name of names) {
      const local = attr(name, 'localSheetId');
      const position = local === undefined ? NaN : Number(local);
      if (
        local !== undefined &&
        (!Number.isInteger(position) || position < 0 || position >= entries.length)
      )
        throw new OfficeError('packageInvalid', 'Workbook filter sheet index is invalid.');
      if (local !== undefined && position === index) {
        // Names scoped to the deleted sheet disappear with the sheet.
        removedNames += 1;
        namePatches.push({ start: name.start, end: name.end, bytes: new Uint8Array() });
        continue;
      }
      const changes: Record<string, string> = {};
      if (local !== undefined && position > index) changes['localSheetId'] = String(position - 1);
      let rewrittenText: string | undefined;
      if (name.end !== name.openEnd) {
        if (name.children.some((item) => item.kind === 'element' || item.kind === 'other'))
          throw new OfficeError(
            'operationUnsupported',
            'Workbook defined names cannot be remapped.'
          );
        const current = text(name);
        if (current.length > 4096)
          throw new OfficeError(
            'operationUnsupported',
            'Defined name exceeds the safe edit limit.'
          );
        const next = rewriteFormulaSheetReferences(current, matchDeleted);
        if (next !== current) rewrittenText = next;
      }
      if (Object.keys(changes).length > 0)
        namePatches.push({
          start: name.start,
          end: name.openEnd,
          bytes: encode(openMarkup(name, changes))
        });
      if (rewrittenText !== undefined)
        namePatches.push({
          start: name.openEnd,
          end: name.closeStart,
          bytes: encode(escapeXmlText(rewrittenText))
        });
    }
    if (names.length > 0 && removedNames === names.length)
      patches.push({ start: nameGroup.start, end: nameGroup.end, bytes: new Uint8Array() });
    else patches.push(...namePatches);
  }
  return { document: applyBytePatches(source, patches), relationshipId };
}

function deleteWorkbookRelationship(source: Uint8Array, id: string): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== PACKAGE_REL || root.localName !== 'Relationships')
    throw new OfficeError('packageInvalid', 'Workbook relationships root is invalid.');
  const matches = directChildren(root, PACKAGE_REL, 'Relationship').filter(
    (item) => attr(item, 'Id') === id
  );
  if (matches.length !== 1 || !attr(matches[0]!, 'Type')?.endsWith('/worksheet'))
    throw new OfficeError('packageInvalid', 'Workbook worksheet relationship is invalid.');
  return applyBytePatches(source, [
    { start: matches[0]!.start, end: matches[0]!.end, bytes: new Uint8Array() }
  ]);
}

function removeCalculationChainRelationship(source: Uint8Array): Uint8Array {
  const root = parseXml(source);
  const patches = directChildren(root, PACKAGE_REL, 'Relationship')
    .filter((item) => attr(item, 'Type')?.endsWith('/calcChain'))
    .map((item) => ({ start: item.start, end: item.end, bytes: new Uint8Array() }));
  return patches.length === 0 ? source : applyBytePatches(source, patches);
}

function deleteWorksheetContentType(source: Uint8Array, part: string): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== CONTENT_TYPES || root.localName !== 'Types')
    throw new OfficeError('packageInvalid', 'Workbook content types root is invalid.');
  const matches = directChildren(root, CONTENT_TYPES, 'Override').filter(
    (item) => attr(item, 'PartName') === `/${part}`
  );
  if (matches.length !== 1 || attr(matches[0]!, 'ContentType') !== WORKSHEET_CONTENT_TYPE)
    throw new OfficeError('packageInvalid', 'Workbook worksheet content type is invalid.');
  return applyBytePatches(source, [
    { start: matches[0]!.start, end: matches[0]!.end, bytes: new Uint8Array() }
  ]);
}

/** Drop the override for an optional part (such as `xl/calcChain.xml`) when it
 * is present; content types without the override are returned unchanged. */
function removeOptionalContentTypeOverride(source: Uint8Array, part: string): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== CONTENT_TYPES || root.localName !== 'Types')
    throw new OfficeError('packageInvalid', 'Workbook content types root is invalid.');
  const patches = directChildren(root, CONTENT_TYPES, 'Override')
    .filter((item) => attr(item, 'PartName') === `/${part}`)
    .map((item) => ({ start: item.start, end: item.end, bytes: new Uint8Array() }));
  return patches.length === 0 ? source : applyBytePatches(source, patches);
}

/** Drop every workbook relationship that resolves to `part` when one is
 * present. Removing a part while its relationship survives leaves a dangling
 * target, which Excel reports as a package that needs repair; a part and its
 * OPC registrations have to disappear together. External targets and targets
 * that resolve elsewhere are left alone. */
function removeOptionalWorkbookRelationship(source: Uint8Array, part: string): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== PACKAGE_REL || root.localName !== 'Relationships')
    throw new OfficeError('packageInvalid', 'Workbook relationships root is invalid.');
  const patches = directChildren(root, PACKAGE_REL, 'Relationship')
    .filter((item) => {
      const target = attr(item, 'Target');
      if (!target || attr(item, 'TargetMode') === 'External') return false;
      const resolved = target.startsWith('/')
        ? posix.normalize(target).slice(1)
        : posix.normalize(posix.join('xl', target));
      return resolved === part;
    })
    .map((item) => ({ start: item.start, end: item.end, bytes: new Uint8Array() }));
  return patches.length === 0 ? source : applyBytePatches(source, patches);
}

function patchFilterName(
  source: Uint8Array,
  index: number,
  sheetName: string,
  range: RangeBounds,
  enabled: boolean
): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'workbook')
    throw new OfficeError('packageInvalid', 'Workbook root is invalid.');
  const groups = directChildren(root, SHEET, 'definedNames');
  if (groups.length > 1)
    throw new OfficeError('packageInvalid', 'Workbook has multiple defined-name groups.');
  const group = groups[0];
  const names = group ? directChildren(group, SHEET, 'definedName') : [];
  if (
    group &&
    group.children.some((node) =>
      node.kind === 'element'
        ? node.ns !== SHEET || node.localName !== 'definedName'
        : node.kind !== 'text' || node.text.trim() !== ''
    )
  )
    throw new OfficeError(
      'operationUnsupported',
      'Workbook defined-name group has unsupported content.'
    );
  const matching = names.filter(
    (name) =>
      attr(name, 'name') === '_xlnm._FilterDatabase' && attr(name, 'localSheetId') === String(index)
  );
  if (matching.length > 1)
    throw new OfficeError('packageInvalid', 'Workbook has duplicate filter names.');
  const existing = matching[0];
  if (
    existing &&
    existing.children.some((node) => node.kind === 'element' || node.kind === 'other')
  )
    throw new OfficeError('operationUnsupported', 'Filter name has unsupported content.');
  if (!enabled) {
    if (!existing || !group) return source;
    if (names.length === 1)
      return applyBytePatches(source, [
        { start: group.start, end: group.end, bytes: new Uint8Array() }
      ]);
    return applyBytePatches(source, [
      { start: existing.start, end: existing.end, bytes: new Uint8Array() }
    ]);
  }
  const absolute = (row: number, column: number): string => {
    const cell = cellName(row, column);
    return `$${cell.slice(0, -String(row).length)}$${row}`;
  };
  const start = absolute(range.top, range.left);
  const end = absolute(range.bottom, range.right);
  const value = `'${sheetName.replaceAll("'", "''")}'!${start}:${end}`;
  const prefix = existing?.prefix ?? group?.prefix ?? root.prefix;
  const name = prefix ? `${prefix}:definedName` : 'definedName';
  const markup = `<${name} name="_xlnm._FilterDatabase" localSheetId="${index}" hidden="1">${escapeXmlText(value)}</${name}>`;
  const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
  if (existing)
    return applyBytePatches(source, [
      { start: existing.start, end: existing.end, bytes: encode(markup) }
    ]);
  if (group && group.end === group.openEnd)
    return applyBytePatches(source, [
      {
        start: group.start,
        end: group.end,
        bytes: encode(`${openMarkup(group, {}).slice(0, -2)}>${markup}</${group.rawName}>`)
      }
    ]);
  if (group)
    return applyBytePatches(source, [
      { start: group.closeStart, end: group.closeStart, bytes: encode(markup) }
    ]);
  const container = prefix ? `${prefix}:definedNames` : 'definedNames';
  return insertWorkbookChild(
    source,
    root,
    'definedNames',
    `<${container}>${markup}</${container}>`
  );
}

function requestWorkbookRecalculation(source: Uint8Array): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'workbook')
    throw new OfficeError('packageInvalid', 'Workbook root is invalid.');
  const settings = directChildren(root, SHEET, 'calcPr');
  if (settings.length > 1)
    throw new OfficeError('packageInvalid', 'Workbook has multiple calculation settings.');
  const existing = settings[0];
  const values = { calcMode: 'auto', fullCalcOnLoad: '1', forceFullCalc: '1' };
  if (existing) {
    if (existing.children.length > 0)
      throw new OfficeError('operationUnsupported', 'Workbook calculation settings are complex.');
    const markup = openMarkup(existing, values);
    return applyBytePatches(source, [
      {
        start: existing.start,
        end: existing.end,
        bytes: new TextEncoder().encode(markup.endsWith('/>') ? markup : `${markup.slice(0, -1)}/>`)
      }
    ]);
  }
  return insertWorkbookChild(source, root, 'calcPr', childMarkup(root.prefix, 'calcPr', values));
}

function refuseFormulaValue(parsed: ParsedSheet, cell: string): void {
  const key = cell.toUpperCase();
  if (parsed.cells.some((item) => item.cell.toUpperCase() === key && item.formula !== ''))
    throw new OfficeError('operationInvalid', `单元格 ${key} 含有公式，没有改写。`);
}

/** The template fill area. Other defined names stay available for formulas. */
function namedInputArea(workbook: XmlElement): { sheet: string; bounds: RangeBounds } | null {
  const names = child(workbook, 'definedNames');
  if (!names) return null;
  const input = directChildren(names, SHEET, 'definedName').find(
    (element) => attr(element, 'name') === '输入'
  );
  if (!input) return null;
  const refers = text(input).trim();
  const match = /^(?:'((?:[^']|'')*)'|([^'!]+))!(\$?[A-Za-z]+\$?\d+(?::\$?[A-Za-z]+\$?\d+)?)$/.exec(
    refers
  );
  if (!match) return null;
  const sheet = (match[1] ?? match[2] ?? '').replaceAll("''", "'");
  const bounds = rangeBounds(match[3]!.replaceAll('$', ''));
  if (!sheet || !bounds) return null;
  return { sheet, bounds };
}

function inInputArea(cell: { row: number; column: number }, bounds: RangeBounds): boolean {
  return (
    cell.row >= bounds.top &&
    cell.row <= bounds.bottom &&
    cell.column >= bounds.left &&
    cell.column <= bounds.right
  );
}

function refuseOutsideInput(
  workbook: Uint8Array,
  sheetName: string,
  cells: Array<{ row: number; column: number }>
): void {
  const area = namedInputArea(parseXml(workbook));
  if (!area || area.sheet !== sheetName) return;
  for (const cell of cells) {
    if (!inInputArea(cell, area.bounds))
      throw new OfficeError(
        'operationInvalid',
        `单元格 ${cellName(cell.row, cell.column)} 不在可填写区域「输入」内，没有改写。`
      );
  }
}

function cellMarkup(command: CellValueEdit, style: string, prefix: string): string {
  const name = (local: string): string => (prefix ? `${prefix}:${local}` : local);
  const cell = command.cell.toUpperCase();
  const styleAttribute = style === '' ? '' : ` s="${style}"`;
  if (command.type === 'setCellFormula') {
    const formula = command.formula.replace(/^=/, '');
    return `<${name('c')} r="${cell}"${styleAttribute}><${name('f')}>${escapeXmlText(formula)}</${name('f')}></${name('c')}>`;
  }
  if (command.number !== undefined)
    return `<${name('c')} r="${cell}"${styleAttribute}><${name('v')}>${String(command.number)}</${name('v')}></${name('c')}>`;
  return `<${name('c')} r="${cell}"${styleAttribute} t="inlineStr"><${name('is')}><${name('t')} xml:space="preserve">${escapeXmlText(command.value ?? '')}</${name('t')}></${name('is')}></${name('c')}>`;
}

function patchSheetCell(source: Uint8Array, command: CellValueEdit): Uint8Array {
  const root = parseXml(source);
  const data = child(root, 'sheetData');
  if (!data) throw new OfficeError('operationUnsupported', 'Worksheet has no editable sheet data.');
  const target = cellPosition(command.cell)!;
  let previousRow = 0;
  let selectedRow: XmlElement | undefined;
  let nextRow: XmlElement | undefined;
  for (const row of directChildren(data, SHEET, 'row')) {
    const number = attr(row, 'r') === undefined ? previousRow + 1 : Number(attr(row, 'r'));
    if (!Number.isInteger(number) || number <= previousRow || number > 1_048_576)
      throw new OfficeError('packageInvalid', 'Worksheet row index is invalid.');
    previousRow = number;
    if (number === target.row) selectedRow = row;
    if (number > target.row && !nextRow) nextRow = row;
  }
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  if (!selectedRow) {
    const prefix = data.prefix;
    const rowName = prefix ? `${prefix}:row` : 'row';
    const markup = `<${rowName} r="${target.row}">${cellMarkup(command, '', prefix)}</${rowName}>`;
    if (data.end === data.openEnd) {
      if (data.attrs.length > 0)
        throw new OfficeError(
          'operationUnsupported',
          'Self-closing worksheet data has extensions.'
        );
      const open = new TextDecoder().decode(source.subarray(data.start, data.openEnd));
      return applyBytePatches(source, [
        {
          start: data.start,
          end: data.end,
          bytes: encode(`${open.slice(0, -2)}>${markup}</${data.rawName}>`)
        }
      ]);
    }
    const offset = nextRow?.start ?? data.closeStart;
    return applyBytePatches(source, [{ start: offset, end: offset, bytes: encode(markup) }]);
  }
  let previousColumn = 0;
  let selectedCell: XmlElement | undefined;
  let nextCell: XmlElement | undefined;
  for (const cell of directChildren(selectedRow, SHEET, 'c')) {
    const reference = attr(cell, 'r');
    const position = reference
      ? cellPosition(reference)
      : { row: target.row, column: previousColumn + 1 };
    if (!position || position.row !== target.row || position.column <= previousColumn)
      throw new OfficeError('packageInvalid', 'Worksheet cell reference is invalid.');
    previousColumn = position.column;
    if (position.column === target.column) selectedCell = cell;
    if (position.column > target.column && !nextCell) nextCell = cell;
  }
  if (selectedCell) {
    if (
      selectedCell.attrs.some((item) => !['r', 's', 't'].includes(item.localName)) ||
      selectedCell.children.some(
        (item) =>
          item.kind === 'element' &&
          (item.ns !== SHEET || !['f', 'v', 'is'].includes(item.localName))
      ) ||
      child(selectedCell, 'f')?.attrs.length
    )
      throw new OfficeError(
        'operationUnsupported',
        'Cell has unsupported metadata or formula structure.'
      );
    const markup = cellMarkup(command, attr(selectedCell, 's') ?? '', selectedCell.prefix);
    return applyBytePatches(source, [
      {
        start: selectedCell.start,
        end: selectedCell.end,
        bytes: encode(markup)
      }
    ]);
  }
  const markup = cellMarkup(command, '', selectedRow.prefix);
  if (selectedRow.end === selectedRow.openEnd) {
    const open = new TextDecoder().decode(source.subarray(selectedRow.start, selectedRow.openEnd));
    return applyBytePatches(source, [
      {
        start: selectedRow.start,
        end: selectedRow.end,
        bytes: encode(`${open.slice(0, -2)}>${markup}</${selectedRow.rawName}>`)
      }
    ]);
  }
  const offset = nextCell?.start ?? selectedRow.closeStart;
  return applyBytePatches(source, [{ start: offset, end: offset, bytes: encode(markup) }]);
}

function patchRangeStyle(
  source: Uint8Array,
  bounds: RangeBounds,
  registry: XlsxStyleRegistry | number
): Uint8Array {
  const root = parseXml(source);
  const data = child(root, 'sheetData');
  if (!data) throw new OfficeError('operationUnsupported', 'Worksheet has no editable sheet data.');
  const columns = columnRanges(root).ranges;
  const rows = directChildren(data, SHEET, 'row');
  const indexedRows = new Map<number, XmlElement>();
  let implicitRow = 0;
  for (const row of rows) {
    implicitRow = Number(attr(row, 'r') ?? implicitRow + 1);
    indexedRows.set(implicitRow, row);
  }
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  const insertions = new Map<number, string[]>();
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  const insert = (offset: number, markup: string) => {
    const values = insertions.get(offset) ?? [];
    values.push(markup);
    insertions.set(offset, values);
  };
  const styleAt = (row: XmlElement | undefined, column: number, cell?: XmlElement): number => {
    const inherited =
      row && !['0', 'false'].includes(attr(row, 'customFormat') ?? '1')
        ? attr(row, 's')
        : undefined;
    const col = columns.find((item) => column >= item.min && column <= item.max);
    const value = Number(
      (cell ? attr(cell, 's') : undefined) ??
        inherited ??
        (col ? attr(col.element, 'style') : undefined) ??
        0
    );
    if (!Number.isInteger(value) || value < 0)
      throw new OfficeError('packageInvalid', 'Inherited cell style is invalid.');
    return typeof registry === 'number' ? registry : registry.derive(value);
  };
  let nextRowIndex = 0;
  const rowNumbers = [...indexedRows.keys()];
  for (let rowNumber = bounds.top; rowNumber <= bounds.bottom; rowNumber++) {
    const row = indexedRows.get(rowNumber);
    const cells = row ? directChildren(row, SHEET, 'c') : [];
    const indexedCells = new Map<number, XmlElement>();
    let implicitColumn = 0;
    for (const cell of cells) {
      implicitColumn = attr(cell, 'r')
        ? cellPosition(attr(cell, 'r')!)!.column
        : implicitColumn + 1;
      indexedCells.set(implicitColumn, cell);
      // New sparse cells must not shift the meaning of an existing implicit reference.
      if (!attr(cell, 'r') && (implicitColumn < bounds.left || implicitColumn > bounds.right))
        patches.push({
          start: cell.start,
          end: cell.openEnd,
          bytes: encode(openMarkup(cell, { r: cellName(rowNumber, implicitColumn) }))
        });
    }
    const newCells: string[] = [];
    let nextCellIndex = 0;
    const positions = [...indexedCells.keys()];
    for (let column = bounds.left; column <= bounds.right; column++) {
      const cell = indexedCells.get(column);
      const reference = cellName(rowNumber, column);
      const style = String(styleAt(row, column, cell));
      if (cell) {
        patches.push({
          start: cell.start,
          end: cell.openEnd,
          bytes: encode(openMarkup(cell, { r: reference, s: style }))
        });
      } else {
        const markup = childMarkup(row?.prefix ?? data.prefix, 'c', { r: reference, s: style });
        if (!row || row.end === row.openEnd) newCells.push(markup);
        else {
          while (nextCellIndex < positions.length && positions[nextCellIndex]! < column)
            nextCellIndex++;
          insert(cells[nextCellIndex]?.start ?? row.closeStart, markup);
        }
      }
    }
    if (row && row.end === row.openEnd) {
      patches.push({
        start: row.start,
        end: row.end,
        bytes: encode(
          `${openMarkup(row, { r: String(rowNumber) }).slice(0, -2)}>${newCells.join('')}</${row.rawName}>`
        )
      });
    } else if (!row) {
      const rowName = data.prefix ? `${data.prefix}:row` : 'row';
      while (nextRowIndex < rows.length && rowNumbers[nextRowIndex]! < rowNumber) nextRowIndex++;
      insert(
        rows[nextRowIndex]?.start ?? data.closeStart,
        `<${rowName} r="${rowNumber}">${newCells.join('')}</${rowName}>`
      );
    }
  }
  // Materialize original implicit row identities when inserting rows before them.
  for (const [rowNumber, row] of indexedRows) {
    if (
      !attr(row, 'r') &&
      !(row.end === row.openEnd && rowNumber >= bounds.top && rowNumber <= bounds.bottom)
    )
      patches.push({
        start: row.start,
        end: row.openEnd,
        bytes: encode(openMarkup(row, { r: String(rowNumber) }))
      });
  }
  if (data.end === data.openEnd) {
    const markup = [...insertions.values()].flat().join('');
    return applyBytePatches(source, [
      {
        start: data.start,
        end: data.end,
        bytes: encode(`${openMarkup(data, {}).slice(0, -2)}>${markup}</${data.rawName}>`)
      }
    ]);
  }
  for (const [offset, markup] of insertions)
    patches.push({ start: offset, end: offset, bytes: encode(markup.join('')) });
  return applyBytePatches(
    source,
    patches.sort((a, b) => a.start - b.start || a.end - b.end)
  );
}

function patchRangeValues(
  source: Uint8Array,
  command: Extract<CellEdit, { type: 'setRangeValues' }>,
  parsed: ParsedSheet
): Uint8Array {
  const bounds = rangeBounds(command.range)!;
  if (
    !expansionSafe(parsed, {
      rowStart: bounds.top,
      columnStart: bounds.left,
      rowCount: bounds.bottom - bounds.top + 1,
      columnCount: bounds.right - bounds.left + 1
    })
  )
    throw new OfficeError(
      'unsupportedFeature',
      'Excel 本次编辑范围的单元格处理开销超过当前可用内存；请缩小本次范围，原文件未修改。'
    );
  for (const merge of parsed.mergedCells) {
    const current = rangeBounds(merge);
    if (!current)
      throw new OfficeError(
        'operationUnsupported',
        '现有合并区域的地址无效或超出 XLSX 行列坐标范围，原文件未修改。'
      );
    if (
      bounds.left <= current.right &&
      bounds.right >= current.left &&
      bounds.top <= current.bottom &&
      bounds.bottom >= current.top
    ) {
      // Clearing does not unmerge or introduce hidden values in covered cells.
      // Reject writes into merged ranges, but permit nulls so Delete drafts save.
      for (
        let row = Math.max(bounds.top, current.top);
        row <= Math.min(bounds.bottom, current.bottom);
        row++
      )
        for (
          let column = Math.max(bounds.left, current.left);
          column <= Math.min(bounds.right, current.right);
          column++
        )
          if (command.values[row - bounds.top]?.[column - bounds.left] !== null)
            throw new OfficeError('operationInvalid', 'Range overlaps an existing merged cell.');
    }
  }
  for (let row = bounds.top; row <= bounds.bottom; row += 1) {
    for (let column = bounds.left; column <= bounds.right; column += 1) {
      const value = command.values[row - bounds.top]?.[column - bounds.left];
      const replacingWithFormula =
        command.parseFormulas === true && typeof value === 'string' && value.startsWith('=');
      if (value !== null && !replacingWithFormula)
        refuseFormulaValue(parsed, cellName(row, column));
    }
  }
  const root = parseXml(source);
  const data = child(root, 'sheetData');
  if (!data) throw new OfficeError('operationUnsupported', 'Worksheet has no editable sheet data.');
  if (
    data.children.some((node) =>
      node.kind === 'element'
        ? node.ns !== SHEET || node.localName !== 'row'
        : node.kind !== 'text' || node.text.trim() !== ''
    )
  )
    throw new OfficeError('operationUnsupported', 'Worksheet data has unsupported content.');
  const decoder = new TextDecoder();
  const raw = (element: XmlElement): string =>
    decoder.decode(source.subarray(element.start, element.end));
  const valueMarkup = (
    row: number,
    column: number,
    value: string | number | boolean | null,
    style: string,
    prefix: string
  ): string => {
    const cell = cellName(row, column);
    const name = prefix ? `${prefix}:c` : 'c';
    const valueName = prefix ? `${prefix}:v` : 'v';
    const s = style === '' ? '' : ` s="${xmlAttribute(style)}"`;
    if (value === null) return `<${name} r="${cell}"${s}/>`;
    if (typeof value === 'boolean')
      return `<${name} r="${cell}"${s} t="b"><${valueName}>${value ? 1 : 0}</${valueName}></${name}>`;
    if (typeof value === 'number')
      return cellMarkup(
        { type: 'setTableCell', sheetId: command.sheetId, cell, number: value },
        style,
        prefix
      );
    if (command.parseFormulas && value.startsWith('='))
      return cellMarkup(
        { type: 'setCellFormula', sheetId: command.sheetId, cell, formula: value },
        style,
        prefix
      );
    return cellMarkup(
      { type: 'setTableCell', sheetId: command.sheetId, cell, value },
      style,
      prefix
    );
  };
  const rowMarkup = (rowNumber: number, existing?: XmlElement): string => {
    const prefix = existing?.prefix ?? data.prefix;
    const cellPrefix = existing?.prefix ?? data.prefix;
    const cells = existing ? directChildren(existing, SHEET, 'c') : [];
    if (
      existing &&
      existing.children.some((node) =>
        node.kind === 'element'
          ? node.ns !== SHEET || node.localName !== 'c'
          : node.kind !== 'text' || node.text.trim() !== ''
      )
    )
      throw new OfficeError('operationUnsupported', 'Worksheet row has unsupported content.');
    const result: string[] = [];
    let previousColumn = 0;
    let nextTarget = bounds.left;
    const writeTarget = (column: number, style = ''): void => {
      const value = command.values[rowNumber - bounds.top]![column - bounds.left]!;
      result.push(valueMarkup(rowNumber, column, value, style, cellPrefix));
    };
    for (const cell of cells) {
      const reference = attr(cell, 'r');
      const position = reference
        ? cellPosition(reference)
        : { row: rowNumber, column: previousColumn + 1 };
      if (!position || position.row !== rowNumber || position.column <= previousColumn)
        throw new OfficeError('packageInvalid', 'Worksheet cell reference is invalid.');
      previousColumn = position.column;
      while (nextTarget < position.column && nextTarget <= bounds.right) {
        writeTarget(nextTarget);
        nextTarget += 1;
      }
      if (position.column < bounds.left || position.column > bounds.right) {
        if (reference) result.push(raw(cell));
        else {
          const open = openMarkup(cell, { r: cellName(rowNumber, position.column) });
          result.push(
            cell.end === cell.openEnd
              ? open
              : open + decoder.decode(source.subarray(cell.openEnd, cell.end))
          );
        }
        continue;
      }
      if (
        cell.attrs.some((item) => !['r', 's', 't'].includes(item.localName)) ||
        cell.children.some((node) =>
          node.kind === 'element'
            ? node.ns !== SHEET || !['f', 'v', 'is'].includes(node.localName)
            : node.kind === 'other' || (node.kind === 'text' && node.text.trim() !== '')
        ) ||
        child(cell, 'f')?.attrs.length
      )
        throw new OfficeError('operationUnsupported', 'Range cell has unsupported metadata.');
      writeTarget(position.column, attr(cell, 's') ?? '');
      nextTarget = position.column + 1;
    }
    while (nextTarget <= bounds.right) {
      writeTarget(nextTarget);
      nextTarget += 1;
    }
    const name = existing?.rawName ?? (prefix ? `${prefix}:row` : 'row');
    const open = existing
      ? openMarkup(existing, { r: String(rowNumber) }).replace(/\/>$/, '>')
      : `<${name} r="${rowNumber}">`;
    return `${open}${result.join('')}</${name}>`;
  };
  const output: string[] = [];
  let previousRow = 0;
  let nextTarget = bounds.top;
  for (const row of directChildren(data, SHEET, 'row')) {
    const number = attr(row, 'r') === undefined ? previousRow + 1 : Number(attr(row, 'r'));
    if (!Number.isInteger(number) || number <= previousRow || number > 1_048_576)
      throw new OfficeError('packageInvalid', 'Worksheet row index is invalid.');
    previousRow = number;
    while (nextTarget < number && nextTarget <= bounds.bottom) {
      output.push(rowMarkup(nextTarget));
      nextTarget += 1;
    }
    if (number < bounds.top || number > bounds.bottom) {
      output.push(raw(row));
      continue;
    }
    output.push(rowMarkup(number, row));
    nextTarget = number + 1;
  }
  while (nextTarget <= bounds.bottom) {
    output.push(rowMarkup(nextTarget));
    nextTarget += 1;
  }
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  if (data.end === data.openEnd)
    return applyBytePatches(source, [
      {
        start: data.start,
        end: data.end,
        bytes: encode(`${openMarkup(data, {}).slice(0, -2)}>${output.join('')}</${data.rawName}>`)
      }
    ]);
  return applyBytePatches(source, [
    { start: data.openEnd, end: data.closeStart, bytes: encode(output.join('')) }
  ]);
}

function refreshFormulaCaches(
  source: Uint8Array,
  calculated: Map<string, CalculatedCell>
): Uint8Array {
  const root = parseXml(source);
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  walkElements(root, (element) => {
    if (element.ns !== SHEET || element.localName !== 'c') return;
    const formula = child(element, 'f');
    if (!formula) return;
    if (
      formula.attrs.some(
        (attribute) =>
          !(
            attribute.ns === '' &&
            ((attribute.localName === 't' && attribute.value === 'normal') ||
              (['ca', 'aca'].includes(attribute.localName) &&
                ['0', '1', 'false', 'true'].includes(attribute.value)))
          )
      )
    )
      throw new OfficeError(
        'operationUnsupported',
        'Shared or array formulas cannot be safely recalculated.'
      );
    const cache = child(element, 'v');
    const value = calculated.get((attr(element, 'r') ?? '').toUpperCase());
    if (value && attr(element, 't') !== value.type)
      patches.push({
        start: element.start,
        end: element.openEnd,
        bytes: new TextEncoder().encode(openMarkup(element, { t: value.type }))
      });
    if (cache)
      patches.push({
        start: cache.start,
        end: cache.end,
        bytes: new TextEncoder().encode(
          value === undefined
            ? `<${cache.rawName}/>`
            : `<${cache.rawName}>${escapeXmlText(value.rawValue)}</${cache.rawName}>`
        )
      });
    else if (value !== undefined) {
      const prefix = element.rawName.includes(':') ? `${element.rawName.split(':')[0]}:` : '';
      patches.push({
        start: element.closeStart,
        end: element.closeStart,
        bytes: new TextEncoder().encode(`<${prefix}v>${escapeXmlText(value.rawValue)}</${prefix}v>`)
      });
    }
  });
  return patches.length > 0 ? applyBytePatches(source, patches) : source;
}

function copyXlsxThemeParts(document: Uint8Array, themeBytes: Uint8Array): Uint8Array {
  const themePack = new OoxmlPackage(themeBytes);
  if (!themePack.has('xl/styles.xml'))
    throw new OfficeError('packageInvalid', 'Spreadsheet theme is missing styles.');
  const encoder = new TextEncoder();
  let next = new OoxmlPackage(document).replace('xl/styles.xml', themePack.part('xl/styles.xml'));
  const sheetPack = new OoxmlPackage(next);
  if (sheetPack.has('xl/worksheets/sheet1.xml')) {
    const sheet = new TextDecoder().decode(sheetPack.part('xl/worksheets/sheet1.xml'));
    if (sheet.includes('<c r="A1" t="inlineStr">'))
      next = sheetPack.replace(
        'xl/worksheets/sheet1.xml',
        encoder.encode(sheet.replace('<c r="A1" t="inlineStr">', '<c r="A1" s="1" t="inlineStr">'))
      );
  }
  if (!themePack.has('xl/theme/theme1.xml')) return next;
  const pack = new OoxmlPackage(next);
  const types = new TextDecoder().decode(pack.part('[Content_Types].xml'));
  const rels = new TextDecoder().decode(pack.part('xl/_rels/workbook.xml.rels'));
  const override = types.includes('/xl/theme/theme1.xml')
    ? ''
    : '<Override PartName="/xl/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>';
  const relationship = rels.includes('Id="rIdTheme"')
    ? ''
    : '<Relationship Id="rIdTheme" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>';
  return pack.replaceParts({
    'xl/theme/theme1.xml': themePack.part('xl/theme/theme1.xml'),
    '[Content_Types].xml': encoder.encode(types.replace('</Types>', `${override}</Types>`)),
    'xl/_rels/workbook.xml.rels': encoder.encode(
      rels.replace('</Relationships>', `${relationship}</Relationships>`)
    )
  });
}

function placeExcelTable(
  archive: OoxmlPackage,
  entry: SheetEntry,
  parsed: ParsedSheet,
  command: Extract<CellEdit, { type: 'setTable' }>
): Uint8Array {
  const bounds = rangeBounds(command.range)!;
  if (
    !expansionSafe(parsed, {
      rowStart: bounds.top,
      columnStart: bounds.left,
      rowCount: bounds.bottom - bounds.top + 1,
      columnCount: bounds.right - bounds.left + 1
    })
  )
    throw new OfficeError('unsupportedFeature', 'Sparse worksheet exceeds the safe edit range.');
  // Excel refuses a table whose range covers a merged cell: the merge and the
  // table's own merge semantics cannot coexist, and Excel offers to remove the
  // table on open. Reject it here instead of writing a package it will repair.
  for (const merge of parsed.mergedCells) {
    const merged = rangeBounds(merge);
    if (
      merged &&
      merged.left <= bounds.right &&
      merged.right >= bounds.left &&
      merged.top <= bounds.bottom &&
      merged.bottom >= bounds.top
    )
      throw new OfficeError(
        'operationInvalid',
        '所选区域包含合并单元格，不能创建表格。请先取消合并。'
      );
  }
  const sheetSource = archive.part(entry.part);
  const sheetRoot = parseXml(sheetSource);
  const tableParts = child(sheetRoot, 'tableParts');
  const relPart = `xl/worksheets/_rels/${posix.basename(entry.part)}.rels`;
  const relSource = archive.has(relPart) ? archive.part(relPart) : undefined;
  const relRoot = relSource ? parseXml(relSource) : undefined;
  if (relRoot && (relRoot.ns !== PACKAGE_REL || relRoot.localName !== 'Relationships'))
    throw new OfficeError('packageInvalid', 'Worksheet relationships root is invalid.');
  const relationships = relRoot ? directChildren(relRoot, PACKAGE_REL, 'Relationship') : [];
  for (const tablePart of tableParts ? directChildren(tableParts, SHEET, 'tablePart') : []) {
    const relation = relationships.find((item) => attr(item, 'Id') === attr(tablePart, 'id', REL));
    const target = relation && attr(relation, 'Target');
    if (
      !relation ||
      !target ||
      !attr(relation, 'Type')?.endsWith('/table') ||
      attr(relation, 'TargetMode') === 'External' ||
      /[\\:?#]/.test(target)
    )
      throw new OfficeError('packageInvalid', 'Existing table relationship is invalid.');
    const part = target.startsWith('/')
      ? target.slice(1)
      : posix.normalize(posix.join('xl/worksheets', target));
    if (!part.startsWith('xl/tables/') || !archive.has(part))
      throw new OfficeError('packageInvalid', 'Existing table part is invalid.');
    const existing = rangeBounds(attr(parseXml(archive.part(part)), 'ref') ?? '');
    if (!existing) throw new OfficeError('packageInvalid', 'Existing table range is invalid.');
    if (
      existing.left <= bounds.right &&
      existing.right >= bounds.left &&
      existing.top <= bounds.bottom &&
      existing.bottom >= bounds.top
    )
      throw new OfficeError('operationInvalid', '所选区域已经有表格，不能创建重叠表格。');
  }
  const existingFilter = child(sheetRoot, 'autoFilter');
  const filterBounds = existingFilter ? rangeBounds(attr(existingFilter, 'ref') ?? '') : null;
  const filterBottom = command.totalsRow ? bounds.bottom - 1 : bounds.bottom;
  const transferFilter = Boolean(
    filterBounds &&
    filterBounds.left === bounds.left &&
    filterBounds.right === bounds.right &&
    filterBounds.top === bounds.top &&
    filterBounds.bottom === filterBottom
  );
  if (existingFilter && !filterBounds)
    throw new OfficeError('operationUnsupported', '现有筛选范围无法识别，无法创建表格。');
  if (
    filterBounds &&
    !transferFilter &&
    filterBounds.left <= bounds.right &&
    filterBounds.right >= bounds.left &&
    filterBounds.top <= bounds.bottom &&
    filterBounds.bottom >= bounds.top
  )
    throw new OfficeError(
      'operationInvalid',
      '所选区域与现有筛选部分重叠。请选择完整筛选区域创建表格，或先关闭筛选。'
    );
  const usedNames = new Set<string>();
  const usedIds = new Set<number>();
  for (const part of archive.names().filter((name) => /^xl\/tables\/[^/]+\.xml$/.test(name))) {
    const root = parseXml(archive.part(part));
    if (root.ns !== SHEET || root.localName !== 'table')
      throw new OfficeError('packageInvalid', 'Existing table root is invalid.');
    const name = attr(root, 'displayName');
    if (name) usedNames.add(name);
    usedIds.add(Number(attr(root, 'id')));
  }
  let id = 1;
  while (archive.has(`xl/tables/table${id}.xml`) || usedIds.has(id)) id += 1;
  let relationId = `rIdTable${id}`;
  for (let suffix = 1; relationships.some((item) => attr(item, 'Id') === relationId); suffix++)
    relationId = `rIdTable${id}_${suffix}`;
  const styles = archive.has('xl/styles.xml')
    ? new TextDecoder().decode(archive.part('xl/styles.xml'))
    : '';
  const defined = [...styles.matchAll(/<tableStyle\b[^>]*\bname="([^"]+)"/g)].map(
    (match) => match[1] ?? ''
  );
  const builtin = /^TableStyle(?:Medium|Light|Dark)\d+$/;
  const style =
    command.styleName ?? (defined.includes('ThemeTable') ? 'ThemeTable' : 'TableStyleMedium2');
  if (!defined.includes(style) && !builtin.test(style))
    throw new OfficeError('operationInvalid', `表格样式 ${style} 不在这份工作簿里。`);
  const tableName = command.name ?? `表${id}`;
  if (usedNames.has(tableName)) throw new OfficeError('operationInvalid', '表格名称已经被使用。');
  const titles = new Set<string>();
  const columns: string[] = [];
  for (let column = bounds.left; column <= bounds.right; column += 1) {
    const cell = parsed.cells.find((item) => item.row === bounds.top && item.column === column);
    const raw = cell && cell.formula === '' ? cell.value.trim() : '';
    const title =
      raw !== '' && [...raw].length <= 64 && !raw.includes('"')
        ? raw
        : `列${column - bounds.left + 1}`;
    let unique = title;
    let suffix = 2;
    while (titles.has(unique)) {
      unique = `${title}${suffix}`;
      suffix += 1;
    }
    titles.add(unique);
    columns.push(unique);
  }
  const ref = `${cellName(bounds.top, bounds.left)}:${cellName(bounds.bottom, bounds.right)}`;
  const filterRef = `${cellName(bounds.top, bounds.left)}:${cellName(filterBottom, bounds.right)}`;
  // A matching worksheet filter becomes the table filter, retaining criteria
  // and sort state. Unrelated worksheet filters and their names stay untouched.
  const filterMarkup =
    transferFilter && existingFilter
      ? new TextDecoder().decode(sheetSource.slice(existingFilter.start, existingFilter.end))
      : `<autoFilter ref="${filterRef}"/>`;
  const namespaces = sheetRoot.attrs
    .filter((item) => item.rawName.startsWith('xmlns:'))
    .map((item) => ` ${item.rawName}="${xmlAttribute(item.value)}"`)
    .join('');
  const table =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<table xmlns="${SHEET}"${namespaces} id="${id}" name="${xmlAttribute(tableName)}" displayName="${xmlAttribute(tableName)}" ref="${ref}" headerRowCount="1" totalsRowCount="${command.totalsRow ? 1 : 0}">` +
    filterMarkup +
    `<tableColumns count="${columns.length}">` +
    columns
      .map((title, index) => `<tableColumn id="${index + 1}" name="${xmlAttribute(title)}"/>`)
      .join('') +
    `</tableColumns>` +
    `<tableStyleInfo name="${xmlAttribute(style)}" showFirstColumn="0" showLastColumn="0" showRowStripes="0" showColumnStripes="0"/>` +
    `</table>`;
  const unfiltered =
    transferFilter && existingFilter
      ? applyBytePatches(sheetSource, [
          { start: existingFilter.start, end: existingFilter.end, bytes: new Uint8Array() }
        ])
      : sheetSource;
  const container = child(parseXml(unfiltered), 'tableParts');
  const member = childMarkup(container?.prefix ?? '', 'tablePart', {
    'xmlns:r': REL,
    'r:id': relationId
  });
  const encode = (text: string) => new TextEncoder().encode(text);
  let marked: Uint8Array;
  if (container) {
    const count = directChildren(container, SHEET, 'tablePart').length + 1;
    const open = openMarkup(container, { count: String(count) });
    marked =
      container.end === container.openEnd
        ? applyBytePatches(unfiltered, [
            {
              start: container.start,
              end: container.end,
              bytes: encode(`${open.slice(0, -2)}>${member}</${container.rawName}>`)
            }
          ])
        : applyBytePatches(unfiltered, [
            { start: container.start, end: container.openEnd, bytes: encode(open) },
            { start: container.closeStart, end: container.closeStart, bytes: encode(member) }
          ]);
  } else
    marked = insertWorksheetChild(
      unfiltered,
      parseXml(unfiltered),
      'tableParts',
      `<tableParts xmlns="${SHEET}" count="1">${member}</tableParts>`
    );
  const relationship = childMarkup(relRoot?.prefix ?? '', 'Relationship', {
    Id: relationId,
    Type: `${REL}/table`,
    Target: `../tables/table${id}.xml`
  });
  const rels =
    relSource && relRoot
      ? relRoot.end === relRoot.openEnd
        ? applyBytePatches(relSource, [
            {
              start: relRoot.start,
              end: relRoot.end,
              bytes: encode(
                `${openMarkup(relRoot, {}).slice(0, -2)}>${relationship}</${relRoot.rawName}>`
              )
            }
          ])
        : applyBytePatches(relSource, [
            { start: relRoot.closeStart, end: relRoot.closeStart, bytes: encode(relationship) }
          ])
      : encode(
          `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PACKAGE_REL}">${relationship}</Relationships>`
        );
  const types = new TextDecoder().decode(archive.part('[Content_Types].xml'));
  const override = `<Override PartName="/xl/tables/table${id}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.table+xml"/>`;
  return archive.replaceParts({
    ...(transferFilter
      ? {
          'xl/workbook.xml': patchFilterName(
            archive.part('xl/workbook.xml'),
            workbookSheets(archive).findIndex((sheet) => sheet.id === entry.id),
            entry.name,
            bounds,
            false
          )
        }
      : {}),
    [entry.part]: marked,
    [relPart]: rels,
    [`xl/tables/table${id}.xml`]: new TextEncoder().encode(table),
    '[Content_Types].xml': new TextEncoder().encode(
      types.includes(`/xl/tables/table${id}.xml`)
        ? types
        : types.replace('</Types>', `${override}</Types>`)
    )
  });
}

/** Remove only the selected table package objects; cells and other tables survive. */
function removeExcelTable(archive: OoxmlPackage, entry: SheetEntry, name: string): Uint8Array {
  const sheetSource = archive.part(entry.part);
  const sheetRoot = parseXml(sheetSource);
  const group = child(sheetRoot, 'tableParts');
  const relPart = `xl/worksheets/_rels/${posix.basename(entry.part)}.rels`;
  if (!group || !archive.has(relPart))
    throw new OfficeError('targetMissing', '找不到要转换的表格。');
  const relSource = archive.part(relPart);
  const relations = directChildren(parseXml(relSource), PACKAGE_REL, 'Relationship');
  const members = directChildren(group, SHEET, 'tablePart');
  for (const member of members) {
    const relation = relations.find((item) => attr(item, 'Id') === attr(member, 'id', REL));
    const target = relation && attr(relation, 'Target');
    if (
      !relation ||
      !target ||
      !attr(relation, 'Type')?.endsWith('/table') ||
      attr(relation, 'TargetMode') === 'External'
    )
      continue;
    const part = target.startsWith('/')
      ? target.slice(1)
      : posix.normalize(posix.join('xl/worksheets', target));
    if (!part.startsWith('xl/tables/') || !archive.has(part)) continue;
    const root = parseXml(archive.part(part));
    if (attr(root, 'displayName') !== name) continue;
    // Structured-reference formulas need a formula rewrite before removing their table.
    for (const path of archive
      .names()
      .filter((item) => /^xl\/(worksheets\/[^/]+|workbook)\.xml$/.test(item))) {
      let referenced = false;
      walkElements(parseXml(archive.part(path)), (node) => {
        if (node.ns !== SHEET || !['f', 'definedName'].includes(node.localName)) return;
        const formula = text(node);
        if (
          formula.toLowerCase().includes(`${name.toLowerCase()}[`) ||
          (path === entry.part && formula.includes('['))
        )
          referenced = true;
      });
      if (referenced)
        throw new OfficeError('operationInvalid', '此表格被结构化公式引用，暂不能转换为普通区域。');
    }
    const empty = new Uint8Array();
    const sheet =
      members.length === 1
        ? applyBytePatches(sheetSource, [{ start: group.start, end: group.end, bytes: empty }])
        : applyBytePatches(sheetSource, [
            {
              start: group.start,
              end: group.openEnd,
              bytes: new TextEncoder().encode(
                openMarkup(group, { count: String(members.length - 1) })
              )
            },
            { start: member.start, end: member.end, bytes: empty }
          ]);
    const contentTypes = archive.part('[Content_Types].xml');
    const overrides = directChildren(parseXml(contentTypes), CONTENT_TYPES, 'Override');
    const updated = archive.replaceParts({
      [entry.part]: sheet,
      [relPart]: applyBytePatches(relSource, [
        { start: relation.start, end: relation.end, bytes: empty }
      ]),
      '[Content_Types].xml': applyBytePatches(
        contentTypes,
        overrides
          .filter((item) => attr(item, 'PartName') === `/${part}`)
          .map((item) => ({ start: item.start, end: item.end, bytes: empty }))
      )
    });
    return new OoxmlPackage(updated).removeParts([part]);
  }
  throw new OfficeError('targetMissing', '找不到要转换的表格。');
}

/**
 * Swap the visual style of an existing table. Only the tableStyleInfo name
 * changes; the range, columns and header stay as written, so this is a safe
 * cosmetic edit. The style must be a built-in TableStyle* name or one the
 * workbook already declares, matching what placeExcelTable accepts.
 */
function restyleExcelTable(
  archive: OoxmlPackage,
  entry: SheetEntry,
  command: Extract<CellEdit, { type: 'setTableStyle' }>
): Uint8Array {
  const relPart = `xl/worksheets/_rels/${posix.basename(entry.part)}.rels`;
  if (!archive.has(relPart)) throw new OfficeError('operationInvalid', '这张表还没有表格。');
  const rels = new TextDecoder().decode(archive.part(relPart));
  let part: string | undefined;
  for (const match of rels.matchAll(/Type="[^"]*\/table" Target="([^"]+)"/g)) {
    const candidate = match[1]!.startsWith('/')
      ? match[1]!.slice(1)
      : posix.normalize(posix.join('xl/worksheets', match[1]!));
    if (!archive.has(candidate)) continue;
    const xml = new TextDecoder().decode(archive.part(candidate));
    if (/displayName="([^"]*)"/.exec(xml)?.[1] === command.tableName) {
      part = candidate;
      break;
    }
  }
  if (!part) throw new OfficeError('targetMissing', `找不到表格 ${command.tableName}。`);
  const styles = archive.has('xl/styles.xml')
    ? new TextDecoder().decode(archive.part('xl/styles.xml'))
    : '';
  const declared = new Set(
    [...styles.matchAll(/<tableStyle\b[^>]*\bname="([^"]+)"/g)].map((match) => match[1] ?? '')
  );
  if (
    !declared.has(command.styleName) &&
    !/^TableStyle(?:Medium|Light|Dark)\d+$/.test(command.styleName)
  )
    throw new OfficeError('operationInvalid', `表格样式 ${command.styleName} 不在这份工作簿里。`);
  const source = archive.part(part);
  const root = parseXml(source);
  const styleInfo = child(root, 'tableStyleInfo');
  const encode = (value: string) => new TextEncoder().encode(value);
  // Patch only the opening tag so paired tags, flags and child content survive.
  // openMarkup also adds name when the existing element has no style assigned.
  const restyled = styleInfo
    ? applyBytePatches(source, [
        {
          start: styleInfo.start,
          end: styleInfo.openEnd,
          bytes: encode(openMarkup(styleInfo, { name: command.styleName }))
        }
      ])
    : applyBytePatches(source, [
        {
          start: root.closeStart,
          end: root.closeStart,
          bytes: encode(
            `<${root.prefix ? `${root.prefix}:` : ''}tableStyleInfo name="${xmlAttribute(command.styleName)}" showFirstColumn="0" showLastColumn="0" showRowStripes="0" showColumnStripes="0"/>`
          )
        }
      ]);
  return archive.replace(part, restyled);
}

function chartFormulaCells(
  formula: string
): Array<{ sheet: string; row: number; column: number }> | undefined {
  const match = /^'((?:[^']|'')*)'!(\$[A-Z]+\$\d+(?::\$[A-Z]+\$\d+)?)$/.exec(formula);
  if (!match) return undefined;
  const bounds = rangeBounds(match[2]!.replaceAll('$', ''));
  if (!bounds) return undefined;
  const sheet = match[1]!.replaceAll("''", "'");
  const cells = [];
  for (let row = bounds.top; row <= bounds.bottom; row += 1)
    for (let column = bounds.left; column <= bounds.right; column += 1)
      cells.push({ sheet, row, column });
  return cells;
}

function refreshExcelChartCaches(
  archive: OoxmlPackage,
  sheets: Array<{
    name: string;
    parsed: ParsedSheet;
    calculated: Map<string, CalculatedCell>;
  }>
): Record<string, Uint8Array> {
  const byName = new Map(sheets.map((sheet) => [sheet.name, sheet]));
  const replacements: Record<string, Uint8Array> = {};
  for (const name of archive.names()) {
    if (!name.startsWith('xl/charts/') || !name.endsWith('.xml')) continue;
    const xml = new TextDecoder().decode(archive.part(name));
    const next = xml.replace(
      /<c:f>([^<]+)<\/c:f><c:(numCache|strCache)>[\s\S]*?<\/c:\2>/g,
      (whole, formula: string, cache: string) => {
        const cells = chartFormulaCells(formula);
        if (!cells || cells.length === 0) return whole;
        const values = cells.map((cell) => {
          const sheet = byName.get(cell.sheet);
          if (!sheet) return '';
          const fresh = sheet.calculated.get(cellName(cell.row, cell.column).toUpperCase());
          if (fresh) return fresh.rawValue;
          return (
            sheet.parsed.cells.find((item) => item.row === cell.row && item.column === cell.column)
              ?.value ?? ''
          );
        });
        if (values.some((value) => value === '' && !byName.has(cells[0]!.sheet))) return whole;
        if (cache === 'numCache') {
          const numbers = values.map((value) =>
            value !== '' && Number.isFinite(Number(value)) ? value : '0'
          );
          return `<c:f>${formula}</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="${numbers.length}"/>${numbers.map((item, index) => `<c:pt idx="${index}"><c:v>${escapeXmlText(item)}</c:v></c:pt>`).join('')}</c:numCache>`;
        }
        return `<c:f>${formula}</c:f><c:strCache><c:ptCount val="${values.length}"/>${values.map((item, index) => `<c:pt idx="${index}"><c:v>${escapeXmlText(item)}</c:v></c:pt>`).join('')}</c:strCache>`;
      }
    );
    if (next !== xml) replacements[name] = new TextEncoder().encode(next);
  }
  return replacements;
}

function linkedSheetParts(
  archive: OoxmlPackage,
  entry: SheetEntry
): {
  tables: Array<{
    name: string;
    ref: string;
    style: string;
    headerRows: number;
    totalRows: number;
    rowStripes: boolean;
    columnStripes: boolean;
    firstColumn: boolean;
    lastColumn: boolean;
    styleRules: TableStyleRule[];
  }>;
  charts: Array<{
    name: string;
    style: string;
    title: string;
    values: string;
    part: string;
    chartId: string;
    offsetX: number;
    offsetY: number;
    row: number;
    column: number;
    svg: string;
  }>;
} {
  const relPart = `xl/worksheets/_rels/${posix.basename(entry.part)}.rels`;
  if (!archive.has(relPart)) return { tables: [], charts: [] };
  const rels = new TextDecoder().decode(archive.part(relPart));
  const resolve = (base: string, target: string) =>
    target.startsWith('/') ? target.slice(1) : posix.normalize(posix.join(base, target));
  const tables = [];
  const resolveTableStyle = tableStyleResolver(archive);
  for (const match of rels.matchAll(/Type="[^"]*\/table" Target="([^"]+)"/g)) {
    const part = resolve('xl/worksheets', match[1] ?? '');
    if (!archive.has(part)) continue;
    const xml = new TextDecoder().decode(archive.part(part));
    const root = parseXml(archive.part(part));
    const info = child(root, 'tableStyleInfo');
    const style = info ? (attr(info, 'name') ?? '') : '';
    const enabled = (name: string) =>
      Boolean(info && ['1', 'true'].includes(attr(info, name) ?? '0'));
    tables.push({
      name: /displayName="([^"]*)"/.exec(xml)?.[1] ?? '',
      ref: /<table\b[^>]*\bref="([^"]+)"/.exec(xml)?.[1] ?? '',
      style,
      headerRows: Number(attr(root, 'headerRowCount') ?? 1),
      totalRows: Number(attr(root, 'totalsRowCount') ?? 0),
      rowStripes: enabled('showRowStripes'),
      columnStripes: enabled('showColumnStripes'),
      firstColumn: enabled('showFirstColumn'),
      lastColumn: enabled('showLastColumn'),
      styleRules: resolveTableStyle(style)
    });
  }
  const charts = [];
  const drawing = /Type="[^"]*\/drawing" Target="([^"]+)"/.exec(rels);
  if (drawing?.[1]) {
    const drawingPart = resolve('xl/worksheets', drawing[1]);
    const drawingRels = `xl/drawings/_rels/${posix.basename(drawingPart)}.rels`;
    if (archive.has(drawingPart) && archive.has(drawingRels)) {
      const drawingXml = new TextDecoder().decode(archive.part(drawingPart));
      const drawingRelXml = new TextDecoder().decode(archive.part(drawingRels));
      for (const match of drawingRelXml.matchAll(
        /Id="([^"]+)" Type="[^"]*\/chart" Target="([^"]+)"/g
      )) {
        if (!drawingXml.includes(`r:id="${match[1]}"`)) continue;
        const part = resolve('xl/drawings', match[2] ?? '');
        if (!archive.has(part)) continue;
        const xml = new TextDecoder().decode(archive.part(part));
        const before = drawingXml.split(`r:id="${match[1] ?? ''}"`)[0] ?? '';
        const names = [...before.matchAll(/<xdr:cNvPr\b[^>]*\bname="([^"]+)"/g)];
        const anchor = before.slice(
          Math.max(
            before.lastIndexOf('<xdr:twoCellAnchor'),
            before.lastIndexOf('<xdr:oneCellAnchor')
          )
        );
        const from = /<xdr:from>([\s\S]*?)<\/xdr:from>/.exec(anchor)?.[1] ?? '';
        charts.push({
          chartId: match[1]!,
          offsetX: Number(/<xdr:colOff>(\d+)<\/xdr:colOff>/.exec(from)?.[1] ?? 0) / 9525,
          offsetY: Number(/<xdr:rowOff>(\d+)<\/xdr:rowOff>/.exec(from)?.[1] ?? 0) / 9525,
          row: Number(/<xdr:row>(\d+)<\/xdr:row>/.exec(from)?.[1] ?? 0) + 1,
          column: Number(/<xdr:col>(\d+)<\/xdr:col>/.exec(from)?.[1] ?? 0) + 1,
          svg: renderStoredChart(archive.part(part)),
          name: names.at(-1)?.[1] ?? '',
          style: /<c:style val="([^"]+)"/.exec(xml)?.[1] ?? '',
          title: /<a:t>([^<]*)<\/a:t>/.exec(xml)?.[1] ?? '',
          values: /<c:numRef><c:f>([^<]+)<\/c:f>/.exec(xml)?.[1] ?? '',
          part
        });
      }
    }
  }
  return { tables, charts };
}

function chartCacheDisagrees(
  xml: string,
  sheetName: string,
  parsed: ParsedSheet,
  calculated: Map<string, CalculatedCell>
): boolean {
  for (const match of xml.matchAll(
    /<c:numRef><c:f>([^<]+)<\/c:f><c:numCache>[\s\S]*?<\/c:numCache>/g
  )) {
    const cells = chartFormulaCells(match[1] ?? '');
    if (!cells || cells.some((cell) => cell.sheet !== sheetName)) continue;
    for (const point of match[0].matchAll(/<c:pt idx="(\d+)"><c:v>([^<]*)<\/c:v>/g)) {
      const cell = cells[Number(point[1])];
      if (!cell) return true;
      const fresh = calculated.get(cellName(cell.row, cell.column).toUpperCase());
      const current =
        fresh?.rawValue ??
        parsed.cells.find((item) => item.row === cell.row && item.column === cell.column)?.value ??
        '';
      const expected = current !== '' && Number.isFinite(Number(current)) ? current : '0';
      const cached = point[2] ?? '';
      const left = Number(cached);
      const right = Number(expected);
      if (Number.isFinite(left) && Number.isFinite(right)) {
        if (Math.abs(left - right) > 1e-6) return true;
      } else if (cached !== expected) return true;
    }
  }
  return false;
}

function absCell(row: number, column: number): string {
  const name = cellName(row, column);
  return `$${name.replace(/\d+$/, '')}$${row}`;
}

function sheetCellFormula(sheet: string, reference: string): string {
  return `'${sheet.replaceAll("'", "''")}'!${reference}`;
}

function excelChartStyle(archive: OoxmlPackage): number | undefined {
  if (!archive.has('xl/theme/theme1.xml')) return undefined;
  const xml = new TextDecoder().decode(archive.part('xl/theme/theme1.xml'));
  const name = /<a:theme\b[^>]*\bname="([^"]+)"/.exec(xml)?.[1];
  return name ? officeChartStyle(name) : undefined;
}

/** Remove only this drawing instance; retain package parts that may be shared. */
function deleteExcelChart(archive: OoxmlPackage, entry: SheetEntry, chartId: string): Uint8Array {
  if (!linkedSheetParts(archive, entry).charts.some((chart) => chart.chartId === chartId))
    throw new OfficeError('targetMissing', 'Chart not found on this worksheet.');
  const rels = new TextDecoder().decode(
    archive.part(`xl/worksheets/_rels/${posix.basename(entry.part)}.rels`)
  );
  const target = /Type="[^"]*\/drawing" Target="([^"]+)"/.exec(rels)![1]!;
  const part = target.startsWith('/')
    ? target.slice(1)
    : posix.normalize(posix.join('xl/worksheets', target));
  let found = false;
  const xml = new TextDecoder()
    .decode(archive.part(part))
    .replace(
      /<xdr:(twoCellAnchor|oneCellAnchor|absoluteAnchor)\b[^>]*>[\s\S]*?<\/xdr:\1>/g,
      (anchor) => {
        if (!anchor.includes(`r:id="${chartId}"`)) return anchor;
        found = true;
        return '';
      }
    );
  if (!found) throw new OfficeError('operationUnsupported', 'Chart anchor cannot be deleted.');
  // Remove the relationship only when no remaining drawing object uses it.
  const replacements: Record<string, Uint8Array> = { [part]: new TextEncoder().encode(xml) };
  if (!xml.includes(`r:id="${chartId}"`)) {
    const relPart = `xl/drawings/_rels/${posix.basename(part)}.rels`;
    const relationships = new TextDecoder().decode(archive.part(relPart));
    replacements[relPart] = new TextEncoder().encode(
      relationships.replace(/<Relationship\b[^>]*\/>/g, (relationship) =>
        relationship.includes(`Id="${chartId}"`) ? '' : relationship
      )
    );
  }
  return archive.replaceParts(replacements);
}

/** Move the drawing markers, preserving chart data, relationships and dimensions. */
function moveExcelChart(
  archive: OoxmlPackage,
  entry: SheetEntry,
  command: Extract<CellEdit, { type: 'moveChart' }>
): Uint8Array {
  if (!linkedSheetParts(archive, entry).charts.some((chart) => chart.chartId === command.chartId))
    throw new OfficeError('targetMissing', 'Chart not found on this worksheet.');
  const relationships = new TextDecoder().decode(
    archive.part(`xl/worksheets/_rels/${posix.basename(entry.part)}.rels`)
  );
  const target = /Type="[^"]*\/drawing" Target="([^"]+)"/.exec(relationships)![1]!;
  const drawingPart = target.startsWith('/')
    ? target.slice(1)
    : posix.normalize(posix.join('xl/worksheets', target));
  const drawing = new TextDecoder().decode(archive.part(drawingPart));
  const root = parseXml(archive.part(entry.part));
  const defaults = child(root, 'sheetFormatPr');
  const defaultColumn = Number(attr(defaults ?? root, 'defaultColWidth') ?? 8.43);
  const defaultRow = Number(attr(defaults ?? root, 'defaultRowHeight') ?? 15);
  const columns = columnRanges(root).ranges;
  const heights = new Map<number, number>();
  let implicitRow = 0;
  for (const row of directChildren(child(root, 'sheetData') ?? root, SHEET, 'row')) {
    implicitRow = Number(attr(row, 'r') ?? implicitRow + 1);
    heights.set(implicitRow, Number(attr(row, 'ht') ?? defaultRow));
  }
  const size = (axis: 'col' | 'row', index: number) => {
    const column =
      axis === 'col'
        ? columns.find((range) => index + 1 >= range.min && index + 1 <= range.max)
        : undefined;
    const pixels =
      axis === 'col'
        ? Math.max(
            40,
            Number(column ? (attr(column.element, 'width') ?? defaultColumn) : defaultColumn) * 7 +
              5
          )
        : Math.max(1, ((heights.get(index + 1) ?? defaultRow) * 4) / 3);
    if (!Number.isFinite(pixels) || pixels <= 0)
      throw new OfficeError('packageInvalid', 'Worksheet dimensions are invalid.');
    return Math.round(pixels * 9525);
  };
  const shift = (xml: string, axis: 'col' | 'row', delta: number) => {
    let index = Number(new RegExp(`<xdr:${axis}>(\\d+)</xdr:${axis}>`).exec(xml)?.[1] ?? 0);
    let offset =
      Number(new RegExp(`<xdr:${axis}Off>(\\d+)</xdr:${axis}Off>`).exec(xml)?.[1] ?? 0) + delta;
    const limit = axis === 'col' ? 16384 : 1048576;
    if (
      !Number.isSafeInteger(index) ||
      index < 0 ||
      index >= limit ||
      !Number.isSafeInteger(offset)
    )
      throw new OfficeError('packageInvalid', 'Chart anchor is invalid.');
    while (offset < 0 && index > 0) offset += size(axis, --index);
    if (offset < 0) {
      delta -= offset;
      offset = 0;
    }
    while (offset >= size(axis, index)) {
      offset -= size(axis, index++);
      if (index >= limit)
        throw new OfficeError('operationInvalid', 'Chart exceeds the worksheet boundary.');
    }
    return {
      delta,
      xml: xml
        .replace(
          new RegExp(`<xdr:${axis}>\\d+</xdr:${axis}>`),
          `<xdr:${axis}>${index}</xdr:${axis}>`
        )
        .replace(
          new RegExp(`<xdr:${axis}Off>\\d+</xdr:${axis}Off>`),
          `<xdr:${axis}Off>${offset}</xdr:${axis}Off>`
        )
    };
  };
  let found = false;
  const updated = drawing.replace(
    /<xdr:(twoCellAnchor|oneCellAnchor)\b[^>]*>[\s\S]*?<\/xdr:\1>/g,
    (anchor) => {
      if (!anchor.includes(`r:id="${command.chartId}"`)) return anchor;
      found = true;
      let dx = Math.sign(command.deltaX) * Math.round(Math.abs(command.deltaX) * 9525),
        dy = Math.sign(command.deltaY) * Math.round(Math.abs(command.deltaY) * 9525);
      return anchor.replace(/<xdr:(from|to)>[\s\S]*?<\/xdr:\1>/g, (marker, kind: string) => {
        const horizontal = shift(marker, 'col', dx);
        const vertical = shift(horizontal.xml, 'row', dy);
        if (kind === 'from') {
          dx = horizontal.delta;
          dy = vertical.delta;
        }
        return vertical.xml;
      });
    }
  );
  if (!found) throw new OfficeError('operationUnsupported', 'Chart anchor cannot be moved.');
  return archive.replace(drawingPart, new TextEncoder().encode(updated));
}

function placeExcelChart(
  archive: OoxmlPackage,
  entry: SheetEntry,
  parsed: ParsedSheet,
  command: Extract<CellEdit, { type: 'insertChart' }>
): Uint8Array {
  const bounds = rangeBounds(command.range)!;
  if (
    !expansionSafe(parsed, {
      rowStart: bounds.top,
      columnStart: bounds.left,
      rowCount: bounds.bottom - bounds.top + 1,
      columnCount: bounds.right - bounds.left + 1
    })
  )
    throw new OfficeError('unsupportedFeature', 'Sparse worksheet exceeds the safe edit range.');
  const kind = command.chartType ?? 'column';
  let id = 1;
  while (archive.has(`xl/charts/chart${id}.xml`)) id += 1;
  const cellAt = (row: number, column: number) =>
    parsed.cells.find((item) => item.row === row && item.column === column);
  const categories = [];
  for (let row = bounds.top + 1; row <= bounds.bottom; row += 1)
    categories.push(cellAt(row, bounds.left)?.value ?? '');
  const accents = ['accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6'];
  const series = [];
  for (let column = bounds.left + 1; column <= bounds.right; column += 1) {
    const index = column - bounds.left - 1;
    const values = [];
    for (let row = bounds.top + 1; row <= bounds.bottom; row += 1) {
      const raw = cellAt(row, column)?.value ?? '0';
      values.push(Number.isFinite(Number(raw)) ? raw : '0');
    }
    const nameRef = sheetCellFormula(entry.name, absCell(bounds.top, column));
    const valueRef = sheetCellFormula(
      entry.name,
      `${absCell(bounds.top + 1, column)}:${absCell(bounds.bottom, column)}`
    );
    const catRef = sheetCellFormula(
      entry.name,
      `${absCell(bounds.top + 1, bounds.left)}:${absCell(bounds.bottom, bounds.left)}`
    );
    const points =
      kind === 'pie'
        ? categories
            .map(
              (_, point) =>
                `<c:dPt><c:idx val="${point}"/><c:spPr><a:solidFill><a:schemeClr val="${accents[point % accents.length]}"/></a:solidFill></c:spPr></c:dPt>`
            )
            .join('')
        : '';
    series.push(
      `<c:ser><c:idx val="${index}"/><c:order val="${index}"/>` +
        `<c:tx><c:strRef><c:f>${nameRef}</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>${escapeXmlText(cellAt(bounds.top, column)?.value ?? '')}</c:v></c:pt></c:strCache></c:strRef></c:tx>` +
        `<c:spPr><a:solidFill><a:schemeClr val="${accents[index % accents.length]}"/></a:solidFill></c:spPr>${points}` +
        `<c:cat><c:strRef><c:f>${catRef}</c:f><c:strCache><c:ptCount val="${categories.length}"/>${categories.map((item, point) => `<c:pt idx="${point}"><c:v>${escapeXmlText(item)}</c:v></c:pt>`).join('')}</c:strCache></c:strRef></c:cat>` +
        `<c:val><c:numRef><c:f>${valueRef}</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="${values.length}"/>${values.map((item, point) => `<c:pt idx="${point}"><c:v>${escapeXmlText(item)}</c:v></c:pt>`).join('')}</c:numCache></c:numRef></c:val></c:ser>`
    );
  }
  const axis = kind === 'pie' ? '' : '<c:axId val="184422312"/><c:axId val="184424376"/>';
  const body = series.join('');
  const plot =
    kind === 'column' || kind === 'bar'
      ? `<c:barChart><c:barDir val="${kind === 'column' ? 'col' : 'bar'}"/><c:grouping val="clustered"/><c:varyColors val="0"/>${body}<c:gapWidth val="90"/>${axis}</c:barChart>`
      : kind === 'line'
        ? `<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>${body}<c:marker val="1"/>${axis}</c:lineChart>`
        : `<c:pieChart><c:varyColors val="1"/>${body}<c:firstSliceAng val="270"/></c:pieChart>`;
  const axes =
    kind === 'pie'
      ? ''
      : '<c:catAx><c:axId val="184422312"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:tickLblPos val="nextTo"/><c:crossAx val="184424376"/><c:crosses val="autoZero"/><c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/></c:catAx><c:valAx><c:axId val="184424376"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:numFmt formatCode="General" sourceLinked="1"/><c:tickLblPos val="nextTo"/><c:crossAx val="184422312"/><c:crosses val="autoZero"/><c:crossBetween val="between"/></c:valAx>';
  const title = command.title
    ? `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr/></a:pPr><a:r><a:rPr lang="zh-CN" sz="1400"><a:solidFill><a:schemeClr val="dk1"/></a:solidFill></a:rPr><a:t>${escapeXmlText(command.title)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>`
    : '';
  const chart =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${REL}">` +
    `<c:roundedCorners val="0"/><c:style val="${excelChartStyle(archive) ?? 10}"/><c:chart>${title}<c:autoTitleDeleted val="${command.title ? 0 : 1}"/>` +
    `<c:plotArea><c:layout/>${plot}${axes}<c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr></c:plotArea><c:plotVisOnly val="1"/></c:chart><c:spPr><a:solidFill><a:schemeClr val="lt2"/></a:solidFill><a:ln><a:noFill/></a:ln></c:spPr><c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr><a:solidFill><a:schemeClr val="dk1"/></a:solidFill></a:defRPr></a:pPr><a:endParaRPr lang="zh-CN"/></a:p></c:txPr></c:chartSpace>`;
  const anchor =
    `<xdr:twoCellAnchor><xdr:from><xdr:col>${bounds.right}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${bounds.top - 1}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>` +
    `<xdr:to><xdr:col>${bounds.right + 6}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${bounds.top + 11}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>` +
    `<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${9100 + id}" name="Chart ${id}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>` +
    `<xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>` +
    `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">` +
    `<c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="${REL}" r:id="rIdChart${id}"/>` +
    `</a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor>`;
  const sheetRels = `xl/worksheets/_rels/${posix.basename(entry.part)}.rels`;
  const sheetRelXml = archive.has(sheetRels)
    ? new TextDecoder().decode(archive.part(sheetRels))
    : '';
  const existing = /Type="[^"]*\/drawing" Target="([^"]+)"/.exec(sheetRelXml);
  const encoder = new TextEncoder();
  const chartPart = `xl/charts/chart${id}.xml`;
  const chartRel = `<Relationship Id="rIdChart${id}" Type="${REL}/chart" Target="../charts/chart${id}.xml"/>`;
  let drawingPart: string;
  let drawingXml: string;
  let drawingRels: string;
  const replacements: Record<string, Uint8Array> = {
    [chartPart]: encoder.encode(chart)
  };
  if (existing?.[1]) {
    const target = existing[1];
    drawingPart = target.startsWith('/')
      ? target.slice(1)
      : posix.normalize(posix.join('xl/worksheets', target));
    drawingXml = new TextDecoder()
      .decode(archive.part(drawingPart))
      .replace('</xdr:wsDr>', `${anchor}</xdr:wsDr>`);
    const relsName = `xl/drawings/_rels/${posix.basename(drawingPart)}.rels`;
    drawingRels = archive.has(relsName)
      ? new TextDecoder()
          .decode(archive.part(relsName))
          .replace('</Relationships>', `${chartRel}</Relationships>`)
      : `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PACKAGE_REL}">${chartRel}</Relationships>`;
    replacements[relsName] = encoder.encode(drawingRels);
    replacements[drawingPart] = encoder.encode(drawingXml);
  } else {
    let drawingIndex = 1;
    while (archive.has(`xl/drawings/drawing${drawingIndex}.xml`)) drawingIndex += 1;
    drawingPart = `xl/drawings/drawing${drawingIndex}.xml`;
    drawingXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${REL}">` +
      anchor +
      `</xdr:wsDr>`;
    const relsName = `xl/drawings/_rels/${posix.basename(drawingPart)}.rels`;
    const sheetRelationship = `<Relationship Id="rIdChartDrawing" Type="${REL}/drawing" Target="../drawings/drawing${drawingIndex}.xml"/>`;
    const nextSheetRels = sheetRelXml
      ? sheetRelXml.replace('</Relationships>', `${sheetRelationship}</Relationships>`)
      : `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PACKAGE_REL}">${sheetRelationship}</Relationships>`;
    const sheetRoot = parseXml(archive.part(entry.part));
    replacements[entry.part] = insertWorksheetChild(
      archive.part(entry.part),
      sheetRoot,
      'drawing',
      `<drawing xmlns:r="${REL}" r:id="rIdChartDrawing"/>`
    );
    replacements[sheetRels] = encoder.encode(nextSheetRels);
    replacements[drawingPart] = encoder.encode(drawingXml);
    replacements[relsName] = encoder.encode(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PACKAGE_REL}">${chartRel}</Relationships>`
    );
  }
  const types = new TextDecoder().decode(archive.part('[Content_Types].xml'));
  let nextTypes = types.includes(`/${chartPart}`)
    ? types
    : types.replace(
        '</Types>',
        `<Override PartName="/${chartPart}" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/></Types>`
      );
  if (!nextTypes.includes(`/${drawingPart}`))
    nextTypes = nextTypes.replace(
      '</Types>',
      `<Override PartName="/${drawingPart}" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/></Types>`
    );
  replacements['[Content_Types].xml'] = encoder.encode(nextTypes);
  return archive.replaceParts(replacements);
}

const XLSX_COMMAND_SCHEMAS: Record<string, Record<string, unknown>> = {
  setTableCell: {
    type: 'object',
    required: ['type', 'sheetId', 'cell'],
    additionalProperties: false,
    description:
      'Write one cell. Supply value or number, not both. A formula belongs in setCellFormula. Refuses a cell outside a named range called 输入.',
    properties: {
      type: { const: 'setTableCell' },
      sheetId: { type: 'string' },
      cell: { type: 'string' },
      value: { type: 'string' },
      number: { type: 'number' }
    }
  },
  setCellFormula: {
    type: 'object',
    required: ['type', 'sheetId', 'cell', 'formula'],
    additionalProperties: false,
    description: 'Set one formula. The leading equals sign is optional. Recalculates the workbook.',
    properties: {
      type: { const: 'setCellFormula' },
      sheetId: { type: 'string' },
      cell: { type: 'string' },
      formula: { type: 'string' }
    }
  },
  setCellStyle: {
    type: 'object',
    required: ['type', 'sheetId', 'cell'],
    additionalProperties: false,
    description:
      'Style one cell. styleName is exclusive: 样式名不能和其它样式项一起写。 Unknown names throw 样式 ${name} 不在这份工作簿里。 Theme workbooks include Header, Total, 数字, 百分比 and 日期.',
    properties: {
      type: { const: 'setCellStyle' },
      sheetId: { type: 'string' },
      cell: { type: 'string' },
      styleName: { type: 'string' },
      bold: { type: 'boolean' },
      fontSizePt: { type: 'number' },
      fontName: { type: 'string' },
      textColor: { type: 'string' },
      fillColor: { type: 'string' },
      align: { type: 'string' },
      vertical: { type: 'string' },
      textRotation: { type: 'number' },
      border: { type: 'string' },
      numberFormat: { type: 'string' }
    }
  },
  setRangeStyle: {
    type: 'object',
    required: ['type', 'sheetId', 'range', 'style'],
    additionalProperties: false,
    description:
      'Style every cell in a range. The style object follows setCellStyle, including exclusive styleName.',
    properties: {
      type: { const: 'setRangeStyle' },
      sheetId: { type: 'string' },
      range: { type: 'string' },
      style: { type: 'object' }
    }
  },
  setRangeValues: {
    type: 'object',
    required: ['type', 'sheetId', 'range', 'values'],
    additionalProperties: false,
    description:
      'Write a rectangular block. values[row][column] is a string, number, boolean or null. parseFormulas treats a leading equals sign as a formula.',
    properties: {
      type: { const: 'setRangeValues' },
      sheetId: { type: 'string' },
      range: { type: 'string' },
      values: { type: 'array' },
      parseFormulas: { type: 'boolean' }
    }
  },
  setColumnWidth: {
    type: 'object',
    required: ['type', 'sheetId', 'column', 'width'],
    additionalProperties: false,
    description:
      'Set the width of one column or a contiguous column range A:C. width is in Excel character units (0–255); 8.43 restores the default width.',
    properties: {
      type: { const: 'setColumnWidth' },
      sheetId: { type: 'string' },
      column: { type: 'string' },
      width: { type: 'number' }
    }
  },
  setColumnHidden: {
    type: 'object',
    required: ['type', 'sheetId', 'column', 'hidden'],
    additionalProperties: false,
    description:
      'Hide or show one column or a contiguous column range A:C. hidden=false restores the columns without changing their width.',
    properties: {
      type: { const: 'setColumnHidden' },
      sheetId: { type: 'string' },
      column: { type: 'string' },
      hidden: { type: 'boolean' }
    }
  },
  setRowHidden: {
    type: 'object',
    required: ['type', 'sheetId', 'row', 'hidden'],
    additionalProperties: false,
    description:
      'Show or hide one row or a contiguous run, using row "3" or "3:7". Other row attributes (height, style) are preserved, and hidden rows keep their cell values.',
    properties: {
      type: { const: 'setRowHidden' },
      sheetId: { type: 'string' },
      row: { type: 'string' },
      hidden: { type: 'boolean' }
    }
  },
  duplicateSheet: {
    type: 'object',
    required: ['type', 'sheetId'],
    additionalProperties: false,
    description: 'Copy the worksheet and its sheet-local names beside the original.',
    properties: {
      type: { const: 'duplicateSheet' },
      sheetId: { type: 'string' },
      name: { type: 'string' }
    }
  },
  setSheetVisibility: {
    type: 'object',
    required: ['type', 'sheetId', 'visibility'],
    additionalProperties: false,
    description: 'Hide or restore a worksheet while keeping at least one visible worksheet.',
    properties: {
      type: { const: 'setSheetVisibility' },
      sheetId: { type: 'string' },
      visibility: { type: 'string', enum: ['visible', 'hidden'] }
    }
  },
  setTable: {
    type: 'object',
    required: ['type', 'sheetId', 'range'],
    additionalProperties: false,
    description:
      'Turn a range into an Excel table. Multiple non-overlapping tables may share a sheet. At least two rows, or three when totalsRow is true. The first row becomes column names. A matching worksheet filter moves into the table with its criteria; non-overlapping worksheet filters remain unchanged. Partially overlapping filters are rejected. Default style is ThemeTable when the workbook defines it, otherwise TableStyleMedium2. Errors: 所选区域已经有表格，不能创建重叠表格。 所选区域与现有筛选部分重叠。 表格名称已经被使用。 表格样式 ${name} 不在这份工作簿里。',
    properties: {
      type: { const: 'setTable' },
      sheetId: { type: 'string' },
      range: { type: 'string' },
      name: { type: 'string' },
      styleName: { type: 'string' },
      totalsRow: { type: 'boolean' }
    }
  },
  deleteChart: {
    type: 'object',
    required: ['type', 'sheetId', 'chartId'],
    additionalProperties: false,
    description:
      'Delete the selected chart drawing from this worksheet. chartId comes from inspection.',
    properties: {
      type: { const: 'deleteChart' },
      sheetId: { type: 'string' },
      chartId: { type: 'string' }
    }
  },
  moveChart: {
    type: 'object',
    required: ['type', 'sheetId', 'chartId', 'deltaX', 'deltaY'],
    additionalProperties: false,
    description:
      'Move an existing chart by worksheet pixels. chartId comes from the inspected sheet. Negative movement is clamped at the worksheet origin.',
    properties: {
      type: { const: 'moveChart' },
      sheetId: { type: 'string' },
      chartId: { type: 'string' },
      deltaX: { type: 'number', minimum: -1000000, maximum: 1000000 },
      deltaY: { type: 'number', minimum: -1000000, maximum: 1000000 }
    }
  },
  removeTable: {
    type: 'object',
    required: ['type', 'sheetId', 'tableName'],
    additionalProperties: false,
    description:
      'Convert a table to an ordinary range, preserving cell contents and direct formatting.',
    properties: {
      type: { const: 'removeTable' },
      sheetId: { type: 'string' },
      tableName: { type: 'string' }
    }
  },
  setTableStyle: {
    type: 'object',
    required: ['type', 'sheetId', 'tableName', 'styleName'],
    additionalProperties: false,
    description:
      'Swap the visual style of an existing table without touching its range or columns. styleName is a built-in TableStyleMedium*/Light*/Dark* name or one the workbook declares. Errors: 这张表还没有表格。 找不到表格 ${name}。 表格样式 ${name} 不在这份工作簿里。',
    properties: {
      type: { const: 'setTableStyle' },
      sheetId: { type: 'string' },
      tableName: { type: 'string' },
      styleName: { type: 'string' }
    }
  },
  setSheetTabColor: {
    type: 'object',
    required: ['type', 'sheetId'],
    additionalProperties: false,
    description:
      'Color a worksheet tab, or clear it by omitting color. The fill is written to sheetPr/tabColor, where Excel reads it. Errors: Spreadsheet tab color is invalid.',
    properties: {
      type: { const: 'setSheetTabColor' },
      sheetId: { type: 'string' },
      color: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' }
    }
  },
  insertChart: {
    type: 'object',
    required: ['type', 'sheetId', 'range'],
    additionalProperties: false,
    description:
      'Chart a range on the same sheet. The range is at least 2 by 2: header row, category column, one data row. chartType is column, bar, line or pie; the default is column. Pie allows one series. Series colors use the theme accents. Do not supply geometry. A stale chart cache is reported as calculationMismatch.',
    properties: {
      type: { const: 'insertChart' },
      sheetId: { type: 'string' },
      range: { type: 'string' },
      chartType: { type: 'string', enum: ['column', 'bar', 'line', 'pie'] },
      title: { type: 'string' }
    }
  },
  moveSheet: {
    type: 'object',
    required: ['type', 'sheetId', 'toIndex'],
    additionalProperties: false,
    description:
      'Move one worksheet to another position in the tab order. toIndex is the zero-based target position after the move (0 is the first tab); it must be less than the worksheet count. Cells, references and names keep working because only the tab order changes.',
    properties: {
      type: { const: 'moveSheet' },
      sheetId: { type: 'string' },
      toIndex: { type: 'integer', minimum: 0 }
    }
  }
};

export class XlsxFormatEngine {
  capabilities(): Record<string, unknown> {
    return {
      format: 'xlsx',
      protocolVersion: 'office.commands.v1',
      available: true,
      commands: [
        'setTableCell',
        'setCellFormula',
        'setCellStyle',
        'setRangeStyle',
        'setRangeValues',
        'setColumnWidth',
        'setColumnHidden',
        'setRowHidden',
        'setRowHeight',
        'mergeCells',
        'unmergeCells',
        'setAutoFilter',
        'setTable',
        'setTableStyle',
        'removeTable',
        'insertChart',
        'moveChart',
        'deleteChart',
        'freezePanes',
        'addSheet',
        'renameSheet',
        'deleteSheet',
        'moveSheet',
        'duplicateSheet',
        'setSheetVisibility',
        'setSheetTabColor'
      ],
      commandSchemas: XLSX_COMMAND_SCHEMAS
    };
  }

  inspect(content: Uint8Array, rawTarget?: unknown): XlsxResult {
    const target = parseTarget(rawTarget);
    const archive = new OoxmlPackage(content);
    const catalog = workbookSheets(archive);
    const strings = sharedStrings(archive);
    const styles = styleViews(archive);
    const workbook = parseXml(archive.part('xl/workbook.xml'));
    const inputArea = namedInputArea(workbook);
    const workbookProperties = child(workbook, 'workbookPr');
    const date1904 = Boolean(
      workbookProperties && ['1', 'true'].includes(attr(workbookProperties, 'date1904') ?? '')
    );
    const safety = workbookSafety(archive);
    const window = windowFor(target);
    if (target && !catalog.some((sheet) => sheet.id === target.sheetId))
      throw new OfficeError('targetMissing', 'Worksheet not found.');
    const sheets: Record<string, unknown>[] = [];
    let rows = 0;
    let protectedWorkbook = safety.protected;
    for (const entry of catalog) {
      const parsed = sheetData(archive, entry, strings);
      rows += parsed.rowCount;
      protectedWorkbook ||= parsed.protected;
      const view: Record<string, unknown> = {
        sheetId: entry.id,
        name: entry.name,
        rowCount: parsed.rowCount,
        columnCount: parsed.columnCount,
        cells: [],
        truncated: true,
        ...(entry.visibility === 'visible' ? {} : { visibility: entry.visibility, hidden: true })
      };
      const blocksCells =
        safety.protected ||
        parsed.protected ||
        archive.has('xl/calcChain.xml') ||
        archive
          .names()
          .some((name) => name.startsWith('xl/pivot') || name.startsWith('xl/externalLinks/'));
      view['editable'] = !blocksCells;
      if (blocksCells)
        view['readOnlyCode'] = parsed.protected
          ? 'protected_worksheet'
          : safety.protected
            ? 'protected_workbook'
            : 'structured_workbook';
      const linked = linkedSheetParts(archive, entry);
      if (linked.tables.length > 0) view['tables'] = linked.tables;
      if (linked.charts.length > 0) {
        const calculated = calculatedSheetValues(
          parsed,
          parsed.cells.filter((cell) => cell.formula)
        );
        view['charts'] = linked.charts.map((chart) => {
          const { part, ...rest } = chart;
          const xml = new TextDecoder().decode(archive.part(part));
          return chartCacheDisagrees(xml, entry.name, parsed, calculated)
            ? { ...rest, calculationMismatch: true }
            : rest;
        });
      }
      if (!target || entry.id === target.sheetId) {
        if (!target && !expansionSafe(parsed, window)) {
          view.editable = false;
          view.readOnlyCode = 'sparse_range_exceeded';
        }
        if (target && !expansionSafe(parsed, window)) {
          throw new OfficeError(
            'unsupportedFeature',
            'Excel 请求窗口的单元格处理开销超过当前可用内存；请缩小本次范围，原文件未修改。'
          );
        } else {
          const visibleCells = target
            ? parsed.cells.filter(
                (cell) =>
                  cell.row >= window.rowStart &&
                  cell.row < window.rowStart + window.rowCount &&
                  cell.column >= window.columnStart &&
                  cell.column < window.columnStart + window.columnCount
              )
            : parsed.cells;
          if (inputArea?.sheet === entry.name)
            view['inputCells'] = visibleCells
              .filter((cell) => !cell.formula && inInputArea(cell, inputArea.bounds))
              .map((cell) => cell.cell);
          const calculated = calculatedSheetValues(parsed, visibleCells);
          view['cells'] = visibleCells.map((cell) => ({
            cell: cell.cell,
            value: calculated.get(cell.cell)?.value ?? cell.value,
            displayValue: displaySheetValue(
              (calculated.get(cell.cell)?.type === 'n' || (!cell.formula && cell.type === 'n')
                ? (styles[cell.style]?.numberFormat ?? styles[cell.style]?.numberFormatId)
                : undefined) as string | number | undefined,
              calculated.get(cell.cell)?.value ?? cell.value,
              date1904
            ),
            rawValue: cell.rawValue,
            sourceValue: cell.formula
              ? (calculated.get(cell.cell)?.value ?? cell.value)
              : cell.value,
            valueType: calculated.get(cell.cell)?.type ?? cell.type,
            formula: cell.formula,
            calculation: cell.formula
              ? calculated.has(cell.cell)
                ? 'calculated'
                : 'deferred'
              : '',
            ...(cell.formula && !calculated.has(cell.cell)
              ? { calculationReason: calculated.deferred.get(cell.cell) ?? '公式依赖尚未计算。' }
              : {}),
            ...(cachedDisagrees(cell, calculated.get(cell.cell))
              ? { calculationMismatch: true }
              : {}),
            format: styles[cell.style] ?? {}
          }));
          // The default inspect also covers the empty cells in the initial
          // viewport; used dimensions alone make small sheets look incomplete.
          // Sizes and hidden state are read over exactly the bounds it declares,
          // so the client never reuses this view for rows it did not read.
          const bounds = target
            ? window
            : {
                rowStart: 1,
                columnStart: 1,
                rowCount: Math.min(Math.max(parsed.rowCount, window.rowCount), DEFAULT_WINDOW_ROWS),
                columnCount: Math.min(
                  Math.max(parsed.columnCount, window.columnCount),
                  DEFAULT_WINDOW_COLUMNS
                )
              };
          view['window'] = bounds;
          Object.assign(view, dimensionView(archive.part(entry.part), bounds));
          view['mergedCells'] = parsed.mergedCells;
          view['frozenRows'] = parsed.frozenRows;
          view['frozenColumns'] = parsed.frozenColumns;
          if (parsed.autoFilter) view['autoFilter'] = parsed.autoFilter;
          if (parsed.tabColor) view['tabColor'] = parsed.tabColor;
          if (parsed.tabColored) view['tabColored'] = true;
          view['truncated'] =
            target !== null &&
            (window.rowStart > 1 ||
              window.columnStart > 1 ||
              parsed.rowCount > window.rowCount ||
              parsed.columnCount > window.columnCount);
        }
      }
      sheets.push(view);
    }
    // Reuse the scan above: do not parse all worksheets a second time just
    // to derive workbook-level editability. Formulas, defined names and the
    // calculation chain are rewritable; a rename now follows charts, tables,
    // pivots and external links too, so only protection blocks it. Delete and
    // duplicate still need those objects' lifecycle and stay locked.
    const structure = {
      structureSafe: !protectedWorkbook && !safety.packageConstraint
    };
    // Rename capability is per sheet and independent from delete: protection
    // (workbook-level or on any sheet) is the only blocker, reported on every
    // tab so the menu can state the reason exactly where it applies.
    const renameBlocked = protectedWorkbook || safety.protected;
    if (renameBlocked)
      for (const view of sheets) {
        view['renameBlocked'] = true;
        view['renameReason'] = '工作簿受保护，不能重命名工作表';
      }
    return {
      document: content,
      metadata: {
        kind: 'xlsx',
        sheets,
        styleParts: archive.styleDigests(),
        partial: true,
        editable: sheets.some((sheet) => sheet['editable'] === true),
        sheetStructureEditable: structure.structureSafe,
        sheetRenameEditable: !renameBlocked,
        ...(!structure.structureSafe
          ? {
              sheetStructureReason:
                '当前文件受保护或含图表、透视表、外部链接，不能安全删除或复制工作表',
              sheetStructureConstraint: protectedWorkbook
                ? 'protected_workbook'
                : 'external_or_structured_references'
            }
          : {}),
        definedNames: definedNameViews(archive),
        cellStyles: namedCellStyles(archive),
        ...(excelChartStyle(archive) !== undefined ? { chartStyle: excelChartStyle(archive) } : {}),
        statistics: { sheets: sheets.length, rows }
      }
    };
  }

  export(content: Uint8Array): XlsxResult {
    const archive = new OoxmlPackage(content);
    const catalog = workbookSheets(archive);
    let title = catalog[0]!.name;
    if (archive.has('docProps/core.xml')) {
      const core = parseXml(archive.part('docProps/core.xml'));
      let found = '';
      walkElements(core, (element) => {
        if (element.ns === DC && element.localName === 'title') found = text(element).trim();
      });
      if (found) title = found;
    }
    return { document: content, metadata: { kind: 'xlsx', title } };
  }

  search(content: Uint8Array, query: string, rawTarget?: unknown): XlsxResult {
    if (query === '' || [...query].length > 256 || !validCellText(query))
      throw new OfficeError('operationInvalid', 'Spreadsheet search text is invalid.');
    const target = parseTarget(rawTarget);
    const archive = new OoxmlPackage(content);
    const catalog = workbookSheets(archive);
    if (target && !catalog.some((sheet) => sheet.id === target.sheetId))
      throw new OfficeError('targetMissing', 'Worksheet not found.');
    const strings = sharedStrings(archive);
    const locations: Record<string, unknown>[] = [];
    let matchCount = 0;
    let scanBudget = 0;
    for (const entry of catalog) {
      if (target && entry.id !== target.sheetId) continue;
      const sheet = sheetData(archive, entry, strings);
      const window = windowFor(target);
      if (target && !expansionSafe(sheet, window))
        throw new OfficeError(
          'unsupportedFeature',
          'Excel 请求窗口的单元格处理开销超过当前可用内存；请缩小本次范围，原文件未修改。'
        );
      scanBudget += sheet.cells.length * 128;
      assertDocumentResources(scanBudget, 'Excel 搜索单元格');
      for (const cell of sheet.cells) {
        if (
          target &&
          (cell.row < window.rowStart ||
            cell.row >= window.rowStart + window.rowCount ||
            cell.column < window.columnStart ||
            cell.column >= window.columnStart + window.columnCount)
        )
          continue;
        if (!cell.value.includes(query)) continue;
        matchCount += 1;
        if (locations.length >= 100) continue;
        const preview = [...cell.value];
        const formula = [...cell.formula];
        locations.push({
          sheetId: entry.id,
          cell: cell.cell,
          value: preview.slice(0, 160).join(''),
          ...(preview.length > 160 ? { valueTruncated: true } : {}),
          ...(cell.formula
            ? {
                formula: formula.slice(0, 160).join(''),
                ...(formula.length > 160 ? { formulaTruncated: true } : {}),
                calculation: 'cachedUnverified'
              }
            : {})
        });
      }
    }
    return {
      document: content,
      metadata: {
        kind: 'xlsx',
        partial: true,
        textSearch: {
          query,
          matchBasis: 'storedDisplayValue',
          coverage: target ? 'selectedWindow' : 'workbook',
          matchCount,
          matchesTruncated: false,
          locationsTruncated: matchCount > locations.length,
          replaceable: false,
          locations
        }
      }
    };
  }

  render(content: Uint8Array): Record<string, unknown> {
    return this.inspect(content).metadata;
  }

  createFromThemeBytes(title: string, themeBytes: Uint8Array): XlsxResult {
    const created = this.create(title, '');
    return {
      document: copyXlsxThemeParts(created.document, themeBytes),
      metadata: created.metadata
    };
  }

  create(title: string, theme = '', variant = ''): XlsxResult {
    const name = title.trim() || '未命名工作簿';
    if (!validCellText(name))
      throw new OfficeError('operationInvalid', 'Spreadsheet title contains invalid XML text.');
    const encoder = new TextEncoder();
    const parts = {
      '[Content_Types].xml':
        `<Types xmlns="${CONTENT_TYPES}">` +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="${WORKSHEET_CONTENT_TYPE}"/>` +
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
        '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
        '</Types>',
      '_rels/.rels':
        `<Relationships xmlns="${PACKAGE_REL}">` +
        `<Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/>` +
        `<Relationship Id="rId2" Type="${PACKAGE_REL}/metadata/core-properties" Target="docProps/core.xml"/>` +
        '</Relationships>',
      'docProps/core.xml':
        `<cp:coreProperties xmlns:cp="${CORE_PROPERTIES}" xmlns:dc="${DC}">` +
        `<dc:title>${escapeXmlText(name)}</dc:title></cp:coreProperties>`,
      'xl/workbook.xml':
        `<workbook xmlns="${SHEET}" xmlns:r="${REL}">` +
        '<sheets><sheet name="数据" sheetId="1" r:id="rId1"/></sheets></workbook>',
      'xl/_rels/workbook.xml.rels':
        `<Relationships xmlns="${PACKAGE_REL}">` +
        `<Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/>` +
        `<Relationship Id="rId2" Type="${REL}/styles" Target="styles.xml"/>` +
        '</Relationships>',
      'xl/worksheets/sheet1.xml':
        `<worksheet xmlns="${SHEET}">` +
        '<sheetFormatPr defaultColWidth="8.54" defaultRowHeight="16.8" customHeight="1"/>' +
        `<sheetData><row r="1"><c r="A1" t="inlineStr"${isOfficeThemeId(theme) ? ' s="1"' : ''}><is><t>${escapeXmlText(name)}</t></is></c></row></sheetData>` +
        '</worksheet>',
      'xl/styles.xml':
        `<styleSheet xmlns="${SHEET}">` +
        '<fonts count="1"><font><sz val="11"/><name val="宋体"/></font></fonts>' +
        '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
        '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
        '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
        '<cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>' +
        '</styleSheet>'
    };
    let document = zipFromParts(
      Object.fromEntries(Object.entries(parts).map(([part, xml]) => [part, encoder.encode(xml)]))
    );
    if (isOfficeThemeId(theme)) {
      const styles = officePlatform().style?.('xlsx', theme);
      if (!styles)
        throw new OfficeError('operationInvalid', 'Spreadsheet style set is not installed.');
      const colors = themeVariantColors(theme, variant);
      let styled = styles;
      if (colors) {
        styled = recolorStoredPart(styled, 'xl/styles.xml', (xml) =>
          recolorXlsxStyles(xml, colors)
        );
        if (new OoxmlPackage(styled).has('xl/theme/theme1.xml')) {
          styled = recolorStoredPart(styled, 'xl/theme/theme1.xml', (xml) =>
            paintThemeXml(xml, colors)
          );
        }
      }
      document = copyXlsxThemeParts(document, styled);
    } else if (variant) {
      throw new OfficeError('operationInvalid', 'Unknown spreadsheet theme.');
    }
    return { document, metadata: { kind: 'xlsx', title: name, state: 'created' } };
  }

  apply(content: Uint8Array, rawCommands: unknown): XlsxResult {
    const commands = parseCellEdits(rawCommands);
    let updated = content;
    let recalculate = false;
    for (const command of commands) {
      const archive = new OoxmlPackage(updated);
      const catalog = workbookSheets(archive);
      if (command.type === 'moveSheet') {
        // Reordering tabs keeps every part and reference intact, so formulas
        // and named ranges do not constrain it — only a protected workbook or
        // worksheet does, matching rename and delete.
        if (workbookStructureSafety(archive, catalog).protected)
          throw new OfficeError('operationUnsupported', 'Workbook is protected and read-only.');
        const moved = moveWorkbookSheet(archive, catalog, command.sheetId, command.toIndex);
        if (moved) updated = moved;
        continue;
      }
      if (command.type === 'setSheetVisibility') {
        // Toggling a tab's visibility keeps every part, formula and named range
        // intact, so only a protected workbook blocks it — the same rule that
        // governs moving a tab.
        if (workbookStructureSafety(archive, catalog).protected)
          throw new OfficeError('operationUnsupported', 'Workbook is protected and read-only.');
        const index = catalog.findIndex((sheet) => sheet.id === command.sheetId);
        if (index < 0) throw new OfficeError('targetMissing', 'Worksheet not found.');
        const selected = catalog[index]!;
        if (selected.visibility === command.visibility) continue;
        if (selected.visibility === 'veryHidden')
          throw new OfficeError('operationUnsupported', 'This worksheet is marked very hidden.');
        const workbook = setWorkbookSheetVisibility(
          archive.part('xl/workbook.xml'),
          index,
          command.visibility
        );
        updated = archive.replaceParts({
          'xl/workbook.xml': workbook,
          ...(command.visibility === 'hidden'
            ? { [selected.part]: deselectWorksheet(archive.part(selected.part)) }
            : {})
        });
        continue;
      }
      if (command.type === 'setSheetTabColor') {
        // A tab color is a worksheet-local decoration; it does not touch
        // formulas, parts or references, so only a protected workbook blocks it.
        if (workbookSafety(archive).protected)
          throw new OfficeError('operationUnsupported', 'Workbook is protected and read-only.');
        const entry = catalog.find((sheet) => sheet.id === command.sheetId);
        if (!entry) throw new OfficeError('targetMissing', 'Worksheet not found.');
        updated = archive.replace(
          entry.part,
          patchSheetTabColor(archive.part(entry.part), command.color)
        );
        continue;
      }
      if (
        command.type === 'addSheet' ||
        command.type === 'renameSheet' ||
        command.type === 'deleteSheet' ||
        command.type === 'duplicateSheet'
      ) {
        const safety = workbookStructureSafety(archive, catalog);
        if (safety.protected)
          throw new OfficeError('operationUnsupported', 'Workbook is protected and read-only.');
        // Charts, tables, pivots and external links no longer lock a rename:
        // the rename rewrites their formulas and source attributes too. They
        // still lock delete and duplicate, whose object lifecycle (#378) the
        // engine does not model yet.
        if (command.type !== 'addSheet' && command.type !== 'renameSheet' && !safety.structureSafe)
          throw new OfficeError(
            'operationUnsupported',
            'Workbook has charts, tables, pivot caches, or external links.'
          );
        if (command.type === 'deleteSheet') {
          const index = catalog.findIndex((sheet) => sheet.id === command.sheetId);
          if (index < 0) throw new OfficeError('targetMissing', 'Worksheet not found.');
          const entry = catalog[index]!;
          if (catalog.some((sheet) => sheet.id !== entry.id && sheet.part === entry.part))
            throw new OfficeError('operationUnsupported', 'Worksheet package part is shared.');
          const relationPart = posix.join(
            'xl/worksheets/_rels',
            `${posix.basename(entry.part)}.rels`
          );
          if (archive.has(relationPart))
            throw new OfficeError(
              'operationUnsupported',
              'Worksheet has related parts that cannot be safely removed.'
            );
          const workbook = deleteWorkbookSheet(archive.part('xl/workbook.xml'), index, entry);
          // References to the deleted sheet become #REF! and 3D spans shrink
          // toward the surviving neighbour, exactly like Excel does;
          // fullCalcOnLoad refreshes the cached values on the next open, and
          // the stale calculation chain is dropped for Excel to rebuild.
          const dropDeleted = deletedSheetResolver(
            catalog.map((sheet) => sheet.name),
            index
          );
          const replacements: Record<string, Uint8Array> = {
            'xl/workbook.xml': requestWorkbookRecalculation(workbook.document),
            // The worksheet relationship is mandatory, the calc chain one is
            // only there while the part is; both go before the parts are
            // dropped so the package never carries a dangling target.
            'xl/_rels/workbook.xml.rels': removeOptionalWorkbookRelationship(
              deleteWorkbookRelationship(
                archive.part('xl/_rels/workbook.xml.rels'),
                workbook.relationshipId
              ),
              'xl/calcChain.xml'
            ),
            '[Content_Types].xml': removeOptionalContentTypeOverride(
              deleteWorksheetContentType(archive.part('[Content_Types].xml'), entry.part),
              'xl/calcChain.xml'
            )
          };
          for (const sheet of catalog) {
            if (sheet.id === entry.id) continue;
            const source = archive.part(sheet.part);
            const rewrittenSheet = rewriteWorksheetSheetReferences(source, dropDeleted);
            if (rewrittenSheet !== source) replacements[sheet.part] = rewrittenSheet;
          }
          const rewritten = archive.replaceParts(replacements);
          const removed = new OoxmlPackage(rewritten);
          updated = removed.removeParts(
            removed.has('xl/calcChain.xml') ? [entry.part, 'xl/calcChain.xml'] : [entry.part]
          );
          continue;
        }
        if (command.type === 'duplicateSheet') {
          const index = catalog.findIndex((sheet) => sheet.id === command.sheetId);
          const original = catalog[index];
          if (!original) throw new OfficeError('targetMissing', 'Worksheet not found.');
          const relationPart = posix.join(
            original.part.slice(0, original.part.lastIndexOf('/')),
            '_rels',
            `${posix.basename(original.part)}.rels`
          );
          if (archive.has(relationPart))
            throw new OfficeError(
              'operationUnsupported',
              'Worksheet has related parts that cannot be safely copied.'
            );
          const name = command.name ?? nextCopyName(original.name, catalog);
          if (catalog.some((sheet) => sheet.name.toLowerCase() === name.toLowerCase()))
            throw new OfficeError('operationInvalid', 'Worksheet name already exists.');
          const identity = nextWorksheetIdentity(archive, catalog);
          const relationship = appendWorksheetRelationship(
            archive.part('xl/_rels/workbook.xml.rels'),
            identity.part
          );
          let workbook = insertDuplicateWorkbookSheet(
            archive.part('xl/workbook.xml'),
            index,
            identity.sheetId,
            name,
            relationship.relationId
          );
          const filter = child(parseXml(archive.part(original.part)), 'autoFilter');
          const bounds = filter && rangeBounds(attr(filter, 'ref') ?? '');
          if (bounds) workbook = patchFilterName(workbook, index + 1, name, bounds, true);

          const calcChain = 'xl/calcChain.xml';
          const dropCalcChain = archive.has(calcChain);
          const types = appendWorksheetContentType(
            archive.part('[Content_Types].xml'),
            identity.part
          );
          updated = archive.replaceParts({
            'xl/workbook.xml': workbook,
            'xl/_rels/workbook.xml.rels': dropCalcChain
              ? removeCalculationChainRelationship(relationship.document)
              : relationship.document,
            '[Content_Types].xml': dropCalcChain
              ? removeOptionalContentTypeOverride(types, calcChain)
              : types,
            [identity.part]: deselectWorksheet(archive.part(original.part))
          });
          if (dropCalcChain) updated = new OoxmlPackage(updated).removeParts([calcChain]);
          continue;
        }
        if (
          catalog.some(
            (sheet) =>
              sheet.name.toLocaleLowerCase('en-US') === command.name.toLocaleLowerCase('en-US') &&
              (command.type === 'addSheet' || sheet.id !== command.sheetId)
          )
        )
          throw new OfficeError('operationInvalid', 'Worksheet name already exists.');
        if (command.type === 'addSheet') {
          const identity = nextWorksheetIdentity(archive, catalog);
          const relationship = appendWorksheetRelationship(
            archive.part('xl/_rels/workbook.xml.rels'),
            identity.part
          );
          const worksheet = new TextEncoder().encode(
            `<worksheet xmlns="${SHEET}"><sheetFormatPr defaultColWidth="8.54" defaultRowHeight="16.8" customHeight="1"/><sheetData/></worksheet>`
          );
          updated = archive.replaceParts({
            'xl/workbook.xml': appendWorkbookSheet(
              archive.part('xl/workbook.xml'),
              identity.sheetId,
              command.name,
              relationship.relationId
            ),
            'xl/_rels/workbook.xml.rels': relationship.document,
            '[Content_Types].xml': appendWorksheetContentType(
              archive.part('[Content_Types].xml'),
              identity.part
            ),
            [identity.part]: worksheet
          });
        } else {
          const index = catalog.findIndex((sheet) => sheet.id === command.sheetId);
          if (index < 0) throw new OfficeError('targetMissing', 'Worksheet not found.');
          const previous = catalog[index]!.name;
          if (previous === command.name) continue;
          // Every formula and defined name that addresses the sheet follows the
          // rename; cached values stay valid because no cell moves. Charts,
          // tables and pivot caches follow through their own formulas and
          // source attributes, discovered by relationship so object identity,
          // parts and relationships all stay put.
          const matchRenamed = (referenced: string): string | undefined =>
            referenced.toLocaleLowerCase('en-US') === previous.toLocaleLowerCase('en-US')
              ? command.name
              : undefined;
          const replacements: Record<string, Uint8Array> = {
            'xl/workbook.xml': renameWorkbookSheet(
              archive.part('xl/workbook.xml'),
              index,
              previous,
              command.name
            )
          };
          for (const sheet of catalog) {
            const source = archive.part(sheet.part);
            const rewrittenSheet = rewriteWorksheetSheetReferences(source, matchRenamed);
            if (rewrittenSheet !== source) replacements[sheet.part] = rewrittenSheet;
          }
          const dependent = renameDependentParts(archive);
          for (const part of dependent.charts) {
            const source = archive.part(part);
            const rewritten = rewriteChartSheetReferences(source, matchRenamed);
            if (rewritten !== source) replacements[part] = rewritten;
          }
          for (const part of dependent.tables) {
            const source = archive.part(part);
            const rewritten = rewriteTableSheetReferences(source, matchRenamed);
            if (rewritten !== source) replacements[part] = rewritten;
          }
          for (const part of dependent.pivotCaches) {
            const source = archive.part(part);
            const rewritten = rewritePivotCacheSheetReferences(source, matchRenamed);
            if (rewritten !== source) replacements[part] = rewritten;
          }
          updated = archive.replaceParts(replacements);
        }
        continue;
      }
      const entry = catalog.find((sheet) => sheet.id === command.sheetId);
      if (!entry) throw new OfficeError('targetMissing', 'Worksheet not found.');
      const safety = workbookSafety(archive);
      const tableOrChartOnly =
        safety.packageConstraint &&
        !archive
          .names()
          .some((name) => name.startsWith('xl/pivot') || name.startsWith('xl/externalLinks/'));
      const tableEdit =
        command.type === 'setTableCell' ||
        command.type === 'setCellFormula' ||
        command.type === 'setRangeValues' ||
        command.type === 'setCellStyle' ||
        command.type === 'setRangeStyle' ||
        command.type === 'setColumnWidth' ||
        command.type === 'setColumnHidden' ||
        command.type === 'setRowHidden' ||
        command.type === 'setRowHeight' ||
        command.type === 'setTable' ||
        command.type === 'setTableStyle' ||
        command.type === 'removeTable' ||
        command.type === 'insertChart' ||
        command.type === 'moveChart' ||
        command.type === 'deleteChart';
      // Merge patches preserve chart parts and drawing anchors. Tables still
      // require separate range checks before their cells can be merged safely.
      const chartMerge =
        (command.type === 'mergeCells' || command.type === 'unmergeCells') &&
        tableOrChartOnly &&
        !archive.names().some((name) => name.startsWith('xl/tables/'));
      // Worksheet filters do not modify chart parts or drawing anchors. Keep
      // table, pivot and external-link workbooks behind their existing guard.
      const chartFilter =
        command.type === 'setAutoFilter' &&
        tableOrChartOnly &&
        !archive.names().some((name) => name.startsWith('xl/tables/'));
      if (
        safety.protected ||
        archive.has('xl/calcChain.xml') ||
        (safety.packageConstraint &&
          !(tableOrChartOnly && tableEdit) &&
          !chartMerge &&
          !chartFilter)
      )
        throw new OfficeError(
          'operationUnsupported',
          'Workbook has protected or structured content.'
        );
      const parsed = sheetData(archive, entry, sharedStrings(archive));
      if (parsed.protected)
        throw new OfficeError('operationUnsupported', 'Protected worksheet is read-only.');
      let replacement: Uint8Array;
      if (command.type === 'setCellStyle' || command.type === 'setRangeStyle') {
        const bounds = rangeBounds(command.type === 'setCellStyle' ? command.cell : command.range)!;
        if (
          !expansionSafe(parsed, {
            rowStart: bounds.top,
            columnStart: bounds.left,
            rowCount: bounds.bottom - bounds.top + 1,
            columnCount: bounds.right - bounds.left + 1
          })
        )
          throw new OfficeError(
            'unsupportedFeature',
            'Sparse worksheet exceeds the safe edit range.'
          );
        let patch: XlsxStylePatch;
        if (command.type === 'setRangeStyle') patch = command.style;
        else {
          const { type: _type, sheetId: _sheet, cell: _cell, ...style } = command;
          patch = style;
        }
        if (patch.styleName) {
          const stylesPath = xlsxStylePart(archive);
          if (!stylesPath)
            throw new OfficeError('operationInvalid', `样式 ${patch.styleName} 不在这份工作簿里。`);
          replacement = patchRangeStyle(
            archive.part(entry.part),
            bounds,
            namedCellStyleIndex(archive.part(stylesPath), patch.styleName)
          );
          updated = archive.replace(entry.part, replacement);
          continue;
        }
        const prepared = prepareXlsxStyles(archive);
        const registry = new XlsxStyleRegistry(prepared.source, patch);
        replacement = patchRangeStyle(archive.part(entry.part), bounds, registry);
        updated = archive.replaceParts({
          ...prepared.parts,
          [prepared.path]: registry.finish(),
          [entry.part]: replacement
        });
        continue;
      } else if (command.type === 'setTable') {
        updated = placeExcelTable(archive, entry, parsed, command);
        continue;
      } else if (command.type === 'deleteChart') {
        updated = deleteExcelChart(archive, entry, command.chartId);
        continue;
      } else if (command.type === 'moveChart') {
        updated = moveExcelChart(archive, entry, command);
        continue;
      } else if (command.type === 'removeTable') {
        updated = removeExcelTable(archive, entry, command.tableName);
        continue;
      } else if (command.type === 'setTableStyle') {
        updated = restyleExcelTable(archive, entry, command);
        continue;
      } else if (command.type === 'insertChart') {
        updated = placeExcelChart(archive, entry, parsed, command);
        continue;
      } else if (command.type === 'setAutoFilter') {
        const bounds = rangeBounds(command.range)!;
        if (
          !expansionSafe(parsed, {
            rowStart: bounds.top,
            columnStart: bounds.left,
            rowCount: bounds.bottom - bounds.top + 1,
            columnCount: bounds.right - bounds.left + 1
          })
        )
          throw new OfficeError(
            'unsupportedFeature',
            'Sparse worksheet exceeds the safe edit range.'
          );
        const sheet = patchAutoFilter(archive.part(entry.part), bounds, command.enabled);
        const workbook = patchFilterName(
          archive.part('xl/workbook.xml'),
          catalog.findIndex((item) => item.id === entry.id),
          entry.name,
          bounds,
          command.enabled
        );
        updated = archive.replaceParts({ [entry.part]: sheet, 'xl/workbook.xml': workbook });
        continue;
      } else if (command.type === 'setRangeValues') {
        recalculate = true;
        const bounds = rangeBounds(command.range)!;
        const cells: Array<{ row: number; column: number }> = [];
        for (let row = bounds.top; row <= bounds.bottom; row += 1)
          for (let column = bounds.left; column <= bounds.right; column += 1)
            cells.push({ row, column });
        refuseOutsideInput(archive.part('xl/workbook.xml'), entry.name, cells);
        replacement = patchRangeValues(archive.part(entry.part), command, parsed);
      } else if (command.type === 'mergeCells' || command.type === 'unmergeCells') {
        replacement = patchMergeCells(
          archive.part(entry.part),
          command,
          parsed,
          worksheetTableRanges(archive, entry.part)
        );
        if (command.type === 'mergeCells') {
          const bounds = rangeBounds(command.range)!;
          const origin = parsed.cells.find(
            (cell) => cell.row === bounds.top && cell.column === bounds.left
          );
          // Repeat a nonzero anchor style so other editors retain the merged range's formatting.
          if (origin && origin.style !== 0)
            replacement = patchRangeStyle(replacement, bounds, origin.style);
        }
      } else if (command.type === 'freezePanes') {
        replacement = patchFrozenPanes(
          archive.part(entry.part),
          command.frozenRows,
          command.frozenColumns
        );
      } else if (command.type === 'setColumnWidth') {
        replacement = patchColumnWidth(
          archive.part(entry.part),
          columnBounds(command.column)!,
          command.width
        );
      } else if (command.type === 'setColumnHidden') {
        replacement = patchColumnHidden(
          archive.part(entry.part),
          columnBounds(command.column)!,
          command.hidden
        );
      } else if (command.type === 'setRowHidden') {
        replacement = patchRowHidden(
          archive.part(entry.part),
          rowBounds(command.row)!,
          command.hidden
        );
      } else if (command.type === 'setRowHeight') {
        if (
          !expansionSafe(parsed, {
            rowStart: command.row,
            columnStart: 1,
            rowCount: 1,
            columnCount: 1
          })
        )
          throw new OfficeError(
            'unsupportedFeature',
            'Sparse worksheet exceeds the safe edit range.'
          );
        replacement = patchRowHeight(archive.part(entry.part), command.row, command.height);
      } else if (command.type === 'setTableCell' || command.type === 'setCellFormula') {
        recalculate = true;
        const position = cellPosition(command.cell)!;
        if (
          !expansionSafe(parsed, {
            rowStart: position.row,
            columnStart: position.column,
            rowCount: 1,
            columnCount: 1
          })
        )
          throw new OfficeError(
            'unsupportedFeature',
            'Sparse worksheet exceeds the safe edit range.'
          );
        for (const merge of parsed.mergedCells) {
          const [start, end] = merge.split(':');
          const topLeft = start ? cellPosition(start) : null;
          const bottomRight = end ? cellPosition(end) : topLeft;
          if (!topLeft || !bottomRight)
            throw new OfficeError('operationUnsupported', 'Worksheet merge range is invalid.');
          if (
            position.row >= topLeft.row &&
            position.row <= bottomRight.row &&
            position.column >= topLeft.column &&
            position.column <= bottomRight.column &&
            (position.row !== topLeft.row || position.column !== topLeft.column)
          )
            throw new OfficeError('operationInvalid', 'Cell is inside a merged range.');
        }
        if (command.type === 'setTableCell') {
          refuseOutsideInput(archive.part('xl/workbook.xml'), entry.name, [position]);
          refuseFormulaValue(parsed, command.cell);
        }
        replacement = patchSheetCell(archive.part(entry.part), command);
      } else {
        throw new OfficeError('operationUnsupported', 'Spreadsheet command is not mounted yet.');
      }
      updated = archive.replace(entry.part, replacement);
    }
    if (recalculate) {
      const archive = new OoxmlPackage(updated);
      const strings = sharedStrings(archive);
      const replacements: Record<string, Uint8Array> = {
        'xl/workbook.xml': requestWorkbookRecalculation(archive.part('xl/workbook.xml'))
      };
      const refreshedSheets = [];
      for (const sheet of workbookSheets(archive)) {
        const source = archive.part(sheet.part);
        const parsed = sheetData(archive, sheet, strings);
        const formulaCells = parsed.cells.filter((cell) => cell.formula);
        const calculated = calculatedSheetValues(parsed, formulaCells);
        const refreshed = refreshFormulaCaches(source, calculated);
        if (refreshed !== source) replacements[sheet.part] = refreshed;
        refreshedSheets.push({ name: sheet.name, parsed, calculated });
      }
      Object.assign(replacements, refreshExcelChartCaches(archive, refreshedSheets));
      updated = archive.replaceParts(replacements);
    }
    return this.inspect(updated);
  }

  compose(): never {
    throw new OfficeError('operationUnsupported', 'Spreadsheet composition is not mounted yet.');
  }
}
