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
  parseChart,
  paintThemeXml,
  recolorStoredPart,
  recolorXlsxStyles,
  themeVariantColors,
  type XmlElement
} from '@keeco/office-kernel';
import { officePlatform } from './platform.js';
import { OoxmlPackage } from './ooxml-package.js';
import { tableStyleResolver, type TableStyleRule } from './xlsx-table-style.js';
import {
  calculateSheetCells,
  displaySheetValue,
  typedSheetValue,
  type CalculatedCell
} from './xlsx-calculation.js';
import { draftLayout, draftStyles, draftTheme, draftWorksheet } from './xlsx-draft.js';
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
/** `docProps/app.xml` lists the worksheet titles of the workbook; its `vt:`
 * vectors come from the document-properties variant-types namespace. */
const EXTENDED_PROPERTIES =
  'http://schemas.openxmlformats.org/officeDocument/2006/extended-properties';
const DOC_PROPS_VT = 'http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes';
const CHART = 'http://schemas.openxmlformats.org/drawingml/2006/chart';
/** Chart extension parts (treemap, sunburst, histogram, waterfall, funnel and
 * box-and-whisker charts) carry their references in `cx:f`, in a namespace of
 * their own. */
const CHART_EX = 'http://schemas.microsoft.com/office/drawing/2014/chartex';
/** DrawingML main namespace: shape hyperlinks carry their jump target. */
const DRAWING_MAIN = 'http://schemas.openxmlformats.org/drawingml/2006/main';
/** Microsoft extension namespaces for extended validation formulas (x14),
 * sparkline formulas (`xm:f`) and form-control properties. */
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
  /** External URL or internal `#Sheet!A1` target of a `<hyperlink ref>` that
   *  covers this cell; absent when the cell has no link. */
  hyperlink?: string;
}

/** One column's value filter inside a worksheet autoFilter. `values` lists the
 *  accepted display values; a blank string means the "(空白)" entry. */
interface FilterColumn {
  /** Zero-based offset from the autoFilter range's first column. */
  colId: number;
  values: string[];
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
  /** Print orientation from pageSetup@orientation; absent keeps the portrait default. */
  pageOrientation?: 'portrait' | 'landscape';
  /** Paper size name from pageSetup@paperSize; absent keeps the default. */
  paperSize?: 'A4' | 'A3' | 'A5' | 'Letter' | 'Legal';
  /** Print margins in inches from pageMargins; absent keeps Excel's defaults.
   *  header/footer are the distances from the page edge to the header/footer. */
  pageMargins?: {
    left: number;
    right: number;
    top: number;
    bottom: number;
    header?: number;
    footer?: number;
  };
  /** printOptions flags; each is absent when the file does not set it. */
  printOptions?: {
    gridLines?: boolean;
    headings?: boolean;
    horizontalCentered?: boolean;
    verticalCentered?: boolean;
    /** Print left-to-right even on a right-to-left sheet (printOptions@leftToRight). */
    leftToRight?: boolean;
  };
  /** Print scale percent from pageSetup@scale (10–400); absent keeps 100%. */
  pageScale?: number;
  /** True when pageSetup@blackAndWhite prints the sheet in black and white;
   * absent keeps the default colour printing. */
  printBlackAndWhite?: boolean;
  /** True when pageSetup@draft prints in draft quality; absent keeps normal quality. */
  printDraft?: boolean;
  /** Number of printed copies (pageSetup@copies, 1–32767); absent prints one. */
  printCopies?: number;
  /** How cell comments print (pageSetup@cellComments); absent uses none. */
  printCellComments?: 'none' | 'asDisplayed' | 'atEnd';
  /** How error values print (pageSetup@errors); absent uses displayed. */
  printErrors?: 'displayed' | 'blank' | 'dash';
  /** True when headerFooter@differentOddEven gives odd and even pages separate
   * headers/footers; absent prints the same on every page. */
  printDifferentOddEven?: boolean;
  /** Page-break-preview zoom percent from sheetView@zoomScaleSheetLayoutView
   * (10–400); absent keeps 100%. */
  pageBreakZoom?: number;
  /** On-screen zoom percent for page-layout view (sheetView@zoomScalePageLayoutView). */
  zoomScalePageLayoutView?: number;
  /** On-screen zoom percent for the normal view (sheetView@zoomScaleNormalView). */
  zoomScaleNormalView?: number;
  /** True to show the ruler in page-layout view (sheetView@showRuler). */
  showRuler?: boolean;
  /** True to size the sheet to the window when opened (sheetView@zoomToFit). */
  zoomToFit?: boolean;
  /** True to hide page whitespace in page-break preview; absent shows it. */
  hideWhitespace?: boolean;
  /** On-screen view mode; absent keeps the normal grid view. */
  viewMode?: 'normal' | 'pageLayout' | 'pageBreakPreview';
  /** True to show outline (grouping) level symbols; absent shows them (default). */
  outlineSymbols?: boolean;
  /** True to lay the sheet out right-to-left; absent keeps left-to-right. */
  rightToLeft?: boolean;
  /** True to display formulas instead of their results; absent shows results. */
  showFormulas?: boolean;
  /** Whether the row/column headers show on screen (sheetView@showRowColHeaders);
   *  absent shows them. */
  showRowColHeaders?: boolean;
  /** True to display cells that evaluate to zero; absent shows them (default). */
  showZeros?: boolean;
  /** On-screen zoom percent from sheetView@zoomScale (10–400); absent keeps 100%. */
  zoomScale?: number;
  /** On-screen gridline visibility from sheetView@showGridLines; absent means
   *  the sheet shows gridlines. */
  showGridLines?: boolean;
  /** First printed page number from pageSetup@firstPageNumber when
   *  useFirstPageNumber is set; absent keeps page numbering from 1. */
  firstPageNumber?: number;
  /** Print page order from pageSetup@pageOrder; absent keeps Excel's default of
   *  down-then-over. */
  pageOrder?: 'downThenOver' | 'overThenDown';
  /** Fit-to-page dimensions from pageSetup@fitToWidth/@fitToHeight with
   *  pageSetUpPr@fitToPage. width/height are page counts, 0 meaning automatic. */
  pageFit?: { width: number; height: number };
  /** Columns carrying a manual page break to their left, from colBreaks; ascending. */
  columnPageBreaks?: number[];
  /** Rows carrying a manual page break above them, from rowBreaks; ascending. */
  rowPageBreaks?: number[];
  /** Printed odd-page header/footer text from headerFooter; absent when unset. */
  printHeaderFooter?: { header?: string; footer?: string };
  /** True when headerFooter@differentFirst gives the first page its own header
   *  and footer; absent prints the same on every page. */
  printDifferentFirst?: boolean;
  /** True when headerFooter@scaleWithDoc scales the header/footer with the page;
   *  absent follows Excel's default of scaling. */
  printHeaderScalesWithDoc?: boolean;
  /** True when headerFooter@alignWithMargins aligns the header/footer with the
   *  page margins; absent follows Excel's default of aligning. */
  printHeaderAlignWithMargins?: boolean;
  /** True when sheetPr/pageSetUpPr@autoPageBreaks inserts automatic page breaks;
   *  absent follows Excel's default of automatic breaks. */
  autoPageBreaks?: boolean;
  /** True when sheetFormatPr@zeroHeight hides every row that has no custom
   *  height; absent shows default-height rows. */
  zeroHeight?: boolean;
  /** True when sheetPr/outlinePr@summaryBelow places row summary rows below
   *  their detail; absent follows Excel's default of below. */
  outlineSummaryBelow?: boolean;
  /** True when sheetPr/outlinePr@summaryRight places column summary columns to
   *  the right of their detail; absent follows Excel's default of right. */
  outlineSummaryRight?: boolean;
  /** Repeat rows/columns on each printed page, from the workbook
   *  `_xlnm.Print_Titles`; absent means no repeated titles. */
  printTitles?: { rows?: string; columns?: string };
  /** Print area range (e.g. A1:D20) from the workbook `_xlnm.Print_Area`; absent
   *  means the sheet prints in full. */
  printArea?: string;
  autoFilter?: string;
  filterColumns?: FilterColumn[];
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
  | { type: 'setDefaultColumnWidth'; sheetId: string; width: number }
  | { type: 'setPageOrientation'; sheetId: string; orientation: 'portrait' | 'landscape' }
  | { type: 'setPaperSize'; sheetId: string; paperSize: 'A4' | 'A3' | 'A5' | 'Letter' | 'Legal' }
  | {
      type: 'setPageMargins';
      sheetId: string;
      preset: 'normal' | 'narrow' | 'wide';
    }
  | {
      type: 'setPageMarginsHeaderFooter';
      sheetId: string;
      /** Distance in inches from the page edge to the header. */
      header: number;
      /** Distance in inches from the page edge to the footer. */
      footer: number;
    }
  | {
      type: 'setPrintOptions';
      sheetId: string;
      gridLines?: boolean;
      headings?: boolean;
      horizontalCentered?: boolean;
      verticalCentered?: boolean;
      leftToRight?: boolean;
    }
  | { type: 'setPageScale'; sheetId: string; scale: number }
  | { type: 'setPageBlackAndWhite'; sheetId: string; blackAndWhite: boolean }
  | { type: 'setPageCopies'; sheetId: string; copies: number }
  | { type: 'setPageDraft'; sheetId: string; draft: boolean }
  | {
      type: 'setPageCellComments';
      sheetId: string;
      cellComments: 'none' | 'asDisplayed' | 'atEnd';
    }
  | { type: 'setPageErrors'; sheetId: string; errors: 'displayed' | 'blank' | 'dash' }
  | { type: 'setHeaderFooterOddEven'; sheetId: string; differentOddEven: boolean }
  | { type: 'setHeaderFooterFirstPage'; sheetId: string; differentFirst: boolean }
  | { type: 'setHeaderFooterScaleWithDoc'; sheetId: string; scaleWithDoc: boolean }
  | { type: 'setHeaderFooterAlignWithMargins'; sheetId: string; alignWithMargins: boolean }
  | { type: 'setSheetAutoPageBreaks'; sheetId: string; autoPageBreaks: boolean }
  | { type: 'setOutlineSummaryBelow'; sheetId: string; summaryBelow: boolean }
  | { type: 'setOutlineSummaryRight'; sheetId: string; summaryRight: boolean }
  | { type: 'setSheetPageBreakZoom'; sheetId: string; zoom: number }
  | { type: 'setSheetPageLayoutZoom'; sheetId: string; zoomScale: number }
  | { type: 'setSheetNormalZoom'; sheetId: string; zoomScale: number }
  | { type: 'setSheetRuler'; sheetId: string; show: boolean }
  | { type: 'setSheetZoomToFit'; sheetId: string; fit: boolean }
  | { type: 'setSheetWhitespace'; sheetId: string; hide: boolean }
  | {
      type: 'setSheetViewMode';
      sheetId: string;
      mode: 'normal' | 'pageLayout' | 'pageBreakPreview';
    }
  | { type: 'setSheetOutlineSymbols'; sheetId: string; show: boolean }
  | { type: 'setSheetRightToLeft'; sheetId: string; rightToLeft: boolean }
  | { type: 'setShowFormulas'; sheetId: string; show: boolean }
  | { type: 'setSheetHeaders'; sheetId: string; show: boolean }
  | { type: 'setShowZeros'; sheetId: string; show: boolean }
  | { type: 'setSheetZoom'; sheetId: string; zoomScale: number }
  | { type: 'setSheetGridlines'; sheetId: string; show: boolean }
  | { type: 'setFirstPageNumber'; sheetId: string; firstPageNumber?: number }
  | { type: 'setPageOrder'; sheetId: string; order: 'downThenOver' | 'overThenDown' }
  | { type: 'setPageFit'; sheetId: string; width: number; height: number }
  | {
      type: 'setColumnPageBreak';
      sheetId: string;
      /** Columns whose page breaks toggle; each 1–16,384. */
      columns: number[];
      /** True inserts a manual page break left of each column; false removes it. */
      enabled: boolean;
    }
  | {
      type: 'setRowPageBreak';
      sheetId: string;
      /** Rows whose page breaks toggle; each 1–1,048,576. */
      rows: number[];
      /** True inserts a manual page break above each row; false removes it. */
      enabled: boolean;
    }
  | {
      type: 'setPrintHeaderFooter';
      sheetId: string;
      /** Odd-page header text; empty clears it. */
      header?: string;
      /** Odd-page footer text; empty clears it. */
      footer?: string;
    }
  | { type: 'setColumnHidden'; sheetId: string; column: string; hidden: boolean }
  | { type: 'setRowHeight'; sheetId: string; row: number; height: number }
  | { type: 'insertRows'; sheetId: string; atRow: number; count: number }
  | { type: 'insertColumns'; sheetId: string; atCol: number; count: number }
  | { type: 'insertCells'; sheetId: string; range: string; shift: 'right' | 'down' }
  | { type: 'deleteRows'; sheetId: string; atRow: number; count: number }
  | { type: 'deleteColumns'; sheetId: string; atCol: number; count: number }
  | { type: 'setDefaultRowHeight'; sheetId: string; height: number }
  | { type: 'setSheetZeroHeight'; sheetId: string; zeroHeight: boolean }
  | { type: 'setRowHidden'; sheetId: string; row: string; hidden: boolean }
  | { type: 'setRowOutline'; sheetId: string; row: string; level: number }
  | { type: 'setColumnOutline'; sheetId: string; column: string; level: number }
  | { type: 'mergeCells'; sheetId: string; range: string }
  | { type: 'unmergeCells'; sheetId: string; range: string }
  | { type: 'setAutoFilter'; sheetId: string; range: string; enabled: boolean }
  | {
      type: 'setFilterColumn';
      sheetId: string;
      /** Zero-based offset from the autoFilter range's first column. */
      colId: number;
      /** Accepted display values; empty clears this column's filter. */
      values: string[];
    }
  | { type: 'setHyperlink'; sheetId: string; cell: string; url: string | null }
  | { type: 'setPrintArea'; sheetId: string; range: string }
  | {
      type: 'setPrintTitles';
      sheetId: string;
      /** Repeat rows on every printed page, e.g. "1:2"; empty clears them. */
      rows?: string;
      /** Repeat columns on every printed page, e.g. "A:B"; empty clears them. */
      columns?: string;
    }
  | {
      type: 'setDataValidation';
      sheetId: string;
      range: string;
      kind: 'list' | 'listSource' | 'none' | 'whole' | 'decimal';
      values?: string[];
      /** A1 reference the dropdown reads its options from, for kind 'listSource'.
       *  `$A$1:$A$10` reads this sheet, `Data!$A$1:$A$10` another tab. */
      source?: string;
      /** Numeric rule comparison; present for whole/decimal. */
      operator?:
        | 'between'
        | 'notBetween'
        | 'greaterThan'
        | 'lessThan'
        | 'greaterThanOrEqual'
        | 'lessThanOrEqual'
        | 'equal'
        | 'notEqual';
      /** First bound of a numeric rule. */
      value1?: number;
      /** Second bound; present for between/notBetween. */
      value2?: number;
    }
  | {
      type: 'setConditionalFormat';
      sheetId: string;
      range: string;
      rule:
        | {
            operator: ConditionalOperator;
            value1: string;
            value2?: string;
            fill: string;
          }
        | { preset: 'duplicate' | 'unique'; fill: string }
        | { expression: string; fill: string }
        | 'none';
    }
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
      chartType?: 'column' | 'bar' | 'line' | 'pie' | 'area' | 'doughnut';
      title?: string;
      /** Draw each point's value as a data label. */
      showValues?: boolean;
    }
  | {
      type: 'setRangeValues';
      sheetId: string;
      range: string;
      values: Array<Array<string | number | boolean | null>>;
      parseFormulas?: boolean;
    }
  | { type: 'reorderRangeRows'; sheetId: string; range: string; sourceRows: number[] }
  | { type: 'freezePanes'; sheetId: string; frozenRows: number; frozenColumns: number }
  | { type: 'moveSheet'; sheetId: string; toIndex: number }
  | {
      type: 'setDefinedName';
      /** Workbook-global name; a letter/underscore/backslash start, then letters,
       *  digits, periods and underscores. Must not look like a cell reference. */
      name: string;
      /** What the name points at: a range (`Sheet1!$A$1:$B$2`) or a formula
       *  (`SUM(...)`); a leading `=` is accepted and dropped. */
      refersTo: string;
    }
  | { type: 'deleteDefinedName'; name: string }
  | {
      type: 'setCalcMode';
      /** 'auto' recalculates on every change; 'manual' waits for the user to
       *  recalculate (F9). Both refresh the cached results on the next open. */
      mode: 'auto' | 'manual';
    };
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
        'setDefaultColumnWidth',
        'setPageOrientation',
        'setPaperSize',
        'setPageMargins',
        'setPageMarginsHeaderFooter',
        'setPrintOptions',
        'setPageScale',
        'setPageBlackAndWhite',
        'setPageCopies',
        'setPageDraft',
        'setPageCellComments',
        'setPageErrors',
        'setHeaderFooterOddEven',
        'setHeaderFooterFirstPage',
        'setHeaderFooterScaleWithDoc',
        'setHeaderFooterAlignWithMargins',
        'setSheetAutoPageBreaks',
        'setOutlineSummaryBelow',
        'setOutlineSummaryRight',
        'setSheetPageBreakZoom',
        'setSheetPageLayoutZoom',
        'setSheetNormalZoom',
        'setSheetRuler',
        'setSheetZoomToFit',
        'setSheetWhitespace',
        'setSheetViewMode',
        'setSheetOutlineSymbols',
        'setSheetRightToLeft',
        'setShowFormulas',
        'setSheetHeaders',
        'setShowZeros',
        'setSheetZoom',
        'setSheetGridlines',
        'setFirstPageNumber',
        'setPageOrder',
        'setPageFit',
        'setColumnPageBreak',
        'setRowPageBreak',
        'setPrintHeaderFooter',
        'setColumnHidden',
        'setRowHidden',
        'setRowHeight',
        'insertRows',
        'insertColumns',
        'insertCells',
        'deleteRows',
        'deleteColumns',
        'setDefaultRowHeight',
        'setSheetZeroHeight',
        'setRowOutline',
        'setColumnOutline',
        'mergeCells',
        'unmergeCells',
        'setAutoFilter',
        'setFilterColumn',
        'setHyperlink',
        'setPrintTitles',
        'setPrintArea',
        'setDataValidation',
        'setConditionalFormat',
        'setTable',
        'setTableStyle',
        'removeTable',
        'insertChart',
        'moveChart',
        'deleteChart',
        'setRangeValues',
        'reorderRangeRows',
        'freezePanes',
        'addSheet',
        'renameSheet',
        'deleteSheet',
        'moveSheet',
        'duplicateSheet',
        'setSheetVisibility',
        'setSheetTabColor',
        'setDefinedName',
        'deleteDefinedName',
        'setCalcMode'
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
    // Defined names are workbook-global, so these two commands carry no sheetId.
    if (command['type'] === 'setDefinedName') {
      if (
        Object.keys(command).some((key) => !['type', 'name', 'refersTo'].includes(key)) ||
        !validDefinedName(command['name']) ||
        typeof command['refersTo'] !== 'string' ||
        !validDefinedNameFormula(command['refersTo'])
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet defined name is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'deleteDefinedName') {
      if (
        Object.keys(command).some((key) => !['type', 'name'].includes(key)) ||
        !validDefinedName(command['name'])
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet defined name is invalid.');
      return command as CellEdit;
    }
    // Calculation mode is workbook-global, so it carries no sheetId.
    if (command['type'] === 'setCalcMode') {
      if (
        Object.keys(command).some((key) => !['type', 'mode'].includes(key)) ||
        (command['mode'] !== 'auto' && command['mode'] !== 'manual')
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet calculation mode is invalid.');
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
      const showValues = command['showValues'];
      if (
        Object.keys(command).some(
          (key) => !['type', 'sheetId', 'range', 'chartType', 'title', 'showValues'].includes(key)
        ) ||
        typeof command['sheetId'] !== 'string' ||
        !/^s[1-9][0-9]*$/.test(command['sheetId']) ||
        !bounds ||
        bounds.bottom <= bounds.top ||
        bounds.right <= bounds.left ||
        !['column', 'bar', 'line', 'pie', 'area', 'doughnut'].includes(String(chartType)) ||
        (['pie', 'doughnut'].includes(String(chartType)) && bounds.right - bounds.left > 1) ||
        (showValues !== undefined && typeof showValues !== 'boolean') ||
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
    if (command['type'] === 'setFilterColumn') {
      const values = command['values'];
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'colId', 'values'].includes(key)) ||
        boundedInteger(command['colId'], 0, 16_383) === null ||
        !Array.isArray(values) ||
        values.length > 10_000 ||
        !(values as unknown[]).every(
          (item) => typeof item === 'string' && [...item].length <= 255 && validCellText(item)
        )
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet filter column is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setPrintTitles') {
      const rows = command['rows'];
      const columns = command['columns'];
      const rowRange = (value: unknown): boolean =>
        value === undefined ||
        value === '' ||
        /^[1-9][0-9]{0,6}:[1-9][0-9]{0,6}$/.test(value as string);
      const columnRange = (value: unknown): boolean =>
        value === undefined ||
        value === '' ||
        /^[A-Za-z]{1,3}:[A-Za-z]{1,3}$/.test(value as string);
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'rows', 'columns'].includes(key)) ||
        (rows !== undefined && typeof rows !== 'string') ||
        (columns !== undefined && typeof columns !== 'string') ||
        !rowRange(rows) ||
        !columnRange(columns) ||
        (rows === undefined && columns === undefined)
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet print titles are invalid.');
      return command as CellEdit;
    }
    if (
      command['type'] === 'mergeCells' ||
      command['type'] === 'unmergeCells' ||
      command['type'] === 'setAutoFilter' ||
      command['type'] === 'setPrintArea' ||
      command['type'] === 'setDataValidation' ||
      command['type'] === 'setConditionalFormat' ||
      command['type'] === 'reorderRangeRows' ||
      command['type'] === 'setRangeValues' ||
      command['type'] === 'insertCells'
    ) {
      const bounds = typeof command['range'] === 'string' ? rangeBounds(command['range']) : null;
      if (
        Object.keys(command).some(
          (key) =>
            ![
              'type',
              'sheetId',
              'range',
              ...(command['type'] === 'reorderRangeRows' ? ['sourceRows'] : []),
              ...(command['type'] === 'setAutoFilter' ? ['enabled'] : []),
              ...(command['type'] === 'setDataValidation'
                ? ['kind', 'values', 'source', 'operator', 'value1', 'value2']
                : []),
              ...(command['type'] === 'setConditionalFormat' ? ['rule'] : []),
              ...(command['type'] === 'setRangeValues' ? ['values', 'parseFormulas'] : []),
              ...(command['type'] === 'insertCells' ? ['shift'] : [])
            ].includes(key)
        ) ||
        (command['type'] === 'setAutoFilter' && typeof command['enabled'] !== 'boolean') ||
        (command['type'] === 'insertCells' &&
          command['shift'] !== 'right' &&
          command['shift'] !== 'down') ||
        (command['type'] === 'setConditionalFormat' &&
          !(
            command['rule'] === 'none' ||
            (typeof command['rule'] === 'object' &&
              command['rule'] !== null &&
              ((command['rule'] as Record<string, unknown>)['preset'] !== undefined
                ? ['duplicate', 'unique'].includes(
                    (command['rule'] as Record<string, unknown>)['preset'] as string
                  )
                : (command['rule'] as Record<string, unknown>)['expression'] !== undefined
                  ? typeof (command['rule'] as Record<string, unknown>)['expression'] ===
                      'string' && (command['rule'] as Record<string, unknown>)['expression'] !== ''
                  : CONDITIONAL_OPERATORS.has(
                      (command['rule'] as Record<string, unknown>)['operator'] as string
                    ) &&
                    typeof (command['rule'] as Record<string, unknown>)['value1'] === 'string' &&
                    (!CONDITIONAL_TWO_BOUND.has(
                      (command['rule'] as Record<string, unknown>)['operator'] as string
                    ) ||
                      typeof (command['rule'] as Record<string, unknown>)['value2'] ===
                        'string')) &&
              typeof (command['rule'] as Record<string, unknown>)['fill'] === 'string' &&
              /^#[0-9A-Fa-f]{6}$/.test(
                (command['rule'] as Record<string, unknown>)['fill'] as string
              ))
          )) ||
        (command['type'] === 'setDataValidation' &&
          !(
            command['kind'] === 'none' ||
            (command['kind'] === 'list' &&
              Array.isArray(command['values']) &&
              command['values'].length >= 1 &&
              command['values'].length <= 32 &&
              (command['values'] as unknown[]).every(
                (item) =>
                  typeof item === 'string' &&
                  item.trim() !== '' &&
                  [...item].length <= 255 &&
                  validCellText(item) &&
                  !item.includes(',')
              )) ||
            ((command['kind'] === 'whole' || command['kind'] === 'decimal') &&
              validValidationRule(command)) ||
            (command['kind'] === 'listSource' && validListSource(command['source']))
          )) ||
        (!bounds && !(command['type'] === 'setPrintArea' && command['range'] === ''))
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet range is invalid.');
      if (command['type'] === 'reorderRangeRows') {
        const rows = command['sourceRows'];
        if (
          !bounds ||
          !Array.isArray(rows) ||
          rows.length !== bounds.bottom - bounds.top + 1 ||
          rows.some((row) => !Number.isInteger(row) || row < bounds.top || row > bounds.bottom) ||
          new Set(rows).size !== rows.length
        )
          throw new OfficeError(
            'operationInvalid',
            'Source rows must be a permutation of the selected rows.'
          );
      }
      if (command['type'] === 'setRangeValues') {
        const values = command['values'];
        if (
          !bounds ||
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
      if (bounds) {
        rangeCells += (bounds.right - bounds.left + 1) * (bounds.bottom - bounds.top + 1);
        assertDocumentResources(rangeCells * 128, 'Excel 范围编辑');
      }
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
    if (command['type'] === 'setDefaultColumnWidth') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'width'].includes(key)) ||
        typeof command['width'] !== 'number' ||
        !Number.isFinite(command['width']) ||
        command['width'] < 0 ||
        command['width'] > 255
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet default column width is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setPageOrientation') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'orientation'].includes(key)) ||
        (command['orientation'] !== 'portrait' && command['orientation'] !== 'landscape')
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet page orientation is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setPaperSize') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'paperSize'].includes(key)) ||
        !['A4', 'A3', 'A5', 'Letter', 'Legal'].includes(command['paperSize'] as string)
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet paper size is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setPageMargins') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'preset'].includes(key)) ||
        !['normal', 'narrow', 'wide'].includes(String(command['preset']))
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet page margins are invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setPageMarginsHeaderFooter') {
      const inches = (value: unknown): boolean =>
        typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 10;
      if (
        Object.keys(command).some(
          (key) => !['type', 'sheetId', 'header', 'footer'].includes(key)
        ) ||
        !inches(command['header']) ||
        !inches(command['footer'])
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet header/footer margins are invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setPrintOptions') {
      const flags = [
        'gridLines',
        'headings',
        'horizontalCentered',
        'verticalCentered',
        'leftToRight'
      ] as const;
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', ...flags].includes(key)) ||
        flags.every((flag) => command[flag] === undefined) ||
        flags.some((flag) => command[flag] !== undefined && typeof command[flag] !== 'boolean')
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet print options are invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setPageScale') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'scale'].includes(key)) ||
        typeof command['scale'] !== 'number' ||
        !Number.isInteger(command['scale']) ||
        command['scale'] < 10 ||
        command['scale'] > 400
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet print scale is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setPageBlackAndWhite') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'blackAndWhite'].includes(key)) ||
        typeof command['blackAndWhite'] !== 'boolean'
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet black-and-white flag is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setPageCopies') {
      const copies = command['copies'];
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'copies'].includes(key)) ||
        typeof copies !== 'number' ||
        !Number.isInteger(copies) ||
        copies < 1 ||
        copies > 32767
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet print copies are invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setPageDraft') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'draft'].includes(key)) ||
        typeof command['draft'] !== 'boolean'
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet draft quality flag is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setPageCellComments') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'cellComments'].includes(key)) ||
        !['none', 'asDisplayed', 'atEnd'].includes(String(command['cellComments']))
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet cell-comment printing is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setPageErrors') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'errors'].includes(key)) ||
        !['displayed', 'blank', 'dash'].includes(String(command['errors']))
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet error printing is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setHeaderFooterOddEven') {
      if (
        Object.keys(command).some(
          (key) => !['type', 'sheetId', 'differentOddEven'].includes(key)
        ) ||
        typeof command['differentOddEven'] !== 'boolean'
      )
        throw new OfficeError(
          'operationInvalid',
          'Spreadsheet odd/even header setting is invalid.'
        );
      return command as CellEdit;
    }
    if (command['type'] === 'setSheetPageBreakZoom') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'zoom'].includes(key)) ||
        typeof command['zoom'] !== 'number' ||
        !Number.isInteger(command['zoom']) ||
        command['zoom'] < 10 ||
        command['zoom'] > 400
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet page-break zoom is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setSheetPageLayoutZoom') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'zoomScale'].includes(key)) ||
        typeof command['zoomScale'] !== 'number' ||
        !Number.isInteger(command['zoomScale']) ||
        command['zoomScale'] < 10 ||
        command['zoomScale'] > 400
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet page-layout zoom is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setSheetNormalZoom') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'zoomScale'].includes(key)) ||
        typeof command['zoomScale'] !== 'number' ||
        !Number.isInteger(command['zoomScale']) ||
        command['zoomScale'] < 10 ||
        command['zoomScale'] > 400
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet view zoom is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setSheetRuler') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'show'].includes(key)) ||
        typeof command['show'] !== 'boolean'
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet ruler display is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setSheetZoomToFit') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'fit'].includes(key)) ||
        typeof command['fit'] !== 'boolean'
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet zoom-to-fit is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setSheetWhitespace') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'hide'].includes(key)) ||
        typeof command['hide'] !== 'boolean'
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet page whitespace is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setSheetViewMode') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'mode'].includes(key)) ||
        !['normal', 'pageLayout', 'pageBreakPreview'].includes(String(command['mode']))
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet view mode is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setSheetOutlineSymbols') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'show'].includes(key)) ||
        typeof command['show'] !== 'boolean'
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet outline symbols are invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setSheetRightToLeft') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'rightToLeft'].includes(key)) ||
        typeof command['rightToLeft'] !== 'boolean'
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet right-to-left layout is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setShowFormulas') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'show'].includes(key)) ||
        typeof command['show'] !== 'boolean'
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet formula display is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setSheetHeaders') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'show'].includes(key)) ||
        typeof command['show'] !== 'boolean'
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet header visibility is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setShowZeros') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'show'].includes(key)) ||
        typeof command['show'] !== 'boolean'
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet zero display is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setSheetZoom') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'zoomScale'].includes(key)) ||
        typeof command['zoomScale'] !== 'number' ||
        !Number.isInteger(command['zoomScale']) ||
        command['zoomScale'] < 10 ||
        command['zoomScale'] > 400
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet zoom scale is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setSheetGridlines') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'show'].includes(key)) ||
        typeof command['show'] !== 'boolean'
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet gridline visibility is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setFirstPageNumber') {
      const value = command['firstPageNumber'];
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'firstPageNumber'].includes(key)) ||
        (value !== undefined &&
          (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 9999))
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet first page number is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setPageOrder') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'order'].includes(key)) ||
        (command['order'] !== 'downThenOver' && command['order'] !== 'overThenDown')
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet page order is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setPageFit') {
      const width = command['width'];
      const height = command['height'];
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'width', 'height'].includes(key)) ||
        typeof width !== 'number' ||
        !Number.isInteger(width) ||
        width < 0 ||
        width > 99 ||
        typeof height !== 'number' ||
        !Number.isInteger(height) ||
        height < 0 ||
        height > 99 ||
        (width === 0 && height === 0)
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet fit-to-page values are invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setColumnPageBreak') {
      if (
        Object.keys(command).some(
          (key) => !['type', 'sheetId', 'columns', 'enabled'].includes(key)
        ) ||
        !Array.isArray(command['columns']) ||
        command['columns'].length === 0 ||
        command['columns'].some(
          (column) =>
            !Number.isInteger(column) || (column as number) < 1 || (column as number) > 16_384
        ) ||
        typeof command['enabled'] !== 'boolean'
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet column page break is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setRowPageBreak') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'rows', 'enabled'].includes(key)) ||
        !Array.isArray(command['rows']) ||
        command['rows'].length === 0 ||
        command['rows'].some(
          (row) => !Number.isInteger(row) || (row as number) < 1 || (row as number) > 1_048_576
        ) ||
        typeof command['enabled'] !== 'boolean'
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet row page break is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setPrintHeaderFooter') {
      if (
        Object.keys(command).some(
          (key) => !['type', 'sheetId', 'header', 'footer'].includes(key)
        ) ||
        (command['header'] === undefined && command['footer'] === undefined) ||
        (command['header'] !== undefined &&
          (typeof command['header'] !== 'string' || command['header'].length > 255)) ||
        (command['footer'] !== undefined &&
          (typeof command['footer'] !== 'string' || command['footer'].length > 255))
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet print header/footer is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setHeaderFooterFirstPage') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'differentFirst'].includes(key)) ||
        typeof command['differentFirst'] !== 'boolean'
      )
        throw new OfficeError(
          'operationInvalid',
          'Spreadsheet first-page header/footer is invalid.'
        );
      return command as CellEdit;
    }
    if (command['type'] === 'setHeaderFooterScaleWithDoc') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'scaleWithDoc'].includes(key)) ||
        typeof command['scaleWithDoc'] !== 'boolean'
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet header/footer scaling is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setHeaderFooterAlignWithMargins') {
      if (
        Object.keys(command).some(
          (key) => !['type', 'sheetId', 'alignWithMargins'].includes(key)
        ) ||
        typeof command['alignWithMargins'] !== 'boolean'
      )
        throw new OfficeError(
          'operationInvalid',
          'Spreadsheet header/footer alignment is invalid.'
        );
      return command as CellEdit;
    }
    if (command['type'] === 'setSheetAutoPageBreaks') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'autoPageBreaks'].includes(key)) ||
        typeof command['autoPageBreaks'] !== 'boolean'
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet automatic page breaks are invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setOutlineSummaryBelow') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'summaryBelow'].includes(key)) ||
        typeof command['summaryBelow'] !== 'boolean'
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet outline summary is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setOutlineSummaryRight') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'summaryRight'].includes(key)) ||
        typeof command['summaryRight'] !== 'boolean'
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet outline summary is invalid.');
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
    if (command['type'] === 'insertRows') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'atRow', 'count'].includes(key)) ||
        boundedInteger(command['atRow'], 1, 1_048_576) === null ||
        boundedInteger(command['count'], 1, 1_048_576) === null
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet row insertion is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'insertColumns') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'atCol', 'count'].includes(key)) ||
        boundedInteger(command['atCol'], 1, 16_384) === null ||
        boundedInteger(command['count'], 1, 16_384) === null
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet column insertion is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setHyperlink') {
      const url = command['url'];
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'cell', 'url'].includes(key)) ||
        typeof command['cell'] !== 'string' ||
        !cellPosition(command['cell']) ||
        (url !== null && (typeof url !== 'string' || !validHyperlinkTarget(url)))
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet hyperlink is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'deleteRows') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'atRow', 'count'].includes(key)) ||
        boundedInteger(command['atRow'], 1, 1_048_576) === null ||
        boundedInteger(command['count'], 1, 1_048_576) === null
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet row deletion is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'deleteColumns') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'atCol', 'count'].includes(key)) ||
        boundedInteger(command['atCol'], 1, 16_384) === null ||
        boundedInteger(command['count'], 1, 16_384) === null
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet column deletion is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setDefaultRowHeight') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'height'].includes(key)) ||
        typeof command['height'] !== 'number' ||
        !Number.isFinite(command['height']) ||
        command['height'] < 0 ||
        command['height'] > 409
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet default row height is invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setSheetZeroHeight') {
      if (
        Object.keys(command).some((key) => !['type', 'sheetId', 'zeroHeight'].includes(key)) ||
        typeof command['zeroHeight'] !== 'boolean'
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet zero-height rows are invalid.');
      return command as CellEdit;
    }
    if (command['type'] === 'setRowOutline' || command['type'] === 'setColumnOutline') {
      const isRow = command['type'] === 'setRowOutline';
      const target = isRow ? command['row'] : command['column'];
      const boundsOk =
        typeof target === 'string' &&
        (isRow ? rowBounds(target) !== null : columnBounds(target) !== null);
      if (
        Object.keys(command).some(
          (key) => !['type', 'sheetId', (isRow ? 'row' : 'column') as string, 'level'].includes(key)
        ) ||
        !boundsOk ||
        boundedInteger(command['level'], 0, 7) === null
      )
        throw new OfficeError('operationInvalid', 'Spreadsheet outline level is invalid.');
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

/** A workbook defined name: starts with a letter, underscore or backslash, then
 *  letters, digits, periods and underscores. It must not read as a cell
 *  reference (Excel rejects `A1`, `R1C1`, …). Length is capped at Excel's 255. */
function validDefinedName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    [...value].length >= 1 &&
    [...value].length <= 255 &&
    // Excel accepts a letter (any script), underscore or backslash to start,
    // then letters, digits, periods and underscores.
    /^[\p{L}_\\][\p{L}\p{N}_.\\]*$/u.test(value) &&
    cellPosition(value) === null &&
    !/^R\d*C\d*$/i.test(value)
  );
}

/** A defined name's target: a range/formula with no XML-breaking control
 *  characters, bounded to Excel's 8192-character formula limit. A leading `=`
 *  is allowed (and dropped when written). */
function validDefinedNameFormula(value: string): boolean {
  const body = value.startsWith('=') ? value.slice(1) : value;
  return body.trim() !== '' && [...body].length <= 8_192 && validCellText(body);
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

/** The comparison operators a numeric (whole/decimal) data validation accepts,
 *  matching the `operator` attribute Excel writes on `<dataValidation>`. */
const VALIDATION_OPERATORS = new Set([
  'between',
  'notBetween',
  'greaterThan',
  'lessThan',
  'greaterThanOrEqual',
  'lessThanOrEqual',
  'equal',
  'notEqual'
]);

/** A whole/decimal validation rule: a known operator, a finite value1, and for
 *  the two-between operators a finite value2 as well. */
function validValidationRule(command: Record<string, unknown>): boolean {
  const operator = command['operator'];
  if (typeof operator !== 'string' || !VALIDATION_OPERATORS.has(operator)) return false;
  const value1 = command['value1'];
  if (typeof value1 !== 'number' || !Number.isFinite(value1)) return false;
  if (operator !== 'between' && operator !== 'notBetween') return command['value2'] === undefined;
  const value2 = command['value2'];
  return typeof value2 === 'number' && Number.isFinite(value2);
}

/** A list-source reference: `$A$1:$A$10` on this sheet, `Data!$A$1:$A$10` or
 *  `'Q1 Data'!$A$1:$A$10` on another. Absolute markers are optional because
 *  Excel accepts both, but the address must be a cell range or a defined name
 *  and never a union, so a malformed token cannot reach `formula1`. */
function validListSource(source: unknown): boolean {
  if (typeof source !== 'string') return false;
  const trimmed = source.trim();
  if (!trimmed || [...trimmed].length > 255 || !validCellText(trimmed)) return false;
  if (trimmed.startsWith('=')) return false;
  return listSourceAddress(trimmed) !== null;
}

/** Split a list source into its sheet qualifier (absent for this sheet) and its
 *  address, or return null when the text is not a plain A1 range. */
function listSourceAddress(source: string): { sheet?: string; address: string } | null {
  const text = source.trim();
  let rest = text;
  let sheet: string | undefined;
  if (rest.startsWith("'")) {
    let index = 1;
    let name = '';
    let closed = false;
    while (index < rest.length) {
      if (rest[index] === "'") {
        if (rest[index + 1] === "'") {
          name += "'";
          index += 2;
          continue;
        }
        index += 1;
        closed = true;
        break;
      }
      name += rest[index];
      index += 1;
    }
    if (!closed || !name || rest[index] !== '!') return null;
    sheet = name;
    rest = rest.slice(index + 1);
  } else {
    const bang = rest.lastIndexOf('!');
    if (bang >= 0) {
      const name = rest.slice(0, bang);
      if (!/^[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_.\u0080-\uFFFF]*$/.test(name)) return null;
      sheet = name;
      rest = rest.slice(bang + 1);
    }
  }
  // A3:B7 style only: no unions, no whole-row/column spans, no stray operators.
  const range = /^(\$?[A-Za-z]{1,3}\$?[1-9]\d*):(\$?[A-Za-z]{1,3}\$?[1-9]\d*)$/.exec(rest);
  if (!range) return null;
  // rangeBounds parses plain A1 (no `$` markers); strip them for the bounds
  // check but keep the address as written so absolute references stay intact.
  if (!rangeBounds(rest.replaceAll('$', ''))) return null;
  return sheet === undefined ? { address: rest } : { sheet, address: rest };
}

/** A hyperlink target: an http(s)/mailto URL, a `#`-prefixed internal jump, or
 *  a `file:` link. Whitespace and control characters would corrupt the
 *  relationship Target or the `location` attribute, so they are refused. */
function validHyperlinkTarget(value: string): boolean {
  if (!value || [...value].length > 2083 || /\s/.test(value) || !validCellText(value)) return false;
  if (value.startsWith('#')) return value.length > 1;
  return /^(?:https?:|mailto:|file:)/i.test(value);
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

function cellStringText(container: XmlElement): string {
  let value = '';
  for (const node of container.children) {
    if (node.kind !== 'element' || node.ns !== SHEET) continue;
    if (node.localName === 't') value += text(node);
    else if (node.localName === 'r') {
      const runText = child(node, 't');
      if (runText) value += text(runText);
    }
  }
  return value;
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

/** Shift one A1 token (optionally absolute with `$`) or `A1:B2` range by an
 *  insert of `count` rows at `at`. Rows at or below `at` move down; a range
 *  straddling `at` grows to absorb the new rows. Returns null when a token is
 *  unparseable or a result overflows the sheet, so the caller refuses rather
 *  than writing a bad address. Only the row axis is handled here. */
function shiftReferenceRows(ref: string, at: number, count: number): string | null {
  const parts = ref.split(':');
  if (parts.length > 2) return null;
  const parse = (
    token: string
  ): { absCol: string; col: string; absRow: string; row: number } | null => {
    const match = /^(\$?)([A-Za-z]{1,3})(\$?)([1-9]\d{0,6})$/.exec(token);
    if (!match) return null;
    const column = columnPosition(match[2]!);
    const row = Number(match[4]);
    if (column === null || !Number.isInteger(row) || row < 1 || row > 1_048_576) return null;
    return { absCol: match[1]!, col: match[2]!, absRow: match[3]!, row };
  };
  const lo = parse(parts[0]!);
  const hi = parts.length === 2 ? parse(parts[1]!) : lo;
  if (!lo || !hi) return null;
  // Rows at or below the insert point move down. A range that straddles `at`
  // keeps its top and grows its bottom to absorb the inserted rows, which is
  // exactly what shifting each endpoint independently does.
  const shift = (row: number): number => (row >= at ? row + count : row);
  const newLo = shift(lo.row);
  const newHi = shift(hi.row);
  if (newLo > 1_048_576 || newHi > 1_048_576) return null;
  const token = (absCol: string, col: string, absRow: string, row: number): string =>
    `${absCol}${col}${absRow}${row}`;
  const head = token(lo.absCol, lo.col, lo.absRow, newLo);
  return parts.length === 2 ? `${head}:${token(hi.absCol, hi.col, hi.absRow, newHi)}` : head;
}

/** Shift a whitespace-separated `sqref` list, returning null if any token fails. */
function shiftSqrefRows(value: string, at: number, count: number): string | null {
  const tokens = value
    .trim()
    .split(/\s+/)
    .filter((token) => token !== '');
  if (!tokens.length) return null;
  const shifted: string[] = [];
  for (const token of tokens) {
    const next = shiftReferenceRows(token, at, count);
    if (next === null) return null;
    shifted.push(next);
  }
  return shifted.join(' ');
}

/** The column-axis twin of shiftReferenceRows: shift one A1 token (optionally
 *  absolute) or `A1:B2` range by an insert of `count` columns at `at`. Columns
 *  at or right of `at` move right; a range straddling `at` grows to absorb the
 *  new columns. Returns null when a token is unparseable or a result overflows
 *  the sheet, so the caller refuses rather than writing a bad address. */
function shiftReferenceColumns(ref: string, at: number, count: number): string | null {
  const parts = ref.split(':');
  if (parts.length > 2) return null;
  const parse = (
    token: string
  ): { absCol: string; col: string; absRow: string; row: number } | null => {
    const match = /^(\$?)([A-Za-z]{1,3})(\$?)([1-9]\d{0,6})$/.exec(token);
    if (!match) return null;
    const column = columnPosition(match[2]!);
    const row = Number(match[4]);
    if (column === null || !Number.isInteger(row) || row < 1 || row > 1_048_576) return null;
    return { absCol: match[1]!, col: match[2]!, absRow: match[3]!, row };
  };
  const lo = parse(parts[0]!);
  const hi = parts.length === 2 ? parse(parts[1]!) : lo;
  if (!lo || !hi) return null;
  const shift = (column: number): number => (column >= at ? column + count : column);
  const newLo = shift(columnPosition(lo.col)!);
  const newHi = shift(columnPosition(hi.col)!);
  if (newLo > 16_384 || newHi > 16_384) return null;
  const letters = (column: number): string => cellName(1, column).replace(/[0-9]+$/, '');
  const token = (absCol: string, column: number, absRow: string, row: number): string =>
    `${absCol}${letters(column)}${absRow}${row}`;
  const head = token(lo.absCol, newLo, lo.absRow, lo.row);
  return parts.length === 2 ? `${head}:${token(hi.absCol, newHi, hi.absRow, hi.row)}` : head;
}

/** Shift a whitespace-separated `sqref` list on the column axis. */
function shiftSqrefColumns(value: string, at: number, count: number): string | null {
  const tokens = value
    .trim()
    .split(/\s+/)
    .filter((token) => token !== '');
  if (!tokens.length) return null;
  const shifted: string[] = [];
  for (const token of tokens) {
    const next = shiftReferenceColumns(token, at, count);
    if (next === null) return null;
    shifted.push(next);
  }
  return shifted.join(' ');
}

/** The inverse of shifting: contract one A1 token or `A1:B2` range after
 *  `count` rows/columns are deleted starting at `at` (1-based, inclusive).
 *  Returns `{ kind: 'drop' }` when the whole reference falls inside the
 *  deleted band, otherwise `{ kind: 'keep', ref }` with the surviving span
 *  (a straddling range shrinks; a range past the band moves left/up by
 *  `count`). Only one axis is read, selected by `axis`. */
function shrinkReference(
  ref: string,
  at: number,
  count: number,
  axis: 'row' | 'column'
): { kind: 'drop' } | { kind: 'keep'; ref: string } {
  const parts = ref.split(':');
  if (parts.length > 2) return { kind: 'keep', ref };
  const parse = (
    token: string
  ): { absCol: string; col: string; absRow: string; row: number } | null => {
    const match = /^(\$?)([A-Za-z]{1,3})(\$?)([1-9]\d{0,6})$/.exec(token);
    if (!match) return null;
    const column = columnPosition(match[2]!);
    const row = Number(match[4]);
    if (column === null || !Number.isInteger(row) || row < 1 || row > 1_048_576) return null;
    return { absCol: match[1]!, col: match[2]!, absRow: match[3]!, row };
  };
  const lo = parse(parts[0]!);
  const hi = parts.length === 2 ? parse(parts[1]!) : lo;
  if (!lo || !hi) return { kind: 'keep', ref };
  const loValue = axis === 'row' ? lo.row : columnPosition(lo.col)!;
  const hiValue = axis === 'row' ? hi.row : columnPosition(hi.col)!;
  const bandEnd = at + count - 1;
  // Wholly before the band, or wholly after it: move by `count` when after.
  if (hiValue < at || loValue > bandEnd) {
    const delta = loValue > bandEnd ? -count : 0;
    const rebuild = (token: typeof lo, value: number): string =>
      axis === 'row'
        ? `${token.absCol}${token.col}${token.absRow}${value}`
        : `${token.absCol}${cellName(1, value).replace(/[0-9]+$/, '')}${token.absRow}${token.row}`;
    const head = rebuild(lo, loValue + delta);
    return {
      kind: 'keep',
      ref: parts.length === 2 ? `${head}:${rebuild(hi, hiValue + delta)}` : head
    };
  }
  // Wholly inside the band: the reference disappears.
  if (loValue >= at && hiValue <= bandEnd) return { kind: 'drop' };
  // Straddles: the top/left edge stays (or pins to `at`), the bottom/right
  // edge shrinks by `count` if it lies past the band, else to `at-1`.
  const newLo = loValue < at ? loValue : at;
  const newHi = hiValue > bandEnd ? hiValue - count : Math.min(hiValue, at - 1);
  if (newHi < newLo) return { kind: 'drop' };
  const rebuild = (token: typeof lo, value: number): string =>
    axis === 'row'
      ? `${token.absCol}${token.col}${token.absRow}${value}`
      : `${token.absCol}${cellName(1, value).replace(/[0-9]+$/, '')}${token.absRow}${token.row}`;
  const head = rebuild(lo, newLo);
  return {
    kind: 'keep',
    ref: parts.length === 2 ? `${head}:${rebuild(hi, newHi)}` : head
  };
}

/** Contract a whitespace-separated `sqref` list; tokens that fall wholly
 *  inside the deleted band are removed. Returns `dropped: true` when no token
 *  survives, so the caller can delete the whole element. */
function shrinkSqref(
  value: string,
  at: number,
  count: number,
  axis: 'row' | 'column'
): { dropped: boolean; value: string } {
  const tokens = value
    .trim()
    .split(/\s+/)
    .filter((token) => token !== '');
  const kept: string[] = [];
  for (const token of tokens) {
    const result = shrinkReference(token, at, count, axis);
    if (result.kind === 'keep') kept.push(result.ref);
  }
  return { dropped: kept.length === 0, value: kept.join(' ') };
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
  return items.map(cellStringText);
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
        ['strike', 'strike']
      ] as const) {
        const value = flag(child(font, local));
        if (value !== undefined) view[field] = value;
      }
      const underline = child(font, 'u');
      if (underline) {
        const style = attr(underline, 'val');
        if (style === 'none') view['underline'] = false;
        else if (style === 'double' || style === 'doubleAccounting') view['doubleUnderline'] = true;
        else view['underline'] = true;
      }
      const sizeElement = child(font, 'sz');
      const size = sizeElement ? Number(attr(sizeElement, 'val')) : NaN;
      if (Number.isFinite(size) && size > 0) view['fontSizePt'] = size;
      const name = child(font, 'name');
      if (name && attr(name, 'val')) view['fontName'] = attr(name, 'val');
      const textColor = color(child(font, 'color'));
      if (textColor) view['textColor'] = textColor;
      const verticalAlign = child(font, 'vertAlign');
      const vertical = verticalAlign ? attr(verticalAlign, 'val') : undefined;
      if (vertical === 'superscript' || vertical === 'subscript') view['vertAlign'] = vertical;
    }
    const fill = fills[componentId('fillId', 'applyFill')];
    const pattern = fill ? child(fill, 'patternFill') : undefined;
    const patternType = pattern ? attr(pattern, 'patternType') : undefined;
    if (pattern && patternType && patternType !== 'none') {
      const fillColor = color(child(pattern, 'fgColor'));
      if (fillColor) view['fillColor'] = fillColor;
      if (patternType !== 'solid') view['fillPattern'] = patternType;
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
      const indent = attr(alignment, 'indent');
      if (indent !== undefined) {
        const value = Number(indent);
        if (Number.isInteger(value) && value > 0 && value <= 250) view['indent'] = value;
      }
      const shrink = attr(alignment, 'shrinkToFit');
      if (shrink !== undefined) view['shrinkToFit'] = !['0', 'false'].includes(shrink);
      const readingOrder = attr(alignment, 'readingOrder');
      if (readingOrder !== undefined) {
        const value = Number(readingOrder);
        if ([0, 1, 2].includes(value)) view['readingOrder'] = value;
      }
    }
    const protection = child(owner('applyProtection'), 'protection');
    if (protection) {
      const locked = attr(protection, 'locked');
      if (locked !== undefined) view['locked'] = !['0', 'false'].includes(locked);
      const hidden = attr(protection, 'hidden');
      if (hidden !== undefined) view['formulaHidden'] = !['0', 'false'].includes(hidden);
    }
    const border = borders[componentId('borderId', 'applyBorder')];
    if (border) {
      const known = ['thin', 'medium', 'thick', 'dashed', 'dotted', 'double'];
      const edges: Record<string, string> = {};
      let present: string | undefined;
      for (const edge of ['left', 'right', 'top', 'bottom']) {
        const side = child(border, edge);
        const style = side && attr(side, 'style');
        if (!style || !known.includes(style)) continue;
        present ??= style;
        const ink = color(child(side, 'color'));
        edges[edge] = ink ? `${style} ${ink}` : style;
      }
      if (present) {
        view['border'] = present;
        const drawn = Object.values(edges);
        if (drawn.length < 4 || drawn.some((edge) => edge !== present)) view['borderEdges'] = edges;
      }
      const diagonal = child(border, 'diagonal');
      const drawn = diagonal && attr(diagonal, 'style') && attr(diagonal, 'style') !== 'none';
      if (drawn) {
        const up = ['1', 'true'].includes(attr(border, 'diagonalUp') ?? '');
        const down = ['1', 'true'].includes(attr(border, 'diagonalDown') ?? '');
        if (up && down) view['diagonalBorder'] = 'both';
        else if (up) view['diagonalBorder'] = 'up';
        else if (down) view['diagonalBorder'] = 'down';
      }
    }
    const numberId = componentId('numFmtId', 'applyNumberFormat');
    if (numberFormats.has(numberId)) view['numberFormat'] = numberFormats.get(numberId);
    else view['numberFormatId'] = numberId;
    return view;
  });
}

/** The worksheet's relationship part, e.g. `xl/worksheets/_rels/sheet1.xml.rels`. */
function sheetRelsPath(entry: SheetEntry): string {
  return `xl/worksheets/_rels/${posix.basename(entry.part)}.rels`;
}

/** The URL or internal target of a `<hyperlink>`: an external link points at a
 *  relationship by `r:id` (whose Target is the URL, or a `#fragment` internal
 *  jump), while an in-workbook link carries its destination in `location`. */
function hyperlinkTarget(
  link: XmlElement,
  relations: Map<string, { target: string; external: boolean }>
): string | undefined {
  const relationId = attr(link, 'id', REL);
  const relation = relationId ? relations.get(relationId) : undefined;
  const location = attr(link, 'location');
  if (location) {
    if (relation?.external && relation.target.startsWith('#')) {
      // A `#Sheet!A1` internal target lives on the relationship; keep its form.
      return relation.target;
    }
    return `#${location}`;
  }
  if (relation) return relation.target;
  return undefined;
}

/** Copy each `<hyperlink ref>`'s target onto the covered cells. A ref is a
 *  single cell or an `A1:B2` range; only cells the engine already materialized
 *  (non-empty) receive the link. */
function applyCellHyperlinks(
  root: XmlElement,
  archive: OoxmlPackage,
  entry: SheetEntry,
  cells: SheetCell[]
): void {
  const hyperlinks = child(root, 'hyperlinks');
  if (!hyperlinks) return;
  const relations = new Map<string, { target: string; external: boolean }>();
  const relsPart = sheetRelsPath(entry);
  if (archive.has(relsPart)) {
    const relsRoot = parseXml(archive.part(relsPart));
    if (relsRoot.ns === PACKAGE_REL && relsRoot.localName === 'Relationships')
      for (const relation of directChildren(relsRoot, PACKAGE_REL, 'Relationship')) {
        const id = attr(relation, 'Id');
        const target = attr(relation, 'Target');
        if (id && target)
          relations.set(id, {
            target,
            external: attr(relation, 'TargetMode') === 'External'
          });
      }
  }
  for (const link of directChildren(hyperlinks, SHEET, 'hyperlink')) {
    const ref = attr(link, 'ref');
    const bounds = ref ? rangeBounds(ref) : null;
    const target = hyperlinkTarget(link, relations);
    if (!bounds || !target) continue;
    for (const cell of cells) {
      if (
        cell.row >= bounds.top &&
        cell.row <= bounds.bottom &&
        cell.column >= bounds.left &&
        cell.column <= bounds.right
      )
        cell.hyperlink = target;
    }
  }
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
        const inline = child(cell, 'is');
        value = inline ? cellStringText(inline) : '';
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
  applyCellHyperlinks(root, archive, entry, cells);
  const mergedCells = child(root, 'mergeCells')
    ? directChildren(child(root, 'mergeCells')!, SHEET, 'mergeCell').map(
        (element) => attr(element, 'ref') ?? ''
      )
    : [];
  const autoFilterRef = child(root, 'autoFilter');
  const autoFilter = autoFilterRef ? attr(autoFilterRef, 'ref') : undefined;
  const filterColumns = autoFilterRef ? parseFilterColumns(autoFilterRef) : [];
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
  const orientation = attr(child(root, 'pageSetup') ?? root, 'orientation');
  const pageOrientation =
    orientation === 'landscape' || orientation === 'portrait' ? orientation : undefined;
  const paperCode = attr(child(root, 'pageSetup') ?? root, 'paperSize');
  const paperSize = paperCode ? PAPER_SIZE_CODES[paperCode] : undefined;
  const marginNode = child(root, 'pageMargins');
  const margin = (key: string) => Number(attr(marginNode ?? root, key));
  const margins = ['left', 'right', 'top', 'bottom'].map(margin);
  const headerMargin = marginNode ? attr(marginNode, 'header') : undefined;
  const footerMargin = marginNode ? attr(marginNode, 'footer') : undefined;
  const pageMargins =
    marginNode && margins.every((value) => Number.isFinite(value))
      ? {
          left: margins[0]!,
          right: margins[1]!,
          top: margins[2]!,
          bottom: margins[3]!,
          ...(headerMargin !== undefined && Number.isFinite(Number(headerMargin))
            ? { header: Number(headerMargin) }
            : {}),
          ...(footerMargin !== undefined && Number.isFinite(Number(footerMargin))
            ? { footer: Number(footerMargin) }
            : {})
        }
      : undefined;
  const printNode = child(root, 'printOptions');
  const flag = (key: string) => {
    const value = printNode ? attr(printNode, key) : undefined;
    return value === undefined ? undefined : ['1', 'true'].includes(value);
  };
  const printFlags = [
    'gridLines',
    'headings',
    'horizontalCentered',
    'verticalCentered',
    'leftToRight'
  ] as const;
  const printOptions =
    printNode && printFlags.some((key) => flag(key) !== undefined)
      ? Object.fromEntries(
          printFlags.filter((key) => flag(key) !== undefined).map((key) => [key, flag(key)!])
        )
      : undefined;
  const scale = Number(attr(child(root, 'pageSetup') ?? root, 'scale'));
  const pageScale = Number.isInteger(scale) && scale >= 10 && scale <= 400 ? scale : undefined;
  const blackFlag = attr(child(root, 'pageSetup') ?? root, 'blackAndWhite');
  const printBlackAndWhite =
    blackFlag === undefined ? undefined : ['1', 'true'].includes(blackFlag);
  const copiesValue = Number(attr(child(root, 'pageSetup') ?? root, 'copies'));
  const printCopies =
    Number.isInteger(copiesValue) && copiesValue >= 1 && copiesValue <= 32767
      ? copiesValue
      : undefined;
  const draftFlag = attr(child(root, 'pageSetup') ?? root, 'draft');
  const printDraft = draftFlag === undefined ? undefined : ['1', 'true'].includes(draftFlag);
  const cellCommentsFlag = attr(child(root, 'pageSetup') ?? root, 'cellComments');
  const printCellComments =
    cellCommentsFlag === 'asDisplayed' ||
    cellCommentsFlag === 'atEnd' ||
    cellCommentsFlag === 'none'
      ? cellCommentsFlag
      : undefined;
  const errorsFlag = attr(child(root, 'pageSetup') ?? root, 'errors');
  const printErrors =
    errorsFlag === 'blank' || errorsFlag === 'dash' || errorsFlag === 'displayed'
      ? errorsFlag
      : undefined;
  const pageBreakZoomValue = view ? Number(attr(view, 'zoomScaleSheetLayoutView')) : NaN;
  const pageBreakZoom =
    Number.isInteger(pageBreakZoomValue) && pageBreakZoomValue >= 10 && pageBreakZoomValue <= 400
      ? pageBreakZoomValue
      : undefined;
  const pageZoomValue = view ? Number(attr(view, 'zoomScalePageLayoutView')) : NaN;
  const zoomScalePageLayoutView =
    Number.isInteger(pageZoomValue) && pageZoomValue >= 10 && pageZoomValue <= 400
      ? pageZoomValue
      : undefined;
  const normalZoomValue = view ? Number(attr(view, 'zoomScaleNormalView')) : NaN;
  const zoomScaleNormalView =
    Number.isInteger(normalZoomValue) && normalZoomValue >= 10 && normalZoomValue <= 400
      ? normalZoomValue
      : undefined;
  const rulerFlag = view ? attr(view, 'showRuler') : undefined;
  const showRuler = rulerFlag === undefined ? undefined : ['1', 'true'].includes(rulerFlag);
  const zoomToFitFlag = view ? attr(view, 'zoomToFit') : undefined;
  const zoomToFit = zoomToFitFlag === undefined ? undefined : ['1', 'true'].includes(zoomToFitFlag);
  const whitespaceFlag = view ? attr(view, 'showWhiteSpace') : undefined;
  const hideWhitespace =
    whitespaceFlag === undefined ? undefined : ['0', 'false'].includes(whitespaceFlag);
  const viewModeFlag = view ? attr(view, 'view') : undefined;
  const viewMode =
    viewModeFlag === 'pageLayout' || viewModeFlag === 'pageBreakPreview'
      ? viewModeFlag
      : viewModeFlag === 'normal'
        ? 'normal'
        : undefined;
  const outlineFlag = view ? attr(view, 'showOutlineSymbols') : undefined;
  const outlineSymbols =
    outlineFlag === undefined ? undefined : !['0', 'false'].includes(outlineFlag);
  const rtlFlag = view ? attr(view, 'rightToLeft') : undefined;
  const rightToLeft = rtlFlag === undefined ? undefined : ['1', 'true'].includes(rtlFlag);
  const formulasFlag = view ? attr(view, 'showFormulas') : undefined;
  const showFormulas =
    formulasFlag === undefined ? undefined : ['1', 'true'].includes(formulasFlag);
  const headersFlag = view ? attr(view, 'showRowColHeaders') : undefined;
  const showRowColHeaders =
    headersFlag === undefined ? undefined : !['0', 'false'].includes(headersFlag);
  const zerosFlag = view ? attr(view, 'showZeros') : undefined;
  const showZeros = zerosFlag === undefined ? undefined : !['0', 'false'].includes(zerosFlag);
  const zoom = Number(view ? attr(view, 'zoomScale') : NaN);
  const zoomScale = Number.isInteger(zoom) && zoom >= 10 && zoom <= 400 ? zoom : undefined;
  const gridFlag = view ? attr(view, 'showGridLines') : undefined;
  const showGridLines = gridFlag === undefined ? undefined : !['0', 'false'].includes(gridFlag);
  const setupNode = child(root, 'pageSetup');
  const firstNumberAttr = setupNode ? attr(setupNode, 'firstPageNumber') : undefined;
  const firstNumber = Number(firstNumberAttr);
  const useFirstNumber = setupNode ? attr(setupNode, 'useFirstPageNumber') : undefined;
  const firstPageNumber =
    ['1', 'true'].includes(useFirstNumber ?? '') &&
    Number.isInteger(firstNumber) &&
    firstNumber >= 1
      ? firstNumber
      : undefined;
  const order = attr(child(root, 'pageSetup') ?? root, 'pageOrder');
  const pageOrder = order === 'downThenOver' || order === 'overThenDown' ? order : undefined;
  const setupProperties = sheetPr ? child(sheetPr, 'pageSetUpPr') : undefined;
  const fitToPage = setupProperties ? attr(setupProperties, 'fitToPage') : undefined;
  const autoBreaksFlag = setupProperties ? attr(setupProperties, 'autoPageBreaks') : undefined;
  const autoPageBreaks =
    autoBreaksFlag === undefined ? undefined : ['1', 'true'].includes(autoBreaksFlag);
  const outlineProperties = sheetPr ? child(sheetPr, 'outlinePr') : undefined;
  const summaryBelowFlag = outlineProperties ? attr(outlineProperties, 'summaryBelow') : undefined;
  const outlineSummaryBelow =
    summaryBelowFlag === undefined ? undefined : ['1', 'true'].includes(summaryBelowFlag);
  const summaryRightFlag = outlineProperties ? attr(outlineProperties, 'summaryRight') : undefined;
  const outlineSummaryRight =
    summaryRightFlag === undefined ? undefined : ['1', 'true'].includes(summaryRightFlag);
  const fitWidth = Number(attr(child(root, 'pageSetup') ?? root, 'fitToWidth') ?? 1);
  const fitHeight = Number(attr(child(root, 'pageSetup') ?? root, 'fitToHeight'));
  const pageFit =
    ['1', 'true'].includes(fitToPage ?? '') &&
    Number.isInteger(fitWidth) &&
    fitWidth >= 0 &&
    Number.isInteger(fitHeight) &&
    fitHeight >= 0
      ? { width: fitWidth, height: fitHeight }
      : undefined;
  const colBreaksNode = child(root, 'colBreaks');
  const columnPageBreaks = colBreaksNode
    ? [
        ...new Set(
          directChildren(colBreaksNode, SHEET, 'brk')
            .map((brk) => Number(attr(brk, 'id')))
            .filter((id) => Number.isInteger(id) && id > 0 && id <= 16_384)
        )
      ].sort((a, b) => a - b)
    : [];
  const rowBreaksNode = child(root, 'rowBreaks');
  const rowPageBreaks = rowBreaksNode
    ? directChildren(rowBreaksNode, SHEET, 'brk')
        .map((brk) => Number(attr(brk, 'id')))
        .filter((id) => Number.isInteger(id) && id > 0 && id <= 1_048_576)
        .sort((a, b) => a - b)
    : [];
  const uniqueRowBreaks = [...new Set(rowPageBreaks)];
  const headerFooterNode = child(root, 'headerFooter');
  const oddEvenFlag = headerFooterNode ? attr(headerFooterNode, 'differentOddEven') : undefined;
  const printDifferentOddEven =
    oddEvenFlag === undefined ? undefined : ['1', 'true'].includes(oddEvenFlag);
  const headerText = headerFooterNode ? child(headerFooterNode, 'oddHeader') : undefined;
  const footerText = headerFooterNode ? child(headerFooterNode, 'oddFooter') : undefined;
  const printHeaderFooter =
    headerText || footerText
      ? {
          ...(headerText ? { header: text(headerText) } : {}),
          ...(footerText ? { footer: text(footerText) } : {})
        }
      : undefined;
  const firstFlag = headerFooterNode ? attr(headerFooterNode, 'differentFirst') : undefined;
  const printDifferentFirst =
    firstFlag === undefined ? undefined : ['1', 'true'].includes(firstFlag);
  const scaleFlag = headerFooterNode ? attr(headerFooterNode, 'scaleWithDoc') : undefined;
  const printHeaderScalesWithDoc =
    scaleFlag === undefined ? undefined : ['1', 'true'].includes(scaleFlag);
  const alignFlag = headerFooterNode ? attr(headerFooterNode, 'alignWithMargins') : undefined;
  const printHeaderAlignWithMargins =
    alignFlag === undefined ? undefined : ['1', 'true'].includes(alignFlag);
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
    ...(pageOrientation ? { pageOrientation } : {}),
    ...(paperSize ? { paperSize } : {}),
    ...(pageMargins ? { pageMargins } : {}),
    ...(printOptions ? { printOptions } : {}),
    ...(pageScale ? { pageScale } : {}),
    ...(printBlackAndWhite !== undefined ? { printBlackAndWhite } : {}),
    ...(printCopies ? { printCopies } : {}),
    ...(printDraft !== undefined ? { printDraft } : {}),
    ...(printCellComments ? { printCellComments } : {}),
    ...(printErrors ? { printErrors } : {}),
    ...(printDifferentOddEven !== undefined ? { printDifferentOddEven } : {}),
    ...(pageBreakZoom ? { pageBreakZoom } : {}),
    ...(zoomScalePageLayoutView ? { zoomScalePageLayoutView } : {}),
    ...(zoomScaleNormalView ? { zoomScaleNormalView } : {}),
    ...(showRuler !== undefined ? { showRuler } : {}),
    ...(zoomToFit !== undefined ? { zoomToFit } : {}),
    ...(hideWhitespace !== undefined ? { hideWhitespace } : {}),
    ...(viewMode ? { viewMode } : {}),
    ...(outlineSymbols !== undefined ? { outlineSymbols } : {}),
    ...(rightToLeft !== undefined ? { rightToLeft } : {}),
    ...(showFormulas !== undefined ? { showFormulas } : {}),
    ...(showRowColHeaders !== undefined ? { showRowColHeaders } : {}),
    ...(showZeros !== undefined ? { showZeros } : {}),
    ...(zoomScale ? { zoomScale } : {}),
    ...(showGridLines !== undefined ? { showGridLines } : {}),
    ...(firstPageNumber ? { firstPageNumber } : {}),
    ...(pageOrder ? { pageOrder } : {}),
    ...(pageFit ? { pageFit } : {}),
    ...(columnPageBreaks.length ? { columnPageBreaks } : {}),
    ...(uniqueRowBreaks.length ? { rowPageBreaks: uniqueRowBreaks } : {}),
    ...(printHeaderFooter ? { printHeaderFooter } : {}),
    ...(printDifferentFirst !== undefined ? { printDifferentFirst } : {}),
    ...(printHeaderScalesWithDoc !== undefined ? { printHeaderScalesWithDoc } : {}),
    ...(printHeaderAlignWithMargins !== undefined ? { printHeaderAlignWithMargins } : {}),
    ...(autoPageBreaks !== undefined ? { autoPageBreaks } : {}),
    ...(outlineSummaryBelow !== undefined ? { outlineSummaryBelow } : {}),
    ...(outlineSummaryRight !== undefined ? { outlineSummaryRight } : {}),
    ...(autoFilter ? { autoFilter } : {}),
    ...(filterColumns.length ? { filterColumns } : {}),
    ...(tabColor ? { tabColor } : {}),
    ...(tabColored ? { tabColored } : {})
  };
}

/** Parse `<autoFilter><filterColumn colId=N><filters><filter val=V/></filters>`.
 *  Only value-list filters are read here; custom/number/date criteria are left
 *  for a later phase and simply contribute no column (no rows hidden by them). */
function parseFilterColumns(autoFilter: XmlElement): FilterColumn[] {
  const columns: FilterColumn[] = [];
  for (const column of directChildren(autoFilter, SHEET, 'filterColumn')) {
    const colId = Number(attr(column, 'colId'));
    if (!Number.isInteger(colId) || colId < 0) continue;
    const filters = child(column, 'filters');
    if (!filters) continue;
    const values = directChildren(filters, SHEET, 'filter').map(
      (filter) => attr(filter, 'val') ?? ''
    );
    if (['1', 'true'].includes(attr(filters, 'blank') ?? '') && !values.includes(''))
      values.push('');
    if (values.length > 0) columns.push({ colId, values });
  }
  return columns;
}

/** Rows inside the autoFilter range whose cell in any filtered column is not
 *  among that column's accepted values. The range's first row is the header and
 *  is never hidden. A blank accepted value matches an empty cell. */
function filterHiddenRows(sheet: ParsedSheet): number[] {
  const bounds = sheet.autoFilter ? rangeBounds(sheet.autoFilter) : null;
  if (!bounds || !sheet.filterColumns?.length) return [];
  const hidden: number[] = [];
  for (let row = bounds.top + 1; row <= bounds.bottom; row += 1) {
    for (const column of sheet.filterColumns) {
      const cellColumn = bounds.left + column.colId;
      const cell = sheet.cells.find((item) => item.row === row && item.column === cellColumn);
      const value = cell ? cell.value : '';
      const accepted = column.values.some((item) => (item === '' ? value === '' : item === value));
      if (!accepted) {
        hidden.push(row);
        break;
      }
    }
  }
  return hidden;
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

/** Print titles keyed by sheet index (localSheetId). The workbook
 *  `_xlnm.Print_Titles` value lists repeated rows (`'Data'!$1:$2`) and/or
 *  columns (`'Data'!$A:$B`); expose them as the sheet view's row/column ranges. */
function printTitleViews(archive: OoxmlPackage): Map<number, { rows?: string; columns?: string }> {
  const result = new Map<number, { rows?: string; columns?: string }>();
  const names = child(parseXml(archive.part('xl/workbook.xml')), 'definedNames');
  if (!names) return result;
  for (const element of directChildren(names, SHEET, 'definedName')) {
    if (attr(element, 'name') !== '_xlnm.Print_Titles') continue;
    const index = Number(attr(element, 'localSheetId'));
    if (!Number.isInteger(index) || index < 0) continue;
    const titles: { rows?: string; columns?: string } = {};
    for (const part of text(element).trim().split(',')) {
      const match = /!\$?([0-9]+):\$?([0-9]+)$/.exec(part);
      const columnMatch = /!\$?([A-Za-z]{1,3}):\$?([A-Za-z]{1,3})$/.exec(part);
      if (match) titles.rows = `${match[1]}:${match[2]}`;
      else if (columnMatch)
        titles.columns = `${columnMatch[1]!.toUpperCase()}:${columnMatch[2]!.toUpperCase()}`;
    }
    if (titles.rows || titles.columns) result.set(index, titles);
  }
  return result;
}

/** Print areas keyed by sheet index (localSheetId). The workbook `_xlnm.Print_Area`
 *  name stores `'Sheet1'!$A$1:$D$20`; the range portion is what a sheet view
 *  exposes. Only ranges on the sheet that owns the name are read. */
function printAreaViews(archive: OoxmlPackage): Map<number, string> {
  const result = new Map<number, string>();
  const names = child(parseXml(archive.part('xl/workbook.xml')), 'definedNames');
  if (!names) return result;
  for (const element of directChildren(names, SHEET, 'definedName')) {
    if (attr(element, 'name') !== '_xlnm.Print_Area') continue;
    const index = Number(attr(element, 'localSheetId'));
    if (!Number.isInteger(index) || index < 0) continue;
    const match = /!(\$?[A-Za-z]{1,3}\$?[0-9]+):(\$?[A-Za-z]{1,3}\$?[0-9]+)$/.exec(
      text(element).trim()
    );
    if (!match) continue;
    const bounds = rangeBounds(`${match[1]}:${match[2]}`.replaceAll('$', ''));
    if (!bounds) continue;
    result.set(
      index,
      `${cellName(bounds.top, bounds.left)}:${cellName(bounds.bottom, bounds.right)}`
    );
  }
  return result;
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

function columnMarkup(
  element: XmlElement,
  changes: Record<string, string>,
  removed: readonly string[] = []
): string {
  const open = openMarkupWithout(element, removed, changes);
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
  defaultColumnWidth: number;
  defaultRowHeight: number;
  zeroHeight?: boolean;
  hiddenColumns?: string[];
  hiddenRows?: number[];
} {
  const root = parseXml(source);
  const defaults = child(root, 'sheetFormatPr');
  const defaultColumn = Number(attr(defaults ?? root, 'defaultColWidth') ?? 8.43);
  const defaultRow = Number(attr(defaults ?? root, 'defaultRowHeight') ?? 15);
  if (!Number.isFinite(defaultColumn) || !Number.isFinite(defaultRow))
    throw new OfficeError('packageInvalid', 'Worksheet default dimensions are invalid.');
  const zeroHeightFlag = defaults ? attr(defaults, 'zeroHeight') : undefined;
  const zeroHeight =
    zeroHeightFlag === undefined ? undefined : ['1', 'true'].includes(zeroHeightFlag);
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
  // sheetFormatPr@zeroHeight collapses every row without its own height to zero,
  // so the default-height rows a viewer would hide read as height 0.
  const defaultRowHeight = zeroHeight ? 0 : defaultRow;
  for (let row = window.rowStart; row < window.rowStart + window.rowCount; row += 1)
    rowHeights[row] = heights.get(row) ?? defaultRowHeight;
  return {
    columnWidths,
    rowHeights,
    defaultColumnWidth: defaultColumn,
    defaultRowHeight: defaultRow,
    ...(zeroHeight !== undefined ? { zeroHeight } : {}),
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
  // Patch every existing row in range; they may carry heights and styles. Missing
  // rows are emitted immediately before the next existing row (or at the end).
  // When that next row is itself being patched, prepend the new rows to its
  // replacement rather than a zero-width insert at the same offset, which would
  // overlap the replacement patch and be rejected.
  const replaced = new Map<number, { end: number; markup: string }>();
  for (let number = rows.top; number <= rows.bottom; number += 1) {
    const row = existing.get(number);
    if (!row) continue;
    replaced.set(row.start, {
      end: row.openEnd,
      markup: openMarkup(row, { r: String(number), hidden: hidden ? '1' : '0' })
    });
  }
  const prefixes = new Map<number, number[]>();
  for (const number of missing) {
    const next = [...existing.keys()].filter((value) => value > number).sort((a, b) => a - b)[0];
    const offset = next === undefined ? data.closeStart : existing.get(next)!.start;
    const list = prefixes.get(offset) ?? [];
    list.push(number);
    prefixes.set(offset, list);
  }
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  for (const [offset, numbers] of prefixes) {
    const markup = numbers.map((number) => `<${name} r="${number}" hidden="1"/>`).join('');
    const replacement = replaced.get(offset);
    if (replacement) replacement.markup = markup + replacement.markup;
    else patches.push({ start: offset, end: offset, bytes: encode(markup) });
  }
  for (const [start, entry] of replaced)
    patches.push({ start, end: entry.end, bytes: encode(entry.markup) });
  return applyBytePatches(source, patches);
}

/** Set (or clear, with level 0) the outline level of a row range. OOXML only
 *  writes `outlineLevel` on a row that is grouped; level 0 drops the attribute
 *  so an ungrouped row reads as a plain one. */
function patchRowOutline(
  source: Uint8Array,
  rows: { top: number; bottom: number },
  level: number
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
  const missing: number[] = [];
  if (level > 0)
    for (let number = rows.top; number <= rows.bottom; number += 1)
      if (!existing.has(number)) missing.push(number);
  if (missing.length > 0 && data.end === data.openEnd)
    return applyBytePatches(source, [
      {
        start: data.start,
        end: data.end,
        bytes: encode(
          `${openMarkup(data, {}).slice(0, -2)}>${missing
            .map((number) => `<${name} r="${number}" outlineLevel="${level}"/>`)
            .join('')}</${data.rawName}>`
        )
      }
    ]);
  // Existing rows in range are rewritten; missing rows are emitted before the
  // next existing row. If that next row is itself rewritten, fold the new rows
  // into its replacement instead of a zero-width insert that would overlap it.
  // Clearing (level 0) drops the attribute entirely; an empty outlineLevel="" is
  // invalid.
  const replaced = new Map<number, { end: number; markup: string }>();
  for (let number = rows.top; number <= rows.bottom; number += 1) {
    const row = existing.get(number);
    if (!row) continue;
    replaced.set(row.start, {
      end: row.openEnd,
      markup:
        level > 0
          ? openMarkup(row, { outlineLevel: String(level) })
          : openMarkupWithout(row, ['outlineLevel'], {})
    });
  }
  const prefixes = new Map<number, number[]>();
  for (const number of missing) {
    const next = [...existing.keys()].filter((value) => value > number).sort((a, b) => a - b)[0];
    const offset = next === undefined ? data.closeStart : existing.get(next)!.start;
    const list = prefixes.get(offset) ?? [];
    list.push(number);
    prefixes.set(offset, list);
  }
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  for (const [offset, numbers] of prefixes) {
    const markup = numbers
      .map((number) => `<${name} r="${number}" outlineLevel="${level}"/>`)
      .join('');
    const replacement = replaced.get(offset);
    if (replacement) replacement.markup = markup + replacement.markup;
    else patches.push({ start: offset, end: offset, bytes: encode(markup) });
  }
  for (const [start, entry] of replaced)
    patches.push({ start, end: entry.end, bytes: encode(entry.markup) });
  return applyBytePatches(source, patches);
}

/** Set (or clear) the outline level of a column range. Columns share the single
 *  `<cols>` container, so the range is split the same way hidden/width do. */
function patchColumnOutline(
  source: Uint8Array,
  columns: { left: number; right: number },
  level: number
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
  const levelAttr = level > 0 ? { outlineLevel: String(level) } : {};
  // Grouping a range that has no `<col>` yet needs one; clearing does not, so a
  // level-0 pass over ungrouped columns leaves the worksheet untouched.
  const plainCol = (min: number, max: number): string =>
    level > 0 ? `<${name} min="${min}" max="${max}" outlineLevel="${level}"/>` : '';
  if (!container) {
    if (level === 0) return source;
    const group = root.prefix ? `${root.prefix}:cols` : 'cols';
    return applyBytePatches(source, [
      {
        start: data.start,
        end: data.start,
        bytes: encode(`<${group}>${plainCol(columns.left, columns.right)}</${group}>`)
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
    if (column <= columns.right && range.min > column) {
      const end = Math.min(columns.right, range.min - 1);
      markup += plainCol(column, end);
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
    markup += columnMarkup(
      range.element,
      { min: String(before), max: String(after), ...levelAttr },
      level > 0 ? [] : ['outlineLevel']
    );
    if (after < range.max)
      markup += columnMarkup(range.element, { min: String(after + 1), max: String(range.max) });
    column = after + 1;
  }
  if (column <= columns.right) markup += plainCol(column, columns.right);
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

/** Keep `<sheetFormatPr outlineLevelRow/Col>` in step with the deepest group so
 *  Excel shows the grouping controls without recomputing the summary levels. */
function patchOutlineSummary(
  source: Uint8Array,
  kind: 'row' | 'column',
  level: number
): Uint8Array {
  // Only ever raise the summary level; clearing a group (level 0) leaves the
  // reported depth alone so a still-grouped range keeps its controls.
  if (level <= 0) return source;
  const root = parseXml(source);
  const data = child(root, 'sheetData');
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  const attrName = kind === 'row' ? 'outlineLevelRow' : 'outlineLevelCol';
  const defaults = child(root, 'sheetFormatPr');
  if (defaults) {
    if (Number(attr(defaults, attrName) ?? 0) >= level) return source;
    return applyBytePatches(source, [
      {
        start: defaults.start,
        end: defaults.openEnd,
        bytes: encode(openMarkup(defaults, { [attrName]: String(level) }))
      }
    ]);
  }
  if (!data) return source;
  // sheetFormatPr precedes cols and sheetData in the worksheet child order;
  // defaultRowHeight is required by CT_SheetFormatProperties.
  const cols = child(root, 'cols');
  const offset = cols?.start ?? data.start;
  const name = root.prefix ? `${root.prefix}:sheetFormatPr` : 'sheetFormatPr';
  return applyBytePatches(source, [
    {
      start: offset,
      end: offset,
      bytes: encode(`<${name} defaultRowHeight="15" ${attrName}="${level}"/>`)
    }
  ]);
}

/** Set `<sheetPr><outlinePr summaryBelow="1|0">`, creating either in its
 * worksheet-child position when absent. Other outlinePr attributes stay. */
function patchOutlineSummaryBelow(source: Uint8Array, summaryBelow: boolean): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const sheetProperties = child(root, 'sheetPr');
  const outlineProperties = sheetProperties ? child(sheetProperties, 'outlinePr') : undefined;
  const flag = summaryBelow ? '1' : '0';
  if (outlineProperties)
    return applyBytePatches(source, [
      {
        start: outlineProperties.start,
        end: outlineProperties.openEnd,
        bytes: new TextEncoder().encode(openMarkup(outlineProperties, { summaryBelow: flag }))
      }
    ]);
  const markup = childMarkup(root.prefix, 'outlinePr', { summaryBelow: flag });
  if (sheetProperties) {
    if (sheetProperties.end === sheetProperties.openEnd)
      return applyBytePatches(source, [
        {
          start: sheetProperties.start,
          end: sheetProperties.end,
          bytes: new TextEncoder().encode(
            `${openMarkup(sheetProperties, {}).slice(0, -2)}>${markup}</${sheetProperties.rawName}>`
          )
        }
      ]);
    return insertSheetPrChild(source, sheetProperties, 'outlinePr', markup);
  }
  const name = root.prefix ? `${root.prefix}:sheetPr` : 'sheetPr';
  return insertWorksheetChild(source, root, 'sheetPr', `<${name}>${markup}</${name}>`);
}

/** Set `<sheetPr><outlinePr summaryRight="1|0">`, creating either in its
 * worksheet-child position when absent. Other outlinePr attributes stay. */
function patchOutlineSummaryRight(source: Uint8Array, summaryRight: boolean): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const sheetProperties = child(root, 'sheetPr');
  const outlineProperties = sheetProperties ? child(sheetProperties, 'outlinePr') : undefined;
  const flag = summaryRight ? '1' : '0';
  if (outlineProperties)
    return applyBytePatches(source, [
      {
        start: outlineProperties.start,
        end: outlineProperties.openEnd,
        bytes: new TextEncoder().encode(openMarkup(outlineProperties, { summaryRight: flag }))
      }
    ]);
  const markup = childMarkup(root.prefix, 'outlinePr', { summaryRight: flag });
  if (sheetProperties) {
    if (sheetProperties.end === sheetProperties.openEnd)
      return applyBytePatches(source, [
        {
          start: sheetProperties.start,
          end: sheetProperties.end,
          bytes: new TextEncoder().encode(
            `${openMarkup(sheetProperties, {}).slice(0, -2)}>${markup}</${sheetProperties.rawName}>`
          )
        }
      ]);
    return insertSheetPrChild(source, sheetProperties, 'outlinePr', markup);
  }
  const name = root.prefix ? `${root.prefix}:sheetPr` : 'sheetPr';
  return insertWorksheetChild(source, root, 'sheetPr', `<${name}>${markup}</${name}>`);
}

/** Set the worksheet's default row height on `<sheetFormatPr>`, creating the
 *  element before `<cols>/<sheetData>` when it is absent. */
function patchDefaultRowHeight(source: Uint8Array, height: number): Uint8Array {
  const root = parseXml(source);
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  const defaults = child(root, 'sheetFormatPr');
  if (defaults)
    return applyBytePatches(source, [
      {
        start: defaults.start,
        end: defaults.openEnd,
        bytes: encode(openMarkup(defaults, { defaultRowHeight: String(height) }))
      }
    ]);
  const data = child(root, 'sheetData');
  if (!data) throw new OfficeError('operationUnsupported', 'Worksheet has no editable sheet data.');
  const cols = child(root, 'cols');
  const offset = cols?.start ?? data.start;
  const name = root.prefix ? `${root.prefix}:sheetFormatPr` : 'sheetFormatPr';
  return applyBytePatches(source, [
    { start: offset, end: offset, bytes: encode(`<${name} defaultRowHeight="${height}"/>`) }
  ]);
}

/** Set the worksheet's default column width on `<sheetFormatPr>`, creating the
 *  element before `<cols>/<sheetData>` when it is absent. */
function patchDefaultColumnWidth(source: Uint8Array, width: number): Uint8Array {
  const root = parseXml(source);
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  const defaults = child(root, 'sheetFormatPr');
  if (defaults)
    return applyBytePatches(source, [
      {
        start: defaults.start,
        end: defaults.openEnd,
        bytes: encode(openMarkup(defaults, { defaultColWidth: String(width) }))
      }
    ]);
  const data = child(root, 'sheetData');
  if (!data) throw new OfficeError('operationUnsupported', 'Worksheet has no editable sheet data.');
  const cols = child(root, 'cols');
  const offset = cols?.start ?? data.start;
  const name = root.prefix ? `${root.prefix}:sheetFormatPr` : 'sheetFormatPr';
  // defaultRowHeight is required by CT_SheetFormatProperties.
  return applyBytePatches(source, [
    {
      start: offset,
      end: offset,
      bytes: encode(`<${name} defaultRowHeight="15" defaultColWidth="${width}"/>`)
    }
  ]);
}

/** Set `<sheetFormatPr zeroHeight="1|0">`, creating the element before
 *  `<cols>/<sheetData>` when it is absent. Other format attributes stay. */
function patchSheetZeroHeight(source: Uint8Array, zeroHeight: boolean): Uint8Array {
  const root = parseXml(source);
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  const defaults = child(root, 'sheetFormatPr');
  const flag = zeroHeight ? '1' : '0';
  if (defaults)
    return applyBytePatches(source, [
      {
        start: defaults.start,
        end: defaults.openEnd,
        bytes: encode(openMarkup(defaults, { zeroHeight: flag }))
      }
    ]);
  const data = child(root, 'sheetData');
  if (!data) throw new OfficeError('operationUnsupported', 'Worksheet has no editable sheet data.');
  const cols = child(root, 'cols');
  const offset = cols?.start ?? data.start;
  const name = root.prefix ? `${root.prefix}:sheetFormatPr` : 'sheetFormatPr';
  return applyBytePatches(source, [
    {
      start: offset,
      end: offset,
      bytes: encode(`<${name} defaultRowHeight="15" zeroHeight="${flag}"/>`)
    }
  ]);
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

/** Set `<pageSetup orientation="portrait|landscape">`, creating the element in
 * its worksheet-child position when absent. Paper size, margins and print
 * options stay as they are. */
function patchPageOrientation(
  source: Uint8Array,
  orientation: 'portrait' | 'landscape'
): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const setups = directChildren(root, SHEET, 'pageSetup');
  if (setups.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple page setups.');
  const existing = setups[0];
  if (existing)
    return applyBytePatches(source, [
      {
        start: existing.start,
        end: existing.openEnd,
        bytes: new TextEncoder().encode(openMarkup(existing, { orientation }))
      }
    ]);
  const name = root.prefix ? `${root.prefix}:pageSetup` : 'pageSetup';
  return insertWorksheetChild(source, root, 'pageSetup', `<${name} orientation="${orientation}"/>`);
}

/** OOXML pageSetup@paperSize codes for the named sizes KeeCo offers. */
const PAPER_SIZE_CODES: Record<string, 'A4' | 'A3' | 'A5' | 'Letter' | 'Legal'> = {
  '9': 'A4',
  '8': 'A3',
  '11': 'A5',
  '1': 'Letter',
  '5': 'Legal'
};
const PAPER_SIZE_TO_CODE: Record<'A4' | 'A3' | 'A5' | 'Letter' | 'Legal', string> = {
  A4: '9',
  A3: '8',
  A5: '11',
  Letter: '1',
  Legal: '5'
};

/** Set `<pageSetup paperSize="N">`, creating the element in its worksheet-child
 * position when absent. Orientation, scale, margins and print options stay. */
function patchPaperSize(
  source: Uint8Array,
  paperSize: 'A4' | 'A3' | 'A5' | 'Letter' | 'Legal'
): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const setups = directChildren(root, SHEET, 'pageSetup');
  if (setups.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple page setups.');
  const existing = setups[0];
  const value = PAPER_SIZE_TO_CODE[paperSize];
  if (existing)
    return applyBytePatches(source, [
      {
        start: existing.start,
        end: existing.openEnd,
        bytes: new TextEncoder().encode(openMarkup(existing, { paperSize: value }))
      }
    ]);
  return insertWorksheetChild(
    source,
    root,
    'pageSetup',
    childMarkup(root.prefix, 'pageSetup', { paperSize: value })
  );
}

/** Excel's three page margin presets, in inches. */
const PAGE_MARGIN_PRESETS: Record<
  'normal' | 'narrow' | 'wide',
  { left: string; right: string; top: string; bottom: string }
> = {
  normal: { left: '0.7', right: '0.7', top: '0.75', bottom: '0.75' },
  narrow: { left: '0.25', right: '0.25', top: '0.75', bottom: '0.75' },
  wide: { left: '1', right: '1', top: '1', bottom: '1' }
};

/** Set `<pageMargins>` to one of Excel's presets, creating the element in its
 * worksheet-child position when absent. Paper size and orientation stay. */
function patchPageMargins(source: Uint8Array, preset: 'normal' | 'narrow' | 'wide'): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const margins = directChildren(root, SHEET, 'pageMargins');
  if (margins.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple page margins.');
  const values = PAGE_MARGIN_PRESETS[preset];
  const existing = margins[0];
  if (existing) {
    // CT_PageMargins marks header/footer required; preserve a distance the user
    // already set via setPageMarginsHeaderFooter and only fill the gap.
    const filled: Record<string, string> = { ...values };
    for (const edge of ['header', 'footer'])
      if (!existing.attrs.some((item) => item.localName === edge)) filled[edge] = '0.3';
    return applyBytePatches(source, [
      {
        start: existing.start,
        end: existing.openEnd,
        bytes: new TextEncoder().encode(openMarkup(existing, filled))
      }
    ]);
  }
  return insertWorksheetChild(
    source,
    root,
    'pageMargins',
    childMarkup(root.prefix, 'pageMargins', { ...values, header: '0.3', footer: '0.3' })
  );
}

/** Set `<pageMargins header="H" footer="F">` (inches from the page edge),
 * creating the element with Excel's default body margins when absent. Existing
 * left/right/top/bottom margins stay. */
function patchPageMarginsHeaderFooter(
  source: Uint8Array,
  header: number,
  footer: number
): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const margins = directChildren(root, SHEET, 'pageMargins');
  if (margins.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple page margins.');
  const existing = margins[0];
  const values = { header: String(header), footer: String(footer) };
  if (existing)
    return applyBytePatches(source, [
      {
        start: existing.start,
        end: existing.openEnd,
        bytes: new TextEncoder().encode(openMarkup(existing, values))
      }
    ]);
  return insertWorksheetChild(
    source,
    root,
    'pageMargins',
    childMarkup(root.prefix, 'pageMargins', {
      left: '0.7',
      right: '0.7',
      top: '0.75',
      bottom: '0.75',
      ...values
    })
  );
}

/** Toggle `<printOptions>` flags (gridLines, headings, horizontalCentered,
 *  verticalCentered), creating the element in its worksheet-child position when
 *  absent. Each flag is an explicit 0/1. */
function patchPrintOptions(
  source: Uint8Array,
  options: {
    gridLines?: boolean;
    headings?: boolean;
    horizontalCentered?: boolean;
    verticalCentered?: boolean;
    leftToRight?: boolean;
  }
): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const nodes = directChildren(root, SHEET, 'printOptions');
  if (nodes.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple print option sets.');
  const values: Record<string, string> = {};
  if (options.gridLines !== undefined) values['gridLines'] = options.gridLines ? '1' : '0';
  if (options.headings !== undefined) values['headings'] = options.headings ? '1' : '0';
  if (options.horizontalCentered !== undefined)
    values['horizontalCentered'] = options.horizontalCentered ? '1' : '0';
  if (options.verticalCentered !== undefined)
    values['verticalCentered'] = options.verticalCentered ? '1' : '0';
  if (options.leftToRight !== undefined) values['leftToRight'] = options.leftToRight ? '1' : '0';
  const existing = nodes[0];
  if (existing)
    return applyBytePatches(source, [
      {
        start: existing.start,
        end: existing.openEnd,
        bytes: new TextEncoder().encode(openMarkup(existing, values))
      }
    ]);
  return insertWorksheetChild(
    source,
    root,
    'printOptions',
    childMarkup(root.prefix, 'printOptions', values)
  );
}

/** Set `<pageSetup scale="N">` (10–400 percent), creating the element in its
 * worksheet-child position when absent. Orientation and paper size stay. */
function patchPageScale(source: Uint8Array, scale: number): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const setups = directChildren(root, SHEET, 'pageSetup');
  if (setups.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple page setups.');
  const existing = setups[0];
  let updated: Uint8Array;
  if (existing) {
    const attributes = new Map(existing.attrs.map((item) => [item.rawName, item.value]));
    attributes.delete('fitToWidth');
    attributes.delete('fitToHeight');
    attributes.set('scale', String(scale));
    const rendered = [...attributes]
      .map(([name, value]) => ` ${name}="${xmlAttribute(value)}"`)
      .join('');
    const opening = `<${existing.rawName}${rendered}${existing.end === existing.openEnd ? '/>' : '>'}`;
    updated = applyBytePatches(source, [
      { start: existing.start, end: existing.openEnd, bytes: new TextEncoder().encode(opening) }
    ]);
  } else {
    updated = insertWorksheetChild(
      source,
      root,
      'pageSetup',
      childMarkup(root.prefix, 'pageSetup', { scale: String(scale) })
    );
  }

  // Excel ignores scale while fit-to-page mode is enabled.
  const updatedRoot = parseXml(updated);
  const sheetProperties = child(updatedRoot, 'sheetPr');
  const setupProperties = sheetProperties ? child(sheetProperties, 'pageSetUpPr') : undefined;
  if (!setupProperties) return updated;
  return applyBytePatches(updated, [
    {
      start: setupProperties.start,
      end: setupProperties.openEnd,
      bytes: new TextEncoder().encode(openMarkup(setupProperties, { fitToPage: '0' }))
    }
  ]);
}

/** Set `<pageSetup blackAndWhite="0|1">`, creating the element in its
 * worksheet-child position when absent. Other pageSetup attributes stay. */
function patchPageBlackAndWhite(source: Uint8Array, blackAndWhite: boolean): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const setups = directChildren(root, SHEET, 'pageSetup');
  if (setups.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple page setups.');
  const existing = setups[0];
  const flag = blackAndWhite ? '1' : '0';
  if (existing)
    return applyBytePatches(source, [
      {
        start: existing.start,
        end: existing.openEnd,
        bytes: new TextEncoder().encode(openMarkup(existing, { blackAndWhite: flag }))
      }
    ]);
  return insertWorksheetChild(
    source,
    root,
    'pageSetup',
    childMarkup(root.prefix, 'pageSetup', { blackAndWhite: flag })
  );
}

/** Set `<pageSetup copies="N">` (1–32767), creating the element in its
 * worksheet-child position when absent. Other pageSetup attributes stay. */
function patchPageCopies(source: Uint8Array, copies: number): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const setups = directChildren(root, SHEET, 'pageSetup');
  if (setups.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple page setups.');
  const existing = setups[0];
  const value = String(copies);
  if (existing)
    return applyBytePatches(source, [
      {
        start: existing.start,
        end: existing.openEnd,
        bytes: new TextEncoder().encode(openMarkup(existing, { copies: value }))
      }
    ]);
  return insertWorksheetChild(
    source,
    root,
    'pageSetup',
    childMarkup(root.prefix, 'pageSetup', { copies: value })
  );
}

/** Set `<pageSetup draft="0|1">`, creating the element in its worksheet-child
 * position when absent. Other pageSetup attributes stay. */
function patchPageDraft(source: Uint8Array, draft: boolean): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const setups = directChildren(root, SHEET, 'pageSetup');
  if (setups.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple page setups.');
  const existing = setups[0];
  const flag = draft ? '1' : '0';
  if (existing)
    return applyBytePatches(source, [
      {
        start: existing.start,
        end: existing.openEnd,
        bytes: new TextEncoder().encode(openMarkup(existing, { draft: flag }))
      }
    ]);
  return insertWorksheetChild(
    source,
    root,
    'pageSetup',
    childMarkup(root.prefix, 'pageSetup', { draft: flag })
  );
}

/** Set `<pageSetup cellComments="none|asDisplayed|atEnd">`, creating the element
 * in its worksheet-child position when absent. Other pageSetup attributes stay. */
function patchPageCellComments(
  source: Uint8Array,
  cellComments: 'none' | 'asDisplayed' | 'atEnd'
): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const setups = directChildren(root, SHEET, 'pageSetup');
  if (setups.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple page setups.');
  const existing = setups[0];
  if (existing)
    return applyBytePatches(source, [
      {
        start: existing.start,
        end: existing.openEnd,
        bytes: new TextEncoder().encode(openMarkup(existing, { cellComments }))
      }
    ]);
  return insertWorksheetChild(
    source,
    root,
    'pageSetup',
    childMarkup(root.prefix, 'pageSetup', { cellComments })
  );
}

/** Set `<pageSetup errors="displayed|blank|dash">`, creating the element in its
 * worksheet-child position when absent. Other pageSetup attributes stay. */
function patchPageErrors(source: Uint8Array, errors: 'displayed' | 'blank' | 'dash'): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const setups = directChildren(root, SHEET, 'pageSetup');
  if (setups.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple page setups.');
  const existing = setups[0];
  if (existing)
    return applyBytePatches(source, [
      {
        start: existing.start,
        end: existing.openEnd,
        bytes: new TextEncoder().encode(openMarkup(existing, { errors }))
      }
    ]);
  return insertWorksheetChild(
    source,
    root,
    'pageSetup',
    childMarkup(root.prefix, 'pageSetup', { errors })
  );
}

/** Set `<headerFooter differentOddEven="0|1">`, creating the element in its
 * worksheet-child position when absent. Existing header/footer text stays. */
function patchHeaderFooterOddEven(source: Uint8Array, differentOddEven: boolean): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const nodes = directChildren(root, SHEET, 'headerFooter');
  if (nodes.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple header/footer sets.');
  const flag = differentOddEven ? '1' : '0';
  const existing = nodes[0];
  if (existing)
    return applyBytePatches(source, [
      {
        start: existing.start,
        end: existing.openEnd,
        bytes: new TextEncoder().encode(openMarkup(existing, { differentOddEven: flag }))
      }
    ]);
  return insertWorksheetChild(
    source,
    root,
    'headerFooter',
    childMarkup(root.prefix, 'headerFooter', { differentOddEven: flag })
  );
}

/** Set `<sheetView zoomScalePageLayoutView="N">` (10–400 percent), creating the
 * sheetViews group and a minimal sheetView when absent. Existing
 * panes/selections are preserved. */
function patchSheetPageLayoutZoom(source: Uint8Array, zoomScale: number): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const containers = directChildren(root, SHEET, 'sheetViews');
  if (containers.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple view groups.');
  const container = containers[0];
  const views = container ? directChildren(container, SHEET, 'sheetView') : [];
  if (views.length > 1) throw new OfficeError('packageInvalid', 'Worksheet has multiple views.');
  const value = String(zoomScale);
  const view = views[0];
  if (view)
    return applyBytePatches(source, [
      {
        start: view.start,
        end: view.openEnd,
        bytes: new TextEncoder().encode(openMarkup(view, { zoomScalePageLayoutView: value }))
      }
    ]);
  const prefix = container?.prefix ?? root.prefix;
  const markup = childMarkup(prefix, 'sheetView', {
    workbookViewId: '0',
    zoomScalePageLayoutView: value
  });
  const group = prefix ? `${prefix}:sheetViews` : 'sheetViews';
  if (container && container.end === container.openEnd)
    return applyBytePatches(source, [
      {
        start: container.start,
        end: container.end,
        bytes: new TextEncoder().encode(
          `${openMarkup(container, {}).slice(0, -2)}>${markup}</${container.rawName}>`
        )
      }
    ]);
  if (container)
    return applyBytePatches(source, [
      {
        start: container.closeStart,
        end: container.closeStart,
        bytes: new TextEncoder().encode(markup)
      }
    ]);
  return insertWorksheetChild(source, root, 'sheetViews', `<${group}>${markup}</${group}>`);
}

/** Set `<sheetView zoomScaleNormalView="N">` (10–400 percent), creating the
 * sheetViews group and a minimal sheetView when absent. Existing
 * panes/selections are preserved. */
function patchSheetNormalZoom(source: Uint8Array, zoomScale: number): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const containers = directChildren(root, SHEET, 'sheetViews');
  if (containers.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple view groups.');
  const container = containers[0];
  const views = container ? directChildren(container, SHEET, 'sheetView') : [];
  if (views.length > 1) throw new OfficeError('packageInvalid', 'Worksheet has multiple views.');
  const value = String(zoomScale);
  const view = views[0];
  if (view)
    return applyBytePatches(source, [
      {
        start: view.start,
        end: view.openEnd,
        bytes: new TextEncoder().encode(openMarkup(view, { zoomScaleNormalView: value }))
      }
    ]);
  const prefix = container?.prefix ?? root.prefix;
  const markup = childMarkup(prefix, 'sheetView', {
    workbookViewId: '0',
    zoomScaleNormalView: value
  });
  const group = prefix ? `${prefix}:sheetViews` : 'sheetViews';
  if (container && container.end === container.openEnd)
    return applyBytePatches(source, [
      {
        start: container.start,
        end: container.end,
        bytes: new TextEncoder().encode(
          `${openMarkup(container, {}).slice(0, -2)}>${markup}</${container.rawName}>`
        )
      }
    ]);
  if (container)
    return applyBytePatches(source, [
      {
        start: container.closeStart,
        end: container.closeStart,
        bytes: new TextEncoder().encode(markup)
      }
    ]);
  return insertWorksheetChild(source, root, 'sheetViews', `<${group}>${markup}</${group}>`);
}

/** Set `<sheetView showRuler="0|1">`, creating the sheetViews group and a
 * minimal sheetView when absent. Existing panes/selections are preserved. */
function patchSheetRuler(source: Uint8Array, show: boolean): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const containers = directChildren(root, SHEET, 'sheetViews');
  if (containers.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple view groups.');
  const container = containers[0];
  const views = container ? directChildren(container, SHEET, 'sheetView') : [];
  if (views.length > 1) throw new OfficeError('packageInvalid', 'Worksheet has multiple views.');
  const value = show ? '1' : '0';
  const view = views[0];
  if (view)
    return applyBytePatches(source, [
      {
        start: view.start,
        end: view.openEnd,
        bytes: new TextEncoder().encode(openMarkup(view, { showRuler: value }))
      }
    ]);
  const prefix = container?.prefix ?? root.prefix;
  const markup = childMarkup(prefix, 'sheetView', { workbookViewId: '0', showRuler: value });
  const group = prefix ? `${prefix}:sheetViews` : 'sheetViews';
  if (container && container.end === container.openEnd)
    return applyBytePatches(source, [
      {
        start: container.start,
        end: container.end,
        bytes: new TextEncoder().encode(
          `${openMarkup(container, {}).slice(0, -2)}>${markup}</${container.rawName}>`
        )
      }
    ]);
  if (container)
    return applyBytePatches(source, [
      {
        start: container.closeStart,
        end: container.closeStart,
        bytes: new TextEncoder().encode(markup)
      }
    ]);
  return insertWorksheetChild(source, root, 'sheetViews', `<${group}>${markup}</${group}>`);
}

/** Set `<sheetView zoomToFit="0|1">`, creating the sheetViews group and a
 * minimal sheetView when absent. Existing panes/selections are preserved. */
function patchSheetZoomToFit(source: Uint8Array, fit: boolean): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const containers = directChildren(root, SHEET, 'sheetViews');
  if (containers.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple view groups.');
  const container = containers[0];
  const views = container ? directChildren(container, SHEET, 'sheetView') : [];
  if (views.length > 1) throw new OfficeError('packageInvalid', 'Worksheet has multiple views.');
  const value = fit ? '1' : '0';
  const view = views[0];
  if (view)
    return applyBytePatches(source, [
      {
        start: view.start,
        end: view.openEnd,
        bytes: new TextEncoder().encode(openMarkup(view, { zoomToFit: value }))
      }
    ]);
  const prefix = container?.prefix ?? root.prefix;
  const markup = childMarkup(prefix, 'sheetView', { workbookViewId: '0', zoomToFit: value });
  const group = prefix ? `${prefix}:sheetViews` : 'sheetViews';
  if (container && container.end === container.openEnd)
    return applyBytePatches(source, [
      {
        start: container.start,
        end: container.end,
        bytes: new TextEncoder().encode(
          `${openMarkup(container, {}).slice(0, -2)}>${markup}</${container.rawName}>`
        )
      }
    ]);
  if (container)
    return applyBytePatches(source, [
      {
        start: container.closeStart,
        end: container.closeStart,
        bytes: new TextEncoder().encode(markup)
      }
    ]);
  return insertWorksheetChild(source, root, 'sheetViews', `<${group}>${markup}</${group}>`);
}

/** Set `<sheetView showWhiteSpace="0|1">` (hidden when `hide`), creating the
 * sheetViews group and a minimal sheetView when absent. Existing
 * panes/selections are preserved. */
function patchSheetWhitespace(source: Uint8Array, hide: boolean): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const containers = directChildren(root, SHEET, 'sheetViews');
  if (containers.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple view groups.');
  const container = containers[0];
  const views = container ? directChildren(container, SHEET, 'sheetView') : [];
  if (views.length > 1) throw new OfficeError('packageInvalid', 'Worksheet has multiple views.');
  const value = hide ? '0' : '1';
  const view = views[0];
  if (view)
    return applyBytePatches(source, [
      {
        start: view.start,
        end: view.openEnd,
        bytes: new TextEncoder().encode(openMarkup(view, { showWhiteSpace: value }))
      }
    ]);
  const prefix = container?.prefix ?? root.prefix;
  const markup = childMarkup(prefix, 'sheetView', { workbookViewId: '0', showWhiteSpace: value });
  const group = prefix ? `${prefix}:sheetViews` : 'sheetViews';
  if (container && container.end === container.openEnd)
    return applyBytePatches(source, [
      {
        start: container.start,
        end: container.end,
        bytes: new TextEncoder().encode(
          `${openMarkup(container, {}).slice(0, -2)}>${markup}</${container.rawName}>`
        )
      }
    ]);
  if (container)
    return applyBytePatches(source, [
      {
        start: container.closeStart,
        end: container.closeStart,
        bytes: new TextEncoder().encode(markup)
      }
    ]);
  return insertWorksheetChild(source, root, 'sheetViews', `<${group}>${markup}</${group}>`);
}

/** Set `<sheetView view="...">` (normal / pageLayout / pageBreakPreview),
 * creating the sheetViews group and a minimal sheetView when absent. Existing
 * panes/selections are preserved. */
function patchSheetViewMode(
  source: Uint8Array,
  mode: 'normal' | 'pageLayout' | 'pageBreakPreview'
): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const containers = directChildren(root, SHEET, 'sheetViews');
  if (containers.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple view groups.');
  const container = containers[0];
  const views = container ? directChildren(container, SHEET, 'sheetView') : [];
  if (views.length > 1) throw new OfficeError('packageInvalid', 'Worksheet has multiple views.');
  const view = views[0];
  if (view)
    return applyBytePatches(source, [
      {
        start: view.start,
        end: view.openEnd,
        bytes: new TextEncoder().encode(openMarkup(view, { view: mode }))
      }
    ]);
  const prefix = container?.prefix ?? root.prefix;
  const markup = childMarkup(prefix, 'sheetView', { workbookViewId: '0', view: mode });
  const group = prefix ? `${prefix}:sheetViews` : 'sheetViews';
  if (container && container.end === container.openEnd)
    return applyBytePatches(source, [
      {
        start: container.start,
        end: container.end,
        bytes: new TextEncoder().encode(
          `${openMarkup(container, {}).slice(0, -2)}>${markup}</${container.rawName}>`
        )
      }
    ]);
  if (container)
    return applyBytePatches(source, [
      {
        start: container.closeStart,
        end: container.closeStart,
        bytes: new TextEncoder().encode(markup)
      }
    ]);
  return insertWorksheetChild(source, root, 'sheetViews', `<${group}>${markup}</${group}>`);
}

/** Set `<sheetView showOutlineSymbols="0|1">`, creating the sheetViews group and
 * a minimal sheetView when absent. Existing panes/selections are preserved. */
function patchSheetOutlineSymbols(source: Uint8Array, show: boolean): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const containers = directChildren(root, SHEET, 'sheetViews');
  if (containers.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple view groups.');
  const container = containers[0];
  const views = container ? directChildren(container, SHEET, 'sheetView') : [];
  if (views.length > 1) throw new OfficeError('packageInvalid', 'Worksheet has multiple views.');
  const value = show ? '1' : '0';
  const view = views[0];
  if (view)
    return applyBytePatches(source, [
      {
        start: view.start,
        end: view.openEnd,
        bytes: new TextEncoder().encode(openMarkup(view, { showOutlineSymbols: value }))
      }
    ]);
  const prefix = container?.prefix ?? root.prefix;
  const markup = childMarkup(prefix, 'sheetView', {
    workbookViewId: '0',
    showOutlineSymbols: value
  });
  const group = prefix ? `${prefix}:sheetViews` : 'sheetViews';
  if (container && container.end === container.openEnd)
    return applyBytePatches(source, [
      {
        start: container.start,
        end: container.end,
        bytes: new TextEncoder().encode(
          `${openMarkup(container, {}).slice(0, -2)}>${markup}</${container.rawName}>`
        )
      }
    ]);
  if (container)
    return applyBytePatches(source, [
      {
        start: container.closeStart,
        end: container.closeStart,
        bytes: new TextEncoder().encode(markup)
      }
    ]);
  return insertWorksheetChild(source, root, 'sheetViews', `<${group}>${markup}</${group}>`);
}

/** Set `<sheetView rightToLeft="0|1">`, creating the sheetViews group and a
 * minimal sheetView when absent. Existing panes/selections are preserved. */
function patchSheetRightToLeft(source: Uint8Array, rightToLeft: boolean): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const containers = directChildren(root, SHEET, 'sheetViews');
  if (containers.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple view groups.');
  const container = containers[0];
  const views = container ? directChildren(container, SHEET, 'sheetView') : [];
  if (views.length > 1) throw new OfficeError('packageInvalid', 'Worksheet has multiple views.');
  const value = rightToLeft ? '1' : '0';
  const view = views[0];
  if (view)
    return applyBytePatches(source, [
      {
        start: view.start,
        end: view.openEnd,
        bytes: new TextEncoder().encode(openMarkup(view, { rightToLeft: value }))
      }
    ]);
  const prefix = container?.prefix ?? root.prefix;
  const markup = childMarkup(prefix, 'sheetView', { workbookViewId: '0', rightToLeft: value });
  const group = prefix ? `${prefix}:sheetViews` : 'sheetViews';
  if (container && container.end === container.openEnd)
    return applyBytePatches(source, [
      {
        start: container.start,
        end: container.end,
        bytes: new TextEncoder().encode(
          `${openMarkup(container, {}).slice(0, -2)}>${markup}</${container.rawName}>`
        )
      }
    ]);
  if (container)
    return applyBytePatches(source, [
      {
        start: container.closeStart,
        end: container.closeStart,
        bytes: new TextEncoder().encode(markup)
      }
    ]);
  return insertWorksheetChild(source, root, 'sheetViews', `<${group}>${markup}</${group}>`);
}

/** Set `<sheetView showFormulas="0|1">`, creating the sheetViews group and a
 * minimal sheetView when absent. Existing panes/selections are preserved. */
function patchShowFormulas(source: Uint8Array, show: boolean): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const containers = directChildren(root, SHEET, 'sheetViews');
  if (containers.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple view groups.');
  const container = containers[0];
  const views = container ? directChildren(container, SHEET, 'sheetView') : [];
  if (views.length > 1) throw new OfficeError('packageInvalid', 'Worksheet has multiple views.');
  const value = show ? '1' : '0';
  const view = views[0];
  if (view)
    return applyBytePatches(source, [
      {
        start: view.start,
        end: view.openEnd,
        bytes: new TextEncoder().encode(openMarkup(view, { showFormulas: value }))
      }
    ]);
  const prefix = container?.prefix ?? root.prefix;
  const markup = childMarkup(prefix, 'sheetView', { workbookViewId: '0', showFormulas: value });
  const group = prefix ? `${prefix}:sheetViews` : 'sheetViews';
  if (container && container.end === container.openEnd)
    return applyBytePatches(source, [
      {
        start: container.start,
        end: container.end,
        bytes: new TextEncoder().encode(
          `${openMarkup(container, {}).slice(0, -2)}>${markup}</${container.rawName}>`
        )
      }
    ]);
  if (container)
    return applyBytePatches(source, [
      {
        start: container.closeStart,
        end: container.closeStart,
        bytes: new TextEncoder().encode(markup)
      }
    ]);
  return insertWorksheetChild(source, root, 'sheetViews', `<${group}>${markup}</${group}>`);
}

/** Set `<sheetView showRowColHeaders="0|1">`, creating the sheetViews group and
 * a minimal sheetView when absent. Existing panes/selections are preserved. */
function patchSheetHeaders(source: Uint8Array, show: boolean): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const containers = directChildren(root, SHEET, 'sheetViews');
  if (containers.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple view groups.');
  const container = containers[0];
  const views = container ? directChildren(container, SHEET, 'sheetView') : [];
  if (views.length > 1) throw new OfficeError('packageInvalid', 'Worksheet has multiple views.');
  const value = show ? '1' : '0';
  const view = views[0];
  if (view)
    return applyBytePatches(source, [
      {
        start: view.start,
        end: view.openEnd,
        bytes: new TextEncoder().encode(openMarkup(view, { showRowColHeaders: value }))
      }
    ]);
  const prefix = container?.prefix ?? root.prefix;
  const markup = childMarkup(prefix, 'sheetView', {
    workbookViewId: '0',
    showRowColHeaders: value
  });
  const group = prefix ? `${prefix}:sheetViews` : 'sheetViews';
  if (container && container.end === container.openEnd)
    return applyBytePatches(source, [
      {
        start: container.start,
        end: container.end,
        bytes: new TextEncoder().encode(
          `${openMarkup(container, {}).slice(0, -2)}>${markup}</${container.rawName}>`
        )
      }
    ]);
  if (container)
    return applyBytePatches(source, [
      {
        start: container.closeStart,
        end: container.closeStart,
        bytes: new TextEncoder().encode(markup)
      }
    ]);
  return insertWorksheetChild(source, root, 'sheetViews', `<${group}>${markup}</${group}>`);
}

/** Set `<sheetView showZeros="0|1">`, creating the sheetViews group and a
 * minimal sheetView when absent. Existing panes/selections are preserved. */
function patchShowZeros(source: Uint8Array, show: boolean): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const containers = directChildren(root, SHEET, 'sheetViews');
  if (containers.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple view groups.');
  const container = containers[0];
  const views = container ? directChildren(container, SHEET, 'sheetView') : [];
  if (views.length > 1) throw new OfficeError('packageInvalid', 'Worksheet has multiple views.');
  const value = show ? '1' : '0';
  const view = views[0];
  if (view)
    return applyBytePatches(source, [
      {
        start: view.start,
        end: view.openEnd,
        bytes: new TextEncoder().encode(openMarkup(view, { showZeros: value }))
      }
    ]);
  const prefix = container?.prefix ?? root.prefix;
  const markup = childMarkup(prefix, 'sheetView', { workbookViewId: '0', showZeros: value });
  const group = prefix ? `${prefix}:sheetViews` : 'sheetViews';
  if (container && container.end === container.openEnd)
    return applyBytePatches(source, [
      {
        start: container.start,
        end: container.end,
        bytes: new TextEncoder().encode(
          `${openMarkup(container, {}).slice(0, -2)}>${markup}</${container.rawName}>`
        )
      }
    ]);
  if (container)
    return applyBytePatches(source, [
      {
        start: container.closeStart,
        end: container.closeStart,
        bytes: new TextEncoder().encode(markup)
      }
    ]);
  return insertWorksheetChild(source, root, 'sheetViews', `<${group}>${markup}</${group}>`);
}

/** Set `<sheetView zoomScale="N">` (10–400 percent), creating the sheetViews
 * group and a minimal sheetView when absent. Existing panes/selections stay. */
function patchSheetZoom(source: Uint8Array, zoomScale: number): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const containers = directChildren(root, SHEET, 'sheetViews');
  if (containers.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple view groups.');
  const container = containers[0];
  const views = container ? directChildren(container, SHEET, 'sheetView') : [];
  if (views.length > 1) throw new OfficeError('packageInvalid', 'Worksheet has multiple views.');
  const view = views[0];
  if (view)
    return applyBytePatches(source, [
      {
        start: view.start,
        end: view.openEnd,
        bytes: new TextEncoder().encode(openMarkup(view, { zoomScale: String(zoomScale) }))
      }
    ]);
  const prefix = container?.prefix ?? root.prefix;
  const markup = childMarkup(prefix, 'sheetView', {
    workbookViewId: '0',
    zoomScale: String(zoomScale)
  });
  const group = prefix ? `${prefix}:sheetViews` : 'sheetViews';
  if (container && container.end === container.openEnd)
    return applyBytePatches(source, [
      {
        start: container.start,
        end: container.end,
        bytes: new TextEncoder().encode(
          `${openMarkup(container, {}).slice(0, -2)}>${markup}</${container.rawName}>`
        )
      }
    ]);
  if (container)
    return applyBytePatches(source, [
      {
        start: container.closeStart,
        end: container.closeStart,
        bytes: new TextEncoder().encode(markup)
      }
    ]);
  return insertWorksheetChild(source, root, 'sheetViews', `<${group}>${markup}</${group}>`);
}

/** Set `<sheetView showGridLines="0|1">`, creating the sheetViews group and a
 * minimal sheetView when absent. Existing panes and selections are preserved. */
function patchSheetGridlines(source: Uint8Array, show: boolean): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const containers = directChildren(root, SHEET, 'sheetViews');
  if (containers.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple view groups.');
  const container = containers[0];
  const views = container ? directChildren(container, SHEET, 'sheetView') : [];
  if (views.length > 1) throw new OfficeError('packageInvalid', 'Worksheet has multiple views.');
  const value = show ? '1' : '0';
  const view = views[0];
  if (view)
    return applyBytePatches(source, [
      {
        start: view.start,
        end: view.openEnd,
        bytes: new TextEncoder().encode(openMarkup(view, { showGridLines: value }))
      }
    ]);
  const prefix = container?.prefix ?? root.prefix;
  const markup = childMarkup(prefix, 'sheetView', { workbookViewId: '0', showGridLines: value });
  const group = prefix ? `${prefix}:sheetViews` : 'sheetViews';
  if (container && container.end === container.openEnd)
    return applyBytePatches(source, [
      {
        start: container.start,
        end: container.end,
        bytes: new TextEncoder().encode(
          `${openMarkup(container, {}).slice(0, -2)}>${markup}</${container.rawName}>`
        )
      }
    ]);
  if (container)
    return applyBytePatches(source, [
      {
        start: container.closeStart,
        end: container.closeStart,
        bytes: new TextEncoder().encode(markup)
      }
    ]);
  return insertWorksheetChild(source, root, 'sheetViews', `<${group}>${markup}</${group}>`);
}

/** Set or clear the printed first page number by writing
 * `<pageSetup firstPageNumber useFirstPageNumber>`. Passing no number removes
 * both attributes so the sheet numbers pages from 1 again. */
function patchFirstPageNumber(source: Uint8Array, value: number | undefined): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const setups = directChildren(root, SHEET, 'pageSetup');
  if (setups.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple page setups.');
  const existing = setups[0];
  if (existing) {
    const attributes = new Map(existing.attrs.map((item) => [item.rawName, item.value]));
    if (value === undefined) {
      attributes.delete('firstPageNumber');
      attributes.delete('useFirstPageNumber');
    } else {
      attributes.set('firstPageNumber', String(value));
      attributes.set('useFirstPageNumber', '1');
    }
    const rendered = [...attributes]
      .map(([name, attribute]) => ` ${name}="${xmlAttribute(attribute)}"`)
      .join('');
    const opening = `<${existing.rawName}${rendered}${existing.end === existing.openEnd ? '/>' : '>'}`;
    return applyBytePatches(source, [
      { start: existing.start, end: existing.openEnd, bytes: new TextEncoder().encode(opening) }
    ]);
  }
  if (value === undefined) return source;
  return insertWorksheetChild(
    source,
    root,
    'pageSetup',
    childMarkup(root.prefix, 'pageSetup', {
      firstPageNumber: String(value),
      useFirstPageNumber: '1'
    })
  );
}

/** Set `<pageSetup pageOrder="downThenOver|overThenDown">`, creating the element
 * in its worksheet-child position when absent. Paper size, orientation, scale
 * and margins stay. */
function patchPageOrder(source: Uint8Array, order: 'downThenOver' | 'overThenDown'): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const setups = directChildren(root, SHEET, 'pageSetup');
  if (setups.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple page setups.');
  const existing = setups[0];
  if (existing)
    return applyBytePatches(source, [
      {
        start: existing.start,
        end: existing.openEnd,
        bytes: new TextEncoder().encode(openMarkup(existing, { pageOrder: order }))
      }
    ]);
  return insertWorksheetChild(
    source,
    root,
    'pageSetup',
    childMarkup(root.prefix, 'pageSetup', { pageOrder: order })
  );
}

/** Enable fit-to-page by writing `<pageSetup fitToWidth fitToHeight>` and
 * `<sheetPr><pageSetUpPr fitToPage="1"/>`, creating either in its worksheet-child
 * position when absent. Excel ignores the manual scale while fit-to-page is on,
 * so `scale` is dropped from pageSetup. */
function patchPageFit(source: Uint8Array, width: number, height: number): Uint8Array {
  let updated = source;
  const root = parseXml(updated);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const setups = directChildren(root, SHEET, 'pageSetup');
  if (setups.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple page setups.');
  const existing = setups[0];
  const fitAttributes = { fitToWidth: String(width), fitToHeight: String(height) };
  if (existing) {
    const attributes = new Map(existing.attrs.map((item) => [item.rawName, item.value]));
    attributes.delete('scale');
    attributes.set('fitToWidth', String(width));
    attributes.set('fitToHeight', String(height));
    const rendered = [...attributes]
      .map(([name, value]) => ` ${name}="${xmlAttribute(value)}"`)
      .join('');
    const opening = `<${existing.rawName}${rendered}${existing.end === existing.openEnd ? '/>' : '>'}`;
    updated = applyBytePatches(updated, [
      { start: existing.start, end: existing.openEnd, bytes: new TextEncoder().encode(opening) }
    ]);
  } else {
    updated = insertWorksheetChild(
      updated,
      root,
      'pageSetup',
      childMarkup(root.prefix, 'pageSetup', fitAttributes)
    );
  }

  const fitRoot = parseXml(updated);
  const sheetProperties = child(fitRoot, 'sheetPr');
  const setupProperties = sheetProperties ? child(sheetProperties, 'pageSetUpPr') : undefined;
  if (setupProperties) {
    return applyBytePatches(updated, [
      {
        start: setupProperties.start,
        end: setupProperties.openEnd,
        bytes: new TextEncoder().encode(openMarkup(setupProperties, { fitToPage: '1' }))
      }
    ]);
  }
  const markup = childMarkup(fitRoot.prefix, 'pageSetUpPr', { fitToPage: '1' });
  if (sheetProperties) {
    if (sheetProperties.end === sheetProperties.openEnd)
      return applyBytePatches(updated, [
        {
          start: sheetProperties.start,
          end: sheetProperties.end,
          bytes: new TextEncoder().encode(
            `${openMarkup(sheetProperties, {}).slice(0, -2)}>${markup}</${sheetProperties.rawName}>`
          )
        }
      ]);
    return insertSheetPrChild(updated, sheetProperties, 'pageSetUpPr', markup);
  }
  const name = fitRoot.prefix ? `${fitRoot.prefix}:sheetPr` : 'sheetPr';
  return insertWorksheetChild(updated, fitRoot, 'sheetPr', `<${name}>${markup}</${name}>`);
}

/** Set `<sheetPr><pageSetUpPr autoPageBreaks="1|0">`, creating either in its
 * worksheet-child position when absent. Other pageSetUpPr attributes stay. */
function patchSheetAutoPageBreaks(source: Uint8Array, autoPageBreaks: boolean): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const sheetProperties = child(root, 'sheetPr');
  const setupProperties = sheetProperties ? child(sheetProperties, 'pageSetUpPr') : undefined;
  const flag = autoPageBreaks ? '1' : '0';
  if (setupProperties)
    return applyBytePatches(source, [
      {
        start: setupProperties.start,
        end: setupProperties.openEnd,
        bytes: new TextEncoder().encode(openMarkup(setupProperties, { autoPageBreaks: flag }))
      }
    ]);
  const markup = childMarkup(root.prefix, 'pageSetUpPr', { autoPageBreaks: flag });
  if (sheetProperties) {
    if (sheetProperties.end === sheetProperties.openEnd)
      return applyBytePatches(source, [
        {
          start: sheetProperties.start,
          end: sheetProperties.end,
          bytes: new TextEncoder().encode(
            `${openMarkup(sheetProperties, {}).slice(0, -2)}>${markup}</${sheetProperties.rawName}>`
          )
        }
      ]);
    return insertSheetPrChild(source, sheetProperties, 'pageSetUpPr', markup);
  }
  const name = root.prefix ? `${root.prefix}:sheetPr` : 'sheetPr';
  return insertWorksheetChild(source, root, 'sheetPr', `<${name}>${markup}</${name}>`);
}

/** Toggle manual column page breaks in `<colBreaks>`. Each break is a `<brk>`
 * whose `id` is the column it sits left of; `max` carries the last row. */
function patchColumnPageBreak(source: Uint8Array, columns: number[], enabled: boolean): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const nodes = directChildren(root, SHEET, 'colBreaks');
  if (nodes.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple column break sets.');
  const name = (local: string): string => (root.prefix ? `${root.prefix}:${local}` : local);
  const existing = nodes[0];
  const current = new Map<number, XmlElement>();
  if (existing)
    for (const brk of directChildren(existing, SHEET, 'brk')) {
      const id = Number(attr(brk, 'id'));
      if (Number.isInteger(id) && id > 0) current.set(id, brk);
    }
  const target = new Set(columns);
  if (!enabled) {
    if (!existing) return source;
    const remaining = [...current.keys()].filter((id) => !target.has(id));
    if (!remaining.length)
      // An empty colBreaks element would be malformed; drop the whole set.
      return applyBytePatches(source, [
        { start: existing.start, end: existing.end, bytes: new Uint8Array() }
      ]);
    const patches = [...target]
      .map((column) => current.get(column))
      .filter((brk): brk is XmlElement => brk !== undefined)
      .map((brk) => ({ start: brk.start, end: brk.end, bytes: new Uint8Array() }));
    return patches.length ? applyBytePatches(source, patches) : source;
  }
  const lastRow = Math.max(
    0,
    ...(existing
      ? directChildren(existing, SHEET, 'brk').map((brk) => Number(attr(brk, 'max')) || 0)
      : [])
  );
  if (existing) {
    const added = [...target].filter((column) => !current.has(column));
    if (!added.length) return source;
    const markup = added
      .map((column) => `<${name('brk')} id="${column}" max="${lastRow || 1_048_576}" man="1"/>`)
      .join('');
    // A self-closing <colBreaks/> cannot hold <brk> children; rebuild it as a
    // container so the breaks stay inside it, and refresh the counts.
    if (existing.end === existing.openEnd) {
      const count = current.size + added.length;
      return applyBytePatches(source, [
        {
          start: existing.start,
          end: existing.end,
          bytes: new TextEncoder().encode(
            `${openMarkup(existing, {
              count: String(count),
              manualBreakCount: String(count)
            }).slice(0, -2)}>${markup}</${existing.rawName}>`
          )
        }
      ]);
    }
    return applyBytePatches(source, [
      {
        start: existing.closeStart,
        end: existing.closeStart,
        bytes: new TextEncoder().encode(markup)
      }
    ]);
  }
  const body = [...target]
    .sort((a, b) => a - b)
    .map((column) => `<${name('brk')} id="${column}" max="1048576" man="1"/>`)
    .join('');
  return insertWorksheetChild(
    source,
    root,
    'colBreaks',
    `<${name('colBreaks')}>${body}</${name('colBreaks')}>`
  );
}

/** Toggle manual row page breaks in `<rowBreaks>`. Each break is a `<brk>`
 * whose `id` is the row it sits above; `max` carries the last column break. */
function patchRowPageBreak(source: Uint8Array, rows: number[], enabled: boolean): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const nodes = directChildren(root, SHEET, 'rowBreaks');
  if (nodes.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple row break sets.');
  const name = (local: string): string => (root.prefix ? `${root.prefix}:${local}` : local);
  const existing = nodes[0];
  const current = new Map<number, XmlElement>();
  if (existing)
    for (const brk of directChildren(existing, SHEET, 'brk')) {
      const id = Number(attr(brk, 'id'));
      if (Number.isInteger(id) && id > 0) current.set(id, brk);
    }
  const target = new Set(rows);
  if (!enabled) {
    if (!existing) return source;
    const remaining = [...current.keys()].filter((id) => !target.has(id));
    if (!remaining.length)
      // An empty rowBreaks element would be malformed; drop the whole set.
      return applyBytePatches(source, [
        { start: existing.start, end: existing.end, bytes: new Uint8Array() }
      ]);
    const patches = [...target]
      .map((row) => current.get(row))
      .filter((brk): brk is XmlElement => brk !== undefined)
      .map((brk) => ({ start: brk.start, end: brk.end, bytes: new Uint8Array() }));
    return patches.length ? applyBytePatches(source, patches) : source;
  }
  const lastColumn = Math.max(
    0,
    ...(existing
      ? directChildren(existing, SHEET, 'brk').map((brk) => Number(attr(brk, 'max')) || 0)
      : [])
  );
  if (existing) {
    const added = [...target].filter((row) => !current.has(row));
    if (!added.length) return source;
    const markup = added
      .map((row) => `<${name('brk')} id="${row}" max="${lastColumn || 16383}" man="1"/>`)
      .join('');
    // A self-closing <rowBreaks/> cannot hold <brk> children; rebuild it as a
    // container so the breaks stay inside it, and refresh the counts.
    if (existing.end === existing.openEnd) {
      const count = current.size + added.length;
      return applyBytePatches(source, [
        {
          start: existing.start,
          end: existing.end,
          bytes: new TextEncoder().encode(
            `${openMarkup(existing, {
              count: String(count),
              manualBreakCount: String(count)
            }).slice(0, -2)}>${markup}</${existing.rawName}>`
          )
        }
      ]);
    }
    return applyBytePatches(source, [
      {
        start: existing.closeStart,
        end: existing.closeStart,
        bytes: new TextEncoder().encode(markup)
      }
    ]);
  }
  const body = [...target]
    .sort((a, b) => a - b)
    .map((row) => `<${name('brk')} id="${row}" max="16383" man="1"/>`)
    .join('');
  return insertWorksheetChild(
    source,
    root,
    'rowBreaks',
    `<${name('rowBreaks')}>${body}</${name('rowBreaks')}>`
  );
}

/** Set the worksheet's odd-page print header/footer, creating `<headerFooter>`
 * in its worksheet-child position when absent. Empty text removes that edge. */
function patchPrintHeaderFooter(
  source: Uint8Array,
  change: { header?: string; footer?: string }
): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const nodes = directChildren(root, SHEET, 'headerFooter');
  if (nodes.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple header/footer sets.');
  const element = (prefix: string, local: string, value: string): string => {
    const name = prefix ? `${prefix}:${local}` : local;
    return `<${name}>${escapeXmlText(value)}</${name}>`;
  };
  const existing = nodes[0];
  if (existing) {
    const headerNode = child(existing, 'oddHeader');
    const footerNode = child(existing, 'oddFooter');
    // A self-closing `<headerFooter/>` cannot hold children; rebuild it whole.
    if (existing.end === existing.openEnd) {
      const header = change.header ?? '';
      const footer = change.footer ?? '';
      const body =
        (header !== '' || change.header !== undefined
          ? element(root.prefix, 'oddHeader', header)
          : '') + (footer !== '' ? element(root.prefix, 'oddFooter', footer) : '');
      // Keep the element's own flags (differentFirst, scaleWithDoc, ...) while
      // turning the self-closing tag into a container.
      return applyBytePatches(source, [
        {
          start: existing.start,
          end: existing.openEnd,
          bytes: new TextEncoder().encode(
            `${openMarkup(existing, {}).slice(0, -2)}>${body}</${existing.rawName}>`
          )
        }
      ]);
    }
    // CT_HeaderFooter sequence: oddHeader, oddFooter, evenHeader, evenFooter,
    // firstHeader, firstFooter. A new oddHeader/oddFooter must land before any
    // even/first sibling rather than at the container's close.
    const order = [
      'oddHeader',
      'oddFooter',
      'evenHeader',
      'evenFooter',
      'firstHeader',
      'firstFooter'
    ];
    const insertOffset = (local: string): number => {
      const position = order.indexOf(local);
      for (const node of existing.children) {
        if (node.kind !== 'element' || node.ns !== SHEET) continue;
        const index = order.indexOf(node.localName);
        if (index > position) return node.start;
      }
      return existing.closeStart;
    };
    const patches: { start: number; end: number; bytes: Uint8Array }[] = [];
    // Insertions at the same offset are concatenated in schema order so they
    // never emit overlapping zero-width patches.
    const insertions = new Map<number, string[]>();
    const replaceChild = (
      node: XmlElement | undefined,
      local: string,
      value: string | undefined
    ) => {
      if (value === undefined) return;
      if (node)
        patches.push(
          value === ''
            ? { start: node.start, end: node.end, bytes: new Uint8Array() }
            : {
                start: node.start,
                end: node.end,
                bytes: new TextEncoder().encode(element(root.prefix, local, value))
              }
        );
      else if (value !== '') {
        const offset = insertOffset(local);
        const values = insertions.get(offset) ?? [];
        values.push(element(root.prefix, local, value));
        insertions.set(offset, values);
      }
    };
    replaceChild(headerNode, 'oddHeader', change.header);
    replaceChild(footerNode, 'oddFooter', change.footer);
    for (const [offset, markup] of insertions)
      patches.push({
        start: offset,
        end: offset,
        bytes: new TextEncoder().encode(markup.join(''))
      });
    return patches.length
      ? applyBytePatches(
          source,
          patches.sort((left, right) => left.start - right.start)
        )
      : source;
  }
  const inner =
    (change.header !== undefined ? element(root.prefix, 'oddHeader', change.header) : '') +
    (change.footer !== undefined ? element(root.prefix, 'oddFooter', change.footer) : '');
  if (!inner) return source;
  const name = root.prefix ? `${root.prefix}:headerFooter` : 'headerFooter';
  return insertWorksheetChild(source, root, 'headerFooter', `<${name}>${inner}</${name}>`);
}

/** Set `<headerFooter differentFirst="1|0">`, creating `<headerFooter>` in its
 * worksheet-child position when absent. */
function patchHeaderFooterFirstPage(source: Uint8Array, differentFirst: boolean): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const nodes = directChildren(root, SHEET, 'headerFooter');
  if (nodes.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple header/footer sets.');
  const existing = nodes[0];
  const flag = differentFirst ? '1' : '0';
  if (existing)
    return applyBytePatches(source, [
      {
        start: existing.start,
        end: existing.openEnd,
        bytes: new TextEncoder().encode(openMarkup(existing, { differentFirst: flag }))
      }
    ]);
  return insertWorksheetChild(
    source,
    root,
    'headerFooter',
    childMarkup(root.prefix, 'headerFooter', { differentFirst: flag })
  );
}

/** Set `<headerFooter scaleWithDoc="1|0">`, creating `<headerFooter>` in its
 * worksheet-child position when absent. */
function patchHeaderFooterScaleWithDoc(source: Uint8Array, scaleWithDoc: boolean): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const nodes = directChildren(root, SHEET, 'headerFooter');
  if (nodes.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple header/footer sets.');
  const existing = nodes[0];
  const flag = scaleWithDoc ? '1' : '0';
  if (existing)
    return applyBytePatches(source, [
      {
        start: existing.start,
        end: existing.openEnd,
        bytes: new TextEncoder().encode(openMarkup(existing, { scaleWithDoc: flag }))
      }
    ]);
  return insertWorksheetChild(
    source,
    root,
    'headerFooter',
    childMarkup(root.prefix, 'headerFooter', { scaleWithDoc: flag })
  );
}

/** Set `<headerFooter alignWithMargins="1|0">`, creating `<headerFooter>` in its
 * worksheet-child position when absent. */
function patchHeaderFooterAlignWithMargins(
  source: Uint8Array,
  alignWithMargins: boolean
): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const nodes = directChildren(root, SHEET, 'headerFooter');
  if (nodes.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple header/footer sets.');
  const existing = nodes[0];
  const flag = alignWithMargins ? '1' : '0';
  if (existing)
    return applyBytePatches(source, [
      {
        start: existing.start,
        end: existing.openEnd,
        bytes: new TextEncoder().encode(openMarkup(existing, { alignWithMargins: flag }))
      }
    ]);
  return insertWorksheetChild(
    source,
    root,
    'headerFooter',
    childMarkup(root.prefix, 'headerFooter', { alignWithMargins: flag })
  );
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

/** Insert a child into `<sheetPr>` at its schema position. CT_SheetPr orders
 *  tabColor before outlinePr before pageSetUpPr, so a plain append would put a
 *  new outlinePr/pageSetUpPr ahead of an existing tabColor. */
function insertSheetPrChild(
  source: Uint8Array,
  sheetPr: XmlElement,
  local: string,
  markup: string
): Uint8Array {
  const order = ['tabColor', 'outlinePr', 'pageSetUpPr'];
  const position = order.indexOf(local);
  if (position < 0 || sheetPr.end === sheetPr.openEnd)
    throw new OfficeError(
      'operationUnsupported',
      'Worksheet properties cannot be safely extended.'
    );
  let offset = sheetPr.closeStart;
  for (const node of sheetPr.children) {
    if (node.kind !== 'element') continue;
    const index = node.ns === SHEET ? order.indexOf(node.localName) : -1;
    if (index < 0)
      throw new OfficeError('operationUnsupported', 'Worksheet properties carry an unknown child.');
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

/** Set `sheetView@zoomScaleSheetLayoutView` (10–400), creating the
 * sheetViews/sheetView group when absent. Panes and selections stay. */
function patchSheetPageBreakZoom(source: Uint8Array, zoom: number): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const containers = directChildren(root, SHEET, 'sheetViews');
  if (containers.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple view groups.');
  const container = containers[0];
  const views = container ? directChildren(container, SHEET, 'sheetView') : [];
  if (views.length > 1)
    throw new OfficeError('operationUnsupported', 'Worksheet has complex view structures.');
  const view = views[0];
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  const value = String(zoom);
  if (view)
    return applyBytePatches(source, [
      {
        start: view.start,
        end: view.openEnd,
        bytes: encode(openMarkup(view, { zoomScaleSheetLayoutView: value }))
      }
    ]);
  const prefix = container?.prefix ?? root.prefix;
  const markup = childMarkup(prefix, 'sheetView', {
    workbookViewId: '0',
    zoomScaleSheetLayoutView: value
  });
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

/** Write or clear one column's value filter inside the worksheet autoFilter.
 *  `values` is the accepted display list; an empty list removes that column's
 *  `<filterColumn>` (clearing just this column, distinct from turning the whole
 *  filter off). The autoFilter must already exist, otherwise there is no header
 *  row for the offset to refer to. The value list round-trips: `(空白)` is the
 *  empty string, which is written as `filters@blank` rather than a `val=""`. */
function patchFilterColumn(source: Uint8Array, colId: number, values: string[]): Uint8Array {
  const root = parseXml(source);
  const autoFilter = directChildren(root, SHEET, 'autoFilter')[0];
  if (!autoFilter)
    throw new OfficeError(
      'operationUnsupported',
      'A filter column needs an auto filter over the range first.'
    );
  const prefix = autoFilter.prefix;
  const name = (local: string) => (prefix ? `${prefix}:${local}` : local);
  const columns = directChildren(autoFilter, SHEET, 'filterColumn');
  const existing = columns.find((column) => Number(attr(column, 'colId')) === colId);
  if (values.length === 0) {
    if (!existing) return source;
    return applyBytePatches(source, [
      { start: existing.start, end: existing.end, bytes: new Uint8Array() }
    ]);
  }
  const blank = values.includes('');
  const plain = values.filter((value) => value !== '');
  const filters =
    `<${name('filters')}${blank ? ' blank="1"' : ''}>` +
    plain.map((value) => `<${name('filter')} val="${xmlAttribute(value)}"/>`).join('') +
    `</${name('filters')}>`;
  const markup = `<${name('filterColumn')} colId="${colId}">${filters}</${name('filterColumn')}>`;
  const bytes = new TextEncoder().encode(markup);
  if (existing)
    return applyBytePatches(source, [{ start: existing.start, end: existing.end, bytes }]);
  // An empty autoFilter is self-closing (`<autoFilter ref=".."/>`), so there is
  // no close tag to insert before; rewrite it into an open/close pair holding
  // the new column. Otherwise insert before the first larger colId.
  if (autoFilter.end === autoFilter.openEnd) {
    const reopened = openMarkup(autoFilter, {}).slice(0, -2) + '>';
    return applyBytePatches(source, [
      {
        start: autoFilter.start,
        end: autoFilter.end,
        bytes: new TextEncoder().encode(`${reopened}${markup}</${autoFilter.rawName}>`)
      }
    ]);
  }
  const following = columns.find((column) => Number(attr(column, 'colId')) > colId);
  const at = following ? following.start : autoFilter.closeStart;
  return applyBytePatches(source, [{ start: at, end: at, bytes }]);
}

/** Set a dropdown (list) validation over `range`, or clear validations on it.
 *  `kind: 'list'` writes the options inline as a comma-joined `formula1`, which
 *  is why values may not contain a comma (the engine's validation rejects one).
 *  `kind: 'listSource'` writes an A1 reference instead, so the options stay in
 *  a range another tab can own; the reference is left as written and follows
 *  rename/delete through the worksheet reference rewrite. A matching existing
 *  entry is replaced in place; otherwise one `dataValidation` is appended to the
 *  sheet's single `dataValidations` container. */
function patchDataValidation(
  source: Uint8Array,
  range: RangeBounds,
  kind: 'list' | 'listSource' | 'none' | 'whole' | 'decimal',
  values: string[],
  rule?: { operator: string; value1: number; value2?: number },
  source_: string = ''
): Uint8Array {
  const root = parseXml(source);
  const ref = `${cellName(range.top, range.left)}:${cellName(range.bottom, range.right)}`;
  const containers = directChildren(root, SHEET, 'dataValidations');
  if (containers.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple data validation groups.');
  const container = containers[0];
  const prefix = container?.prefix ?? root.prefix;
  const name = (local: string) => (prefix ? `${prefix}:${local}` : local);
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  const entries = container
    ? directChildren(container, SHEET, 'dataValidation').filter(
        (node) => attr(node, 'sqref') === ref
      )
    : [];
  if (kind === 'none') {
    if (!entries.length || !container) return source;
    const remaining = directChildren(container, SHEET, 'dataValidation').length - entries.length;
    const removals = entries.map((node) => ({
      start: node.start,
      end: node.end,
      bytes: new Uint8Array()
    }));
    // An empty container is invalid in Excel, so drop it with its last entry.
    if (!remaining)
      return applyBytePatches(source, [
        { start: container.start, end: container.end, bytes: new Uint8Array() }
      ]);
    return applyBytePatches(source, [
      {
        start: container.start,
        end: container.openEnd,
        bytes: encode(openMarkup(container, { count: String(remaining) }))
      },
      ...removals
    ]);
  }
  const validation =
    kind === 'list'
      ? `<${name('dataValidation')} type="list" allowBlank="1" sqref="${ref}">` +
        `<${name('formula1')}>${escapeXmlText(
          `"${values.map((value) => value.replaceAll('"', '""')).join(',')}"`
        )}</${name('formula1')}>` +
        `</${name('dataValidation')}>`
      : kind === 'listSource'
        ? // A range reference stays unquoted so Excel resolves it as a source.
          `<${name('dataValidation')} type="list" allowBlank="1" sqref="${ref}">` +
          `<${name('formula1')}>${escapeXmlText(source_.trim())}</${name('formula1')}>` +
          `</${name('dataValidation')}>`
        : // whole/decimal: a cellIs rule with the numeric bounds in formula1/2.
          `<${name('dataValidation')} type="${kind}" operator="${rule!.operator}" allowBlank="1" sqref="${ref}">` +
          `<${name('formula1')}>${escapeXmlText(String(rule!.value1))}</${name('formula1')}>` +
          (rule!.value2 === undefined
            ? ''
            : `<${name('formula2')}>${escapeXmlText(String(rule!.value2))}</${name('formula2')}>`) +
          `</${name('dataValidation')}>`;
  if (entries.length)
    return applyBytePatches(
      source,
      entries.map((node) => ({ start: node.start, end: node.end, bytes: encode(validation) }))
    );
  if (container) {
    // Keep the count attribute in step so Excel reads the new entry.
    const total = directChildren(container, SHEET, 'dataValidation').length + 1;
    if (container.end === container.openEnd)
      return applyBytePatches(source, [
        {
          start: container.start,
          end: container.end,
          bytes: encode(
            `${openMarkup(container, { count: String(total) }).slice(0, -2)}>${validation}</${container.rawName}>`
          )
        }
      ]);
    return applyBytePatches(source, [
      {
        start: container.start,
        end: container.openEnd,
        bytes: encode(openMarkup(container, { count: String(total) }))
      },
      { start: container.closeStart, end: container.closeStart, bytes: encode(validation) }
    ]);
  }
  return insertWorksheetChild(
    source,
    root,
    'dataValidations',
    `<${name('dataValidations')} count="1">${validation}</${name('dataValidations')}>`
  );
}

/** The cellIs comparison operators a conditional-format rule accepts, matching
 *  the `operator` attribute Excel writes on `<cfRule>`. */
type ConditionalOperator =
  | 'greaterThan'
  | 'lessThan'
  | 'between'
  | 'notBetween'
  | 'greaterThanOrEqual'
  | 'lessThanOrEqual'
  | 'equal'
  | 'notEqual';

const CONDITIONAL_OPERATORS = new Set<string>([
  'greaterThan',
  'lessThan',
  'between',
  'notBetween',
  'greaterThanOrEqual',
  'lessThanOrEqual',
  'equal',
  'notEqual'
]);
/** Operators that compare against two formulas (lower and upper bounds). */
const CONDITIONAL_TWO_BOUND = new Set<string>(['between', 'notBetween']);

/** A cellIs conditional-format rule: the fill applies when the cell value
 *  compares as `operator` against `value1` (and `value2` for between/notBetween). */
type CellIsFormatRule = {
  operator: ConditionalOperator;
  value1: string;
  value2?: string;
  fill: string;
};

type PresetFormatRule = { preset: 'duplicate' | 'unique'; fill: string };

/** A formula rule: the fill applies to every cell in the range for which
 *  `expression` evaluates true. Relative addresses stay relative, so
 *  `$B2>100` shades a whole row from its B column. */
type ExpressionFormatRule = { expression: string; fill: string };

type ConditionalFormatRule = CellIsFormatRule | PresetFormatRule | ExpressionFormatRule;

/** Write numeric inputs as numbers and all other inputs as escaped Excel text literals. */
function conditionalFormulaLiteral(value: string): string {
  const trimmed = value.trim();
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) return trimmed;
  return `"${trimmed.replaceAll('"', '""')}"`;
}

/** Append a `dxf` (differential format) with the given solid fill to
 *  `xl/styles.xml`, or reuse an identical one. Returns the patched styles
 *  bytes and the 0-based `dxfId` the rule references. */
function ensureDxfFill(
  stylesSource: Uint8Array,
  fill: string
): { bytes: Uint8Array; dxfId: number } {
  const root = parseXml(stylesSource);
  const prefix = root.prefix;
  const name = (local: string) => (prefix ? `${prefix}:${local}` : local);
  const rgb = `FF${fill.replace('#', '').toUpperCase()}`;
  const dxfMarkup =
    `<${name('dxf')}><${name('fill')}><${name('patternFill')}>` +
    `<${name('bgColor')} rgb="${rgb}"/>` +
    `</${name('patternFill')}></${name('fill')}></${name('dxf')}>`;
  const containers = directChildren(root, SHEET, 'dxfs');
  const container = containers[0];
  if (containers.length > 1)
    throw new OfficeError('packageInvalid', 'Workbook has multiple dxf groups.');
  if (container) {
    const dxfs = directChildren(container, SHEET, 'dxf');
    for (let index = 0; index < dxfs.length; index += 1) {
      const node = dxfs[index]!;
      const bg = child(child(node, 'fill') ?? node, 'patternFill');
      const colorNode = bg ? child(bg, 'bgColor') : undefined;
      if (attr(colorNode ?? node, 'rgb') === rgb) return { bytes: stylesSource, dxfId: index };
    }
    const total = dxfs.length + 1;
    const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
    if (container.end === container.openEnd)
      return {
        bytes: applyBytePatches(stylesSource, [
          {
            start: container.start,
            end: container.end,
            bytes: encode(
              `${openMarkup(container, { count: String(total) }).slice(0, -2)}>${dxfMarkup}</${container.rawName}>`
            )
          }
        ]),
        dxfId: total - 1
      };
    return {
      bytes: applyBytePatches(stylesSource, [
        {
          start: container.start,
          end: container.openEnd,
          bytes: encode(openMarkup(container, { count: String(total) }))
        },
        { start: container.closeStart, end: container.closeStart, bytes: encode(dxfMarkup) }
      ]),
      dxfId: total - 1
    };
  }
  // No dxfs container yet. CT_Stylesheet orders dxfs after cellXfs and
  // cellStyles, with tableStyles/colors/extLst following it. Insert after the
  // last of cellXfs/cellStyles and before any later sibling.
  const cellXfs = child(root, 'cellXfs');
  if (!cellXfs || root.end === root.openEnd)
    throw new OfficeError('operationUnsupported', 'Workbook styles cannot be safely extended.');
  const cellStyles = child(root, 'cellStyles');
  const markup = `<${name('dxfs')} count="1">${dxfMarkup}</${name('dxfs')}>`;
  const after = cellStyles && cellStyles.start > cellXfs.start ? cellStyles : cellXfs;
  let offset = after.end;
  for (const node of root.children) {
    if (node.kind !== 'element' || node.start <= after.start) continue;
    if (['tableStyles', 'colors', 'extLst'].includes(node.localName)) {
      offset = node.start;
      break;
    }
  }
  return {
    bytes: applyBytePatches(stylesSource, [
      { start: offset, end: offset, bytes: new TextEncoder().encode(markup) }
    ]),
    dxfId: 0
  };
}

/** Set a cellIs conditional-format rule over `range`, or clear the rules on
 *  it. The fill lives in a shared `dxf` in `xl/styles.xml`; the worksheet gets
 *  one `conditionalFormatting` block per range. Re-applying to the same range
 *  replaces its rule. */
function patchConditionalFormat(
  sheetSource: Uint8Array,
  stylesSource: Uint8Array,
  range: RangeBounds,
  rule: ConditionalFormatRule | 'none'
): { sheet: Uint8Array; styles: Uint8Array } {
  const root = parseXml(sheetSource);
  const ref = `${cellName(range.top, range.left)}:${cellName(range.bottom, range.right)}`;
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  const formatting = directChildren(root, SHEET, 'conditionalFormatting');
  const blocks = formatting.filter((node) => attr(node, 'sqref') === ref);
  if (rule === 'none') {
    if (!blocks.length) return { sheet: sheetSource, styles: stylesSource };
    return {
      sheet: applyBytePatches(
        sheetSource,
        blocks.map((node) => ({ start: node.start, end: node.end, bytes: new Uint8Array() }))
      ),
      styles: stylesSource
    };
  }
  const { bytes: styles, dxfId } = ensureDxfFill(stylesSource, rule.fill);
  const prefix = root.prefix;
  const name = (local: string) => (prefix ? `${prefix}:${local}` : local);
  // cfRule@priority must be unique across the sheet. Replacing a block on this
  // range keeps its priority only when it is unused by other rules; a new block
  // or replacement of an imported duplicate takes one past the current maximum.
  let maxPriority = 0;
  const priorityCounts = new Map<number, number>();
  for (const block of directChildren(root, SHEET, 'conditionalFormatting'))
    for (const ruleNode of directChildren(block, SHEET, 'cfRule')) {
      const value = Number(attr(ruleNode, 'priority'));
      if (Number.isInteger(value) && value > 0) {
        priorityCounts.set(value, (priorityCounts.get(value) ?? 0) + 1);
        if (value > maxPriority) maxPriority = value;
      }
    }
  const existingPriority = blocks
    .map((block) => Number(attr(directChildren(block, SHEET, 'cfRule')[0] ?? block, 'priority')))
    .find((value) => Number.isInteger(value) && value > 0);
  const priority =
    existingPriority !== undefined && priorityCounts.get(existingPriority) === 1
      ? existingPriority
      : maxPriority + 1;
  const cfRule =
    'preset' in rule
      ? `<${name('cfRule')} type="${rule.preset === 'duplicate' ? 'duplicateValues' : 'uniqueValues'}" dxfId="${dxfId}" priority="${priority}"/>`
      : 'expression' in rule
        ? `<${name('cfRule')} type="expression" dxfId="${dxfId}" priority="${priority}">` +
          `<${name('formula')}>${escapeXmlText(rule.expression)}</${name('formula')}>` +
          `</${name('cfRule')}>`
        : `<${name('cfRule')} type="cellIs" dxfId="${dxfId}" priority="${priority}" operator="${rule.operator}">` +
          (CONDITIONAL_TWO_BOUND.has(rule.operator)
            ? `<${name('formula')}>${escapeXmlText(conditionalFormulaLiteral(rule.value1))}</${name('formula')}>` +
              `<${name('formula')}>${escapeXmlText(conditionalFormulaLiteral(rule.value2 ?? rule.value1))}</${name('formula')}>`
            : `<${name('formula')}>${escapeXmlText(conditionalFormulaLiteral(rule.value1))}</${name('formula')}>`) +
          `</${name('cfRule')}>`;
  const markup = `<${name('conditionalFormatting')} sqref="${ref}">${cfRule}</${name('conditionalFormatting')}>`;
  if (blocks.length)
    return {
      sheet: applyBytePatches(
        sheetSource,
        blocks.map((node, index) => ({
          start: node.start,
          end: node.end,
          bytes: index === 0 ? encode(markup) : new Uint8Array()
        }))
      ),
      styles
    };
  return {
    sheet: insertWorksheetChild(sheetSource, root, 'conditionalFormatting', markup),
    styles
  };
}

const WORKBOOK_CHILD_ORDER = [
  'fileVersion',
  'fileSharing',
  'workbookPr',
  'workbookProtection',
  'bookViews',
  'sheets',
  'xmlMaps',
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
  // surviving neighbour, the same way Excel does. Deleting a worksheet is a
  // per-sheet decision now: the objects it owns and the charts or pivot caches
  // that name it state their blocker, while unrelated objects never lock the
  // tab. Duplicating still needs the chart/table/pivot objects' lifecycle, so
  // `structureSafe` governs duplicate alone.
  return {
    protected: protectedWorkbook,
    structureSafe: !protectedWorkbook && !safety.packageConstraint
  };
}

/** The exact reason one worksheet cannot be deleted yet. The objects the
 * sheet owns now die with it (#378) - query tables included, their
 * workbook-level connections recycled once nothing else uses them - so a
 * refusal names what actually blocks: an object the engine does not know how
 * to remove, a chart or pivot cache on another tab, or an unmaintained part -
 * a VML control - that still addresses the sheet. */
type SheetDeleteBlocker =
  | 'protected'
  | 'last_visible_sheet'
  | 'shared_part'
  | 'unsupported_owned_part'
  | 'referenced_by_unsupported_part'
  | 'referenced_by_structured_reference';

const SHEET_DELETE_BLOCKERS: Record<
  SheetDeleteBlocker,
  { reason: (detail?: string) => string; message: (detail?: string) => string }
> = {
  protected: {
    reason: () => '工作簿或工作表受保护，不能删除工作表',
    message: () => 'Workbook is protected and read-only.'
  },
  last_visible_sheet: {
    reason: () => '至少保留一张可见工作表',
    message: () => 'At least one visible worksheet must remain.'
  },
  shared_part: {
    reason: () => '该工作表与另一张工作表共享同一个部件，不能安全删除',
    message: () => 'Worksheet package part is shared.'
  },
  unsupported_owned_part: {
    reason: (part) => `该工作表拥有的对象（${part ?? ''}）暂不支持随删清理`,
    message: (part) => `An object this worksheet owns (${part ?? ''}) is not removable yet.`
  },
  referenced_by_unsupported_part: {
    reason: (label) => `${label ?? ''}仍引用该工作表，暂不支持删除`,
    message: (label) => `${label ?? ''} still references this worksheet.`
  },
  referenced_by_structured_reference: {
    reason: (table) =>
      `其他工作表的结构化引用使用了该工作表拥有的表格（${table ?? ''}），暂不支持删除`,
    message: (table) => `Another worksheet still references table ${table ?? ''} on this worksheet.`
  }
};

/** The part a `.rels` file belongs to: `xl/drawings/_rels/drawing1.xml.rels`
 * describes the relationships of `xl/drawings/drawing1.xml`. */
function relationshipOwnerPart(rels: string): string {
  const marker = rels.lastIndexOf('/_rels/');
  return rels.slice(0, marker) + '/' + rels.slice(marker + 7).replace(/\.rels$/, '');
}

/** Relationship types a worksheet can own safely: the part and its own
 * relationships disappear with the sheet, once shared users are sorted out.
 * A pivot table belongs to exactly one worksheet, so it goes with the sheet;
 * the cache definition behind it is shared across tabs and is recycled only
 * once nothing else uses it (#378). A query table also belongs to exactly one
 * worksheet; the workbook-level connection behind it is shared, and the delete
 * recycles it once no surviving query table uses it. A form control's property
 * part (`ctrlProp`) belongs to exactly one worksheet as well: it carries no
 * relationships of its own, so it leaves with the sheet (#378). */
const SHEET_OWNED_TYPES = new Set([
  'drawing',
  'table',
  'comments',
  'vmlDrawing',
  'threadedComment',
  'printerSettings',
  'pivotTable',
  'queryTable',
  'ctrlProp'
]);

/** Relationship types a pivot table can reach below itself: the cache
 * definition it pivots from, shared with every other pivot table that names
 * the same cache. */
const PIVOT_TABLE_OWNED_TYPES = new Set(['pivotCacheDefinition']);

/** Relationship types a worksheet reaches but never owns. Excel hangs the
 * workbook's shared author list off every worksheet that carries a modern
 * comment, yet `xl/persons/person.xml` describes authors for the whole
 * workbook and belongs to none of them: the sheet that goes must leave it
 * behind for the comments still naming those authors. */
const WORKBOOK_SHARED_TYPES = new Set(['person']);

/** Relationship types a drawing or a chart can own below a worksheet: the
 * drawing's charts, images, slicers and timelines, and a chart's colors,
 * style and fills. A slicer or timeline shape addresses its workbook-level
 * cache by NAME, never by relationship, so the cache is recycled separately
 * once the last shape that names it dies (#378). */
const DRAWING_OWNED_TYPES = new Set([
  'chart',
  'chartEx',
  'image',
  'chartColorStyle',
  'chartStyle',
  'slicer',
  'timeline'
]);

/** The parts a worksheet owns through its own relationships: the objects
 * (drawing, table, comments) with everything they in turn own, plus every
 * `.rels` involved. Ownership follows relationships, never directory
 * listings, and anything the engine cannot classify names its part and blocks
 * the delete instead of being guessed away. */
function sheetOwnedParts(
  archive: OoxmlPackage,
  entry: SheetEntry
): {
  blocker?: { code: SheetDeleteBlocker; detail?: string };
  parts: string[];
  /** Cache definitions this sheet's pivot tables pivot from. They are shared
   * resources: the plan keeps them while another pivot table still uses them
   * and recycles them otherwise. */
  pivotCaches: string[];
} {
  const sheetRels = posix.join('xl/worksheets/_rels', `${posix.basename(entry.part)}.rels`);
  const parts = new Set<string>(archive.has(sheetRels) ? [sheetRels] : []);
  const pivotCaches = new Set<string>();
  const follow = (
    rels: string,
    ownerType: string
  ): { code: SheetDeleteBlocker; detail?: string } | undefined => {
    const owner = relationshipOwnerPart(rels);
    const ownerDirectory = owner.slice(0, owner.lastIndexOf('/'));
    const root = parseXml(archive.part(rels));
    if (root.ns !== PACKAGE_REL || root.localName !== 'Relationships')
      return { code: 'unsupported_owned_part', detail: rels };
    for (const relationship of directChildren(root, PACKAGE_REL, 'Relationship')) {
      const type = attr(relationship, 'Type') ?? '';
      const target = attr(relationship, 'Target');
      // External targets (a hyperlink's URL) are not parts at all.
      if (!target || attr(relationship, 'TargetMode') === 'External') continue;
      const part = target.startsWith('/')
        ? posix.normalize(target).slice(1)
        : posix.normalize(posix.join(ownerDirectory, target));
      // A relationship pointing outside the package or at a missing part is
      // not this sheet's to remove.
      if (!archive.has(part)) continue;
      const suffix = type.slice(type.lastIndexOf('/') + 1);
      // A workbook-shared part is not this sheet's to remove: the relationship
      // leaves with the worksheet `.rels`, the part stays for its other users.
      if (ownerType === 'worksheet' && WORKBOOK_SHARED_TYPES.has(suffix)) continue;
      if (ownerType === 'worksheet') {
        if (!SHEET_OWNED_TYPES.has(suffix)) return { code: 'unsupported_owned_part', detail: part };
      } else if (ownerType === 'table') {
        if (suffix !== 'queryTable') return { code: 'unsupported_owned_part', detail: part };
      } else if (!DRAWING_OWNED_TYPES.has(suffix) && !PIVOT_TABLE_OWNED_TYPES.has(suffix))
        return { code: 'unsupported_owned_part', detail: part };
      if (suffix === 'pivotCacheDefinition') pivotCaches.add(part);
      parts.add(part);
      // A cache definition is a shared-resource boundary: the records it
      // points at are part of its own closure, recycled by the plan only when
      // the definition's last user goes. Walking into it here would report
      // the records as an object the sheet owns and block every pivot delete.
      if (suffix === 'pivotCacheDefinition') continue;
      const nested = posix.join(
        part.slice(0, part.lastIndexOf('/')),
        '_rels',
        `${posix.basename(part)}.rels`
      );
      if (archive.has(nested)) {
        parts.add(nested);
        // Charts bring their own relationships (colors, style, fills); a
        // legacy drawing may bring control properties, which state their
        // blocker through the same recursion.
        const blocker = follow(nested, suffix);
        if (blocker) return blocker;
      }
    }
    return undefined;
  };
  const blocker = archive.has(sheetRels) ? follow(sheetRels, 'worksheet') : undefined;
  return blocker
    ? { blocker, parts: [], pivotCaches: [] }
    : { parts: [...parts], pivotCaches: [...pivotCaches] };
}

/** Owned parts a surviving relationship still needs. An image another drawing
 * fills with, a chart a second tab anchors, a drawing shared with a surviving
 * worksheet - every part a relationship that is not going away still targets
 * stays, so the recycle never orphans the neighbours (#378). */
function sharedOwnedParts(
  archive: OoxmlPackage,
  sheetPart: string,
  owned: readonly string[]
): Set<string> {
  const candidates = new Set(owned);
  const kept = new Set<string>();
  const files: Array<{ owner: string; targets: string[] }> = [];
  for (const name of archive.names()) {
    if (!name.includes('/_rels/') || !name.endsWith('.rels')) continue;
    const owner = relationshipOwnerPart(name);
    const ownerDirectory = owner.slice(0, owner.lastIndexOf('/'));
    const targets: string[] = [];
    const root = parseXml(archive.part(name));
    if (root.ns === PACKAGE_REL && root.localName === 'Relationships')
      for (const relationship of directChildren(root, PACKAGE_REL, 'Relationship')) {
        const target = attr(relationship, 'Target');
        if (!target || attr(relationship, 'TargetMode') === 'External') continue;
        const part = target.startsWith('/')
          ? posix.normalize(target).slice(1)
          : posix.normalize(posix.join(ownerDirectory, target));
        if (archive.has(part)) targets.push(part);
      }
    files.push({ owner, targets });
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const file of files) {
      // The deleted worksheet's own relationships always go; a relationship
      // file leaves with its owner, and an owner kept here still counts.
      if (file.owner === sheetPart) continue;
      if (candidates.has(file.owner) && !kept.has(file.owner)) continue;
      // A retained owner still needs its relationship IDs to resolve. The
      // relationship file is not itself a relationship target.
      const rels = posix.join(
        file.owner.slice(0, file.owner.lastIndexOf('/')),
        '_rels',
        `${posix.basename(file.owner)}.rels`
      );
      if (candidates.has(rels) && !kept.has(rels)) {
        kept.add(rels);
        changed = true;
      }
      for (const part of file.targets)
        if (candidates.has(part) && !kept.has(part)) {
          kept.add(part);
          changed = true;
        }
    }
  }
  return kept;
}

/** Everything a pivot cache definition brings with it: the definition itself,
 * the records part it points at, and the `.rels` of both. Excel stores the
 * cache definition once per workbook and lets several pivot tables share it,
 * so this closure is only ever recycled as a unit. */
function pivotCacheClosure(archive: OoxmlPackage, definition: string): string[] {
  const closure = new Set<string>([definition]);
  const relsFor = (part: string): string =>
    posix.join(part.slice(0, part.lastIndexOf('/')), '_rels', `${posix.basename(part)}.rels`);
  const rels = relsFor(definition);
  if (!archive.has(rels)) return [...closure];
  closure.add(rels);
  const root = parseXml(archive.part(rels));
  if (root.ns !== PACKAGE_REL || root.localName !== 'Relationships') return [...closure];
  const directory = definition.slice(0, definition.lastIndexOf('/'));
  for (const relationship of directChildren(root, PACKAGE_REL, 'Relationship')) {
    const target = attr(relationship, 'Target');
    if (!target || attr(relationship, 'TargetMode') === 'External') continue;
    const part = target.startsWith('/')
      ? posix.normalize(target).slice(1)
      : posix.normalize(posix.join(directory, target));
    if (archive.has(part)) {
      closure.add(part);
      const partRels = relsFor(part);
      if (archive.has(partRels)) closure.add(partRels);
    }
  }
  return [...closure];
}

/** Cache definitions that still have a user after `removed` parts disappear.
 * A definition leaves with the last pivot table that pivots from it; a
 * definition still named by a surviving pivot table, or by an extension part
 * the engine cannot rewire (a slicer or timeline cache), stays. The workbook's
 * own `<pivotCaches>` registration is not a user - the delete maintains it -
 * so it never keeps a definition alive on its own. */
function pivotCachesInUse(
  archive: OoxmlPackage,
  removed: ReadonlySet<string>,
  definitions: readonly string[]
): Set<string> {
  const inUse = new Set<string>();
  if (definitions.length === 0) return inUse;
  const candidates = new Set(definitions);
  for (const name of archive.names()) {
    if (!name.endsWith('.rels') || removed.has(name)) continue;
    const owner = relationshipOwnerPart(name);
    // The definition's own relationships (its records part) do not keep it.
    if (candidates.has(owner)) continue;
    // A relationship file that leaves with a removed part cannot keep it
    // either, and neither can the pivot table it belongs to.
    if (removed.has(owner)) continue;
    // The workbook registration is part of the package bookkeeping, not a
    // reader of the cache: it goes when the definition goes.
    if (owner === 'xl/workbook.xml') continue;
    const root = parseXml(archive.part(name));
    if (root.ns !== PACKAGE_REL || root.localName !== 'Relationships') continue;
    const directory = owner.slice(0, owner.lastIndexOf('/'));
    for (const relationship of directChildren(root, PACKAGE_REL, 'Relationship')) {
      const target = attr(relationship, 'Target');
      if (!target || attr(relationship, 'TargetMode') === 'External') continue;
      const part = target.startsWith('/')
        ? posix.normalize(target).slice(1)
        : posix.normalize(posix.join(directory, target));
      if (candidates.has(part)) inUse.add(part);
    }
  }
  return inUse;
}

/** The workbook-level `<pivotCache>` registrations that address `definition`,
 * plus the `cacheId` each one carries. Excel keys a pivot table to its cache
 * through this pair, so a recycled definition has to take its registration
 * with it and a kept one has to keep it. */
function workbookPivotCacheRegistrations(
  archive: OoxmlPackage,
  definition: string
): Array<{ cacheId: string | undefined; relationshipId: string }> {
  const registrations: Array<{ cacheId: string | undefined; relationshipId: string }> = [];
  const rels = 'xl/_rels/workbook.xml.rels';
  const ids = new Set<string>();
  if (archive.has(rels)) {
    const root = parseXml(archive.part(rels));
    if (root.ns === PACKAGE_REL && root.localName === 'Relationships')
      for (const relationship of directChildren(root, PACKAGE_REL, 'Relationship')) {
        const target = attr(relationship, 'Target');
        if (!target || attr(relationship, 'TargetMode') === 'External') continue;
        const part = target.startsWith('/')
          ? posix.normalize(target).slice(1)
          : posix.normalize(posix.join('xl', target));
        const id = attr(relationship, 'Id');
        if (part === definition && id) ids.add(id);
      }
  }
  const workbook = parseXml(archive.part('xl/workbook.xml'));
  if (workbook.ns !== SHEET || workbook.localName !== 'workbook') return registrations;
  for (const group of directChildren(workbook, SHEET, 'pivotCaches'))
    for (const cache of directChildren(group, SHEET, 'pivotCache')) {
      const relationshipId = attr(cache, 'id', REL);
      if (!relationshipId || !ids.has(relationshipId)) continue;
      registrations.push({ cacheId: attr(cache, 'cacheId'), relationshipId });
    }
  return registrations;
}

/** Drop the workbook `<pivotCache>` registrations a recycled cache definition
 * leaves behind, so the workbook never names a cache that is gone. */
function removeWorkbookPivotCaches(
  source: Uint8Array,
  relationshipIds: ReadonlySet<string>
): Uint8Array {
  if (relationshipIds.size === 0) return source;
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'workbook')
    throw new OfficeError('packageInvalid', 'Workbook root is invalid.');
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  for (const group of directChildren(root, SHEET, 'pivotCaches')) {
    const entries = directChildren(group, SHEET, 'pivotCache');
    const dropped = entries.filter((cache) => {
      const id = attr(cache, 'id', REL);
      return id !== undefined && relationshipIds.has(id);
    });
    if (dropped.length === 0) continue;
    // An empty group is invalid content: the whole element leaves with its
    // last registration.
    if (dropped.length === entries.length) {
      patches.push({ start: group.start, end: group.end, bytes: new Uint8Array() });
      continue;
    }
    for (const cache of dropped)
      patches.push({ start: cache.start, end: cache.end, bytes: new Uint8Array() });
  }
  return patches.length === 0 ? source : applyBytePatches(source, patches);
}

/** The workbook connections a delete recycles with the sheet's query tables.
 * A connection leaves once every query table using it dies with the sheet;
 * when the last connection goes, the part itself leaves too. A connection any
 * surviving part still names stays byte-for-byte, and its SQL command text
 * keeps the deleted sheet's name as a historical snapshot - the same
 * semantics a surviving pivot cache has over its deleted source (#378). */
function recycledWorkbookConnections(
  archive: OoxmlPackage,
  removed: ReadonlySet<string>
): { ids: Set<string>; dropPart: boolean } {
  const empty = { ids: new Set<string>(), dropPart: false };
  if (!archive.has('xl/connections.xml')) return empty;
  const candidates = new Set<string>();
  for (const part of removed) {
    if (!part.startsWith('xl/queryTables/') || !part.endsWith('.xml')) continue;
    const id = attr(parseXml(archive.part(part)), 'connectionId');
    if (id) candidates.add(id);
  }
  if (candidates.size === 0) return empty;
  // Anything that survives and still names a connection id keeps it alive: a
  // query table on another tab, or a part the engine does not model.
  for (const name of archive.names()) {
    if (candidates.size === 0) break;
    if (removed.has(name) || name === 'xl/connections.xml' || !name.endsWith('.xml')) continue;
    walkElements(parseXml(archive.part(name)), (element) => {
      const id = attr(element, 'connectionId');
      if (id) candidates.delete(id);
    });
  }
  if (candidates.size === 0) return empty;
  const root = parseXml(archive.part('xl/connections.xml'));
  if (root.ns !== SHEET || root.localName !== 'connections') return empty;
  const kept = directChildren(root, SHEET, 'connection').filter(
    (connection) => !candidates.has(attr(connection, 'id') ?? '')
  );
  return { ids: candidates, dropPart: kept.length === 0 };
}

/** Drop the `<connection>` elements a delete recycles, so the workbook never
 * names a connection whose query tables are all gone. */
function removeWorkbookConnections(source: Uint8Array, ids: ReadonlySet<string>): Uint8Array {
  if (ids.size === 0) return source;
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'connections')
    throw new OfficeError('packageInvalid', 'Connections root is invalid.');
  const patches = directChildren(root, SHEET, 'connection')
    .filter((connection) => ids.has(attr(connection, 'id') ?? ''))
    .map((connection) => ({
      start: connection.start,
      end: connection.end,
      bytes: new Uint8Array()
    }));
  return patches.length === 0 ? source : applyBytePatches(source, patches);
}

/** Workbook-level slicer and timeline caches a delete recycles once the last
 *  shape that names them dies with the sheet. A shape addresses its cache by
 *  NAME (`cache="..."` on the slicer or timeline element), never by
 *  relationship, so the check walks every shape part: a cache no surviving
 *  shape names any more leaves with its part, workbook relationship and
 *  content-type override, the way a connection follows its last query table
 *  (#378). A cache that never had a shape on this sheet is not this delete's
 *  to recycle. */
function recycledSlicerCaches(archive: OoxmlPackage, removed: ReadonlySet<string>): string[] {
  const names = new Set<string>();
  for (const part of removed) {
    if (!part.startsWith('xl/slicers/') && !part.startsWith('xl/timelines/')) continue;
    walkElements(parseXml(archive.part(part)), (element) => {
      const cache = attr(element, 'cache');
      if (cache) names.add(cache);
    });
  }
  if (names.size === 0) return [];
  const recycled: string[] = [];
  const rels = 'xl/_rels/workbook.xml.rels';
  if (!archive.has(rels)) return recycled;
  const root = parseXml(archive.part(rels));
  if (root.ns !== PACKAGE_REL || root.localName !== 'Relationships') return recycled;
  for (const relationship of directChildren(root, PACKAGE_REL, 'Relationship')) {
    const type = attr(relationship, 'Type') ?? '';
    const suffix = type.slice(type.lastIndexOf('/') + 1);
    if (suffix !== 'slicerCache' && suffix !== 'timelineCache') continue;
    const target = attr(relationship, 'Target');
    if (!target || attr(relationship, 'TargetMode') === 'External') continue;
    const part = target.startsWith('/')
      ? posix.normalize(target).slice(1)
      : posix.normalize(posix.join('xl', target));
    if (!archive.has(part)) continue;
    const definition = parseXml(archive.part(part));
    const name = attr(definition, 'name');
    // A cache without a name cannot be addressed by any shape; leave it alone.
    if (!name || !names.has(name)) continue;
    let named = false;
    for (const shape of archive.names()) {
      if (named) break;
      if (removed.has(shape)) continue;
      if (!shape.startsWith('xl/slicers/') && !shape.startsWith('xl/timelines/')) continue;
      walkElements(parseXml(archive.part(shape)), (element) => {
        if (attr(element, 'cache') === name) named = true;
      });
    }
    if (!named) recycled.push(part);
  }
  return recycled;
}

/** A table the deleted sheet owns dies with it, but another worksheet's
 * formula may still use `Table1[Col]`. Excel invalidates such references;
 * until that rewrite is modelled, the table states its own blocker instead of
 * leaving every reader with a dangling name. */
function recycledSlicerAndTimelineCaches(
  archive: OoxmlPackage,
  removed: ReadonlySet<string>
): { parts: string[]; workbookRelIds: Set<string> } {
  const candidateSlicers = new Set<string>();
  const candidateTimelines = new Set<string>();
  const collectCacheNames = (
    part: string,
    itemName: 'slicer' | 'timeline',
    target: Set<string>
  ) => {
    walkElements(parseXml(archive.part(part)), (element) => {
      if (element.localName !== itemName) return;
      const cache = attr(element, 'cache');
      if (cache) target.add(cache);
    });
  };
  for (const part of removed) {
    if (part.startsWith('xl/slicers/') && part.endsWith('.xml') && archive.has(part))
      collectCacheNames(part, 'slicer', candidateSlicers);
    else if (part.startsWith('xl/timelines/') && part.endsWith('.xml') && archive.has(part))
      collectCacheNames(part, 'timeline', candidateTimelines);
  }
  if (candidateSlicers.size === 0 && candidateTimelines.size === 0)
    return { parts: [], workbookRelIds: new Set() };

  for (const name of archive.names()) {
    if (removed.has(name) || !name.endsWith('.xml')) continue;
    if (name.startsWith('xl/slicers/') && candidateSlicers.size > 0) {
      walkElements(parseXml(archive.part(name)), (element) => {
        if (element.localName !== 'slicer') return;
        const cache = attr(element, 'cache');
        if (cache) candidateSlicers.delete(cache);
      });
    } else if (name.startsWith('xl/timelines/') && candidateTimelines.size > 0) {
      walkElements(parseXml(archive.part(name)), (element) => {
        if (element.localName !== 'timeline') return;
        const cache = attr(element, 'cache');
        if (cache) candidateTimelines.delete(cache);
      });
    }
  }
  if (candidateSlicers.size === 0 && candidateTimelines.size === 0)
    return { parts: [], workbookRelIds: new Set() };

  const recycledDefinitions = new Set<string>();
  const parts = new Set<string>();
  for (const name of archive.names()) {
    if (removed.has(name) || !name.endsWith('.xml')) continue;
    if (name.startsWith('xl/slicerCaches/') && candidateSlicers.size > 0) {
      const root = parseXml(archive.part(name));
      const cacheName = attr(root, 'name');
      if (
        root.localName === 'slicerCacheDefinition' &&
        cacheName &&
        candidateSlicers.has(cacheName)
      ) {
        recycledDefinitions.add(name);
        parts.add(name);
        const rels = posix.join('xl/slicerCaches/_rels', `${posix.basename(name)}.rels`);
        if (archive.has(rels)) parts.add(rels);
      }
    } else if (name.startsWith('xl/timelineCaches/') && candidateTimelines.size > 0) {
      const root = parseXml(archive.part(name));
      const cacheName = attr(root, 'name');
      if (
        root.localName === 'timelineCacheDefinition' &&
        cacheName &&
        candidateTimelines.has(cacheName)
      ) {
        recycledDefinitions.add(name);
        parts.add(name);
        const rels = posix.join('xl/timelineCaches/_rels', `${posix.basename(name)}.rels`);
        if (archive.has(rels)) parts.add(rels);
      }
    }
  }
  const workbookRelIds = new Set<string>();
  if (recycledDefinitions.size > 0 && archive.has('xl/_rels/workbook.xml.rels')) {
    const root = parseXml(archive.part('xl/_rels/workbook.xml.rels'));
    if (root.ns === PACKAGE_REL && root.localName === 'Relationships')
      for (const relationship of directChildren(root, PACKAGE_REL, 'Relationship')) {
        const target = attr(relationship, 'Target');
        if (!target || attr(relationship, 'TargetMode') === 'External') continue;
        const part = target.startsWith('/')
          ? posix.normalize(target).slice(1)
          : posix.normalize(posix.join('xl', target));
        const id = attr(relationship, 'Id');
        if (recycledDefinitions.has(part) && id) workbookRelIds.add(id);
      }
  }
  return { parts: [...parts], workbookRelIds };
}

/** Drop the workbook `<extLst>` `<slicerCache>` / `<timelineCache>` entries for
 * recycled caches, pruning empty groups and empty `<ext>` / `<extLst>` wrappers
 * without disturbing unrelated workbook extensions (#1027). */
function removeWorkbookExtensionCaches(
  source: Uint8Array,
  relationshipIds: ReadonlySet<string>
): Uint8Array {
  if (relationshipIds.size === 0) return source;
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'workbook')
    throw new OfficeError('packageInvalid', 'Workbook root is invalid.');
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  for (const extLst of directChildren(root, SHEET, 'extLst')) {
    const exts = directChildren(extLst, SHEET, 'ext');
    const extPatches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
    let droppedExts = 0;
    for (const ext of exts) {
      const childElements = ext.children.filter(
        (node): node is XmlElement => node.kind === 'element'
      );
      const groupPatches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
      let droppedGroups = 0;
      for (const group of childElements) {
        if (group.localName !== 'slicerCaches' && group.localName !== 'timelineCaches') continue;
        const entryName = group.localName === 'slicerCaches' ? 'slicerCache' : 'timelineCache';
        const entries = group.children.filter(
          (node): node is XmlElement => node.kind === 'element' && node.localName === entryName
        );
        const dropped = entries.filter((entry) => {
          const id = attr(entry, 'id', REL);
          return id !== undefined && relationshipIds.has(id);
        });
        if (dropped.length === 0) continue;
        if (dropped.length === entries.length) {
          droppedGroups++;
          groupPatches.push({ start: group.start, end: group.end, bytes: new Uint8Array() });
        } else {
          for (const entry of dropped)
            groupPatches.push({ start: entry.start, end: entry.end, bytes: new Uint8Array() });
        }
      }
      if (groupPatches.length === 0) continue;
      if (droppedGroups === childElements.length) {
        droppedExts++;
        extPatches.push({ start: ext.start, end: ext.end, bytes: new Uint8Array() });
      } else {
        extPatches.push(...groupPatches);
      }
    }
    if (extPatches.length === 0) continue;
    if (droppedExts === exts.length) {
      patches.push({ start: extLst.start, end: extLst.end, bytes: new Uint8Array() });
    } else {
      patches.push(...extPatches);
    }
  }
  return patches.length === 0 ? source : applyBytePatches(source, patches);
}

/** A table the deleted sheet owns dies with it, but another worksheet's
 * formula may still use `Table1[Col]`. Excel invalidates such references;
 * until that rewrite is modelled, the table states its own blocker instead of
 * leaving every reader with a dangling name. */
function structuredReferenceToRemovedTable(
  archive: OoxmlPackage,
  catalog: SheetEntry[],
  dependent: RenameDependentParts,
  removed: ReadonlySet<string>
): string | undefined {
  const tables: string[] = [];
  for (const part of dependent.tables)
    if (removed.has(part)) {
      const root = parseXml(archive.part(part));
      if (root.ns !== SHEET || root.localName !== 'table') continue;
      const displayName = attr(root, 'displayName');
      if (displayName) tables.push(displayName);
    }
  if (tables.length === 0) return undefined;
  const escape = (name: string): string => name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const mentioned = new RegExp(tables.map((name) => `${escape(name)}\\[`).join('|'), 'i');
  const carriers = new Set<string>([
    'xl/workbook.xml',
    ...catalog.map((sheet) => sheet.part),
    ...dependent.charts,
    ...dependent.chartExtensions,
    ...dependent.tables,
    ...dependent.pivotCaches,
    ...dependent.controlProperties,
    ...dependent.drawings
  ]);
  const formulaElements = new Set([
    'f',
    'formula',
    'formula1',
    'formula2',
    'fx',
    'definedName',
    'calculatedColumnFormula',
    'totalsRowFormula'
  ]);
  const referenceAttributes = new Set(['location', 'textlink', 'fmlaLink', 'fmlaRange']);
  for (const part of carriers) {
    if (removed.has(part) || !archive.has(part)) continue;
    const candidates: string[] = [];
    let sourceTable: string | undefined;
    walkElements(parseXml(archive.part(part)), (element) => {
      // A pivot cache can source a table by name instead of a sheet.
      if (element.ns === SHEET && element.localName === 'worksheetSource') {
        const name = attr(element, 'name');
        if (name)
          sourceTable ??= tables.find(
            (table) => table.toLocaleLowerCase('en-US') === name.toLocaleLowerCase('en-US')
          );
      }
      if (formulaElements.has(element.localName) && element.end !== element.openEnd)
        candidates.push(text(element));
      for (const attribute of element.attrs)
        if (referenceAttributes.has(attribute.localName)) candidates.push(attribute.value);
    });
    if (sourceTable) return sourceTable;
    for (const value of candidates)
      if (mentioned.test(value))
        return tables.find((table) => new RegExp(`${escape(table)}\\[`, 'i').test(value));
  }
  return undefined;
}

/** Per-package scans shared by every sheet's deletion plan. Computing them
 * once - instead of once per sheet - keeps the inspection a bounded pass over
 * the chart, pivot and unmaintained parts, however many tabs there are. */
type SheetDeleteContext = {
  dependent: RenameDependentParts;
  unsupportedParts: Map<string, Set<string>>;
};

function sheetDeleteContext(archive: OoxmlPackage, catalog: SheetEntry[]): SheetDeleteContext {
  const dependent = renameDependentParts(archive);
  return {
    dependent,
    unsupportedParts: unsupportedSheetReferences(archive, catalog, dependent)
  };
}

/** What deleting one worksheet does to the package: every part that
 * disappears with it, or the reason it cannot be deleted yet. Inspect and
 * apply share this one plan, so they can never disagree about which sheet
 * deletes and what it takes with it. */
type SheetDeletionPlan = {
  blocker?: { code: SheetDeleteBlocker; detail?: string };
  removals: string[];
  /** Cache definitions this delete recycles: the workbook `<pivotCache>`
   * registrations and relationships for these have to leave too, or the
   * workbook names a cache that no longer exists. */
  recycledPivotCaches: string[];
  /** Connection ids this delete recycles with the sheet's query tables. When
   * the last connection goes, `xl/connections.xml` joins the removals and its
   * workbook relationship leaves too; otherwise the elements are dropped from
   * a surviving part (#378). */
  recycledConnectionIds: string[];
  recycledExtensionCacheParts: string[];
  recycledExtensionCacheRelIds: string[];
  /** `.rels` entries the slicer cascade drops from surviving drawings, and
   * the anchors that leave the drawing XML with them (#378). */
  shapeRelationshipDrops: Record<string, string[]>;
  shapeAnchorDrops: Record<string, string[]>;
  /** Slicer/timeline shapes this delete cascades off surviving worksheets,
   * reported to the UI so the user learns what left with the sheet (#1482). */
  cascadeEntries: SheetDeletionCascadeEntry[];
};

type SheetDeletionCascadeEntry = {
  /** Name of the surviving worksheet that hosted the removed shape. */
  sheet: string;
  kind: 'slicer' | 'timeline';
  /** Shape display name (`name`/`caption`), empty when absent. */
  name: string;
};

/** The removal list walks the ownership closure first, then the shared
 * resources stay behind: a chart the sheet owns that another tab also anchors
 * is not removed, and it is also not allowed to dangle - it simply keeps
 * counting as a chart that references this sheet. The order of the blockers is
 * stable, so inspect and apply always agree on the reason. */
function sheetDeletionPlan(
  archive: OoxmlPackage,
  catalog: SheetEntry[],
  index: number,
  context: SheetDeleteContext,
  protectedWorkbook: boolean
): SheetDeletionPlan {
  const entry = catalog[index]!;
  const refuse = (code: SheetDeleteBlocker, detail?: string): SheetDeletionPlan => ({
    blocker: detail === undefined ? { code } : { code, detail },
    removals: [],
    recycledPivotCaches: [],
    recycledConnectionIds: [],
    recycledExtensionCacheParts: [],
    recycledExtensionCacheRelIds: [],
    shapeRelationshipDrops: {},
    shapeAnchorDrops: {},
    cascadeEntries: []
  });
  if (protectedWorkbook) return refuse('protected');
  if (
    catalog.filter((sheet) => sheet.visibility === 'visible').length === 1 &&
    entry.visibility === 'visible'
  )
    return refuse('last_visible_sheet');
  if (catalog.some((sheet) => sheet.id !== entry.id && sheet.part === entry.part))
    return refuse('shared_part');
  const owned = sheetOwnedParts(archive, entry);
  if (owned.blocker) return refuse(owned.blocker.code, owned.blocker.detail);
  const kept = sharedOwnedParts(archive, entry.part, owned.parts);
  const removals = [...new Set([entry.part, ...owned.parts])].filter((part) => !kept.has(part));
  const removed = new Set(removals);
  // The query tables this sheet owns die with it, and the workbook
  // connections only they used follow: the `<connection>` elements leave
  // connections.xml, and once the last connection goes the part itself joins
  // the removals (#378).
  const connections = recycledWorkbookConnections(archive, removed);
  if (connections.dropPart) {
    removals.push('xl/connections.xml');
    removed.add('xl/connections.xml');
  }
  const extensionCaches = recycledSlicerAndTimelineCaches(archive, removed);
  for (const part of extensionCaches.parts) {
    removals.push(part);
    removed.add(part);
  }
  // The slicer and timeline shapes this sheet hosted die with it; the
  // workbook-level caches they named follow once no surviving shape still
  // names them (#378).
  for (const part of recycledSlicerCaches(archive, removed)) {
    removals.push(part);
    removed.add(part);
  }
  // Charts that survive the delete follow it like cell formulas: their series,
  // category and title references to the deleted sheet become #REF! (3D spans
  // shrink), and the rendered chart reports the deleted source instead of
  // drawing the cached snapshot as current data (#378).
  // A cache definition that still names this sheet as its source blocks the
  // delete - but only when it outlives the sheet. The pivot tables this sheet
  // owns take their own caches with them, and a cache whose last user is one
  // of those is recycled rather than left dangling.
  const candidates = owned.pivotCaches.filter((part) => !removed.has(part));
  const survivingCaches = pivotCachesInUse(archive, removed, candidates);
  const recycledPivotCaches = candidates.filter(
    (part) => !survivingCaches.has(part) && archive.has(part)
  );
  // A surviving cache definition still reading this sheet keeps its source
  // text verbatim as a historical snapshot (#378): like Excel after deleting
  // a source worksheet, the pivot keeps its last data and refresh reports the
  // broken source instead of succeeding silently. The rename resolver matches
  // live sheets only, so the stale `sheet=` text never resurfaces as a
  // phantom blocker, and the cache parts stay whitelisted in the unsupported
  // part scan.
  for (const definition of recycledPivotCaches) {
    // Relationships into the recycled closure from parts the engine does not
    // model still block: rewiring them is not this delete's to guess.
    for (const part of pivotCacheClosureRelDependents(archive, definition, removed))
      return refuse('unsupported_owned_part', part);
  }
  // A recycled pivot cache takes the slicer and timeline caches that name it
  // by workbook cacheId with it, and those take every shape that names them -
  // on any worksheet, including a surviving one, the way Excel removes a
  // slicer with its pivot table. What the cascade cannot trace still refuses,
  // naming the part (#378).
  const cascade = slicerCascadePlan(archive, removed, recycledPivotCaches);
  if (cascade.blocker) return refuse('unsupported_owned_part', cascade.blocker);
  for (const part of [...cascade.caches, ...cascade.shapes]) {
    removals.push(part);
    removed.add(part);
  }
  for (const part of context.unsupportedParts.get(entry.name) ?? []) {
    if (removed.has(part)) continue;
    // A surviving query table or connection keeps its SQL command text as a
    // historical snapshot of the deleted sheet, the way a surviving pivot
    // cache keeps its rows: neither follows the delete, and once the query
    // tables' own lifecycle is maintained neither blocks it (#378).
    if (part.startsWith('xl/queryTables/') || part === 'xl/connections.xml') continue;
    return refuse('referenced_by_unsupported_part', unsupportedPartLabel(part));
  }
  const table = structuredReferenceToRemovedTable(archive, catalog, context.dependent, removed);
  if (table) return refuse('referenced_by_structured_reference', table);
  return {
    removals,
    recycledPivotCaches,
    recycledConnectionIds: [...connections.ids],
    recycledExtensionCacheParts: extensionCaches.parts,
    recycledExtensionCacheRelIds: [...extensionCaches.workbookRelIds],
    shapeRelationshipDrops: cascade.relationshipDrops,
    shapeAnchorDrops: cascade.anchorDrops,
    cascadeEntries: cascade.entries
  };
}

/** Slicer and timeline caches that address a pivot cache definition through
 *  the workbook `cacheId` in XML, without a relationship targeting the
 *  definition itself. Excel keys these extension parts by ID, so a delete that
 *  recycles the definition must take them with it (#378). */
function pivotCacheIdExtensionCaches(
  archive: OoxmlPackage,
  definition: string,
  removed: ReadonlySet<string>
): string[] {
  const dependents: string[] = [];
  const cacheIds = new Set(
    workbookPivotCacheRegistrations(archive, definition)
      .map((registration) => registration.cacheId)
      .filter((id): id is string => id !== undefined)
  );
  for (const name of archive.names()) {
    if (
      removed.has(name) ||
      !name.endsWith('.xml') ||
      (!name.startsWith('xl/slicerCaches/') && !name.startsWith('xl/timelineCaches/'))
    )
      continue;
    let referencesCache = false;
    walkElements(parseXml(archive.part(name)), (element) => {
      if (
        element.ns.startsWith('http://schemas.microsoft.com/office/spreadsheetml/') &&
        cacheIds.has(attr(element, 'pivotCacheId') ?? '')
      )
        referencesCache = true;
    });
    if (referencesCache) dependents.push(name);
  }
  return dependents;
}

/** Relationships into a recycled pivot cache closure from parts the engine
 *  does not model. The workbook's own registration and the pivot tables that
 *  use the cache are handled by the plan itself; anything else still blocks,
 *  because rewiring it is not this delete's to guess. */
function pivotCacheClosureRelDependents(
  archive: OoxmlPackage,
  definition: string,
  removed: ReadonlySet<string>
): string[] {
  const dependents: string[] = [];
  const closure = new Set(pivotCacheClosure(archive, definition));
  for (const name of archive.names()) {
    if (!name.endsWith('.rels') || removed.has(name)) continue;
    const owner = relationshipOwnerPart(name);
    if (closure.has(owner) || removed.has(owner)) continue;
    const root = parseXml(archive.part(name));
    if (root.ns !== PACKAGE_REL || root.localName !== 'Relationships') continue;
    const directory = owner.slice(0, owner.lastIndexOf('/'));
    for (const relationship of directChildren(root, PACKAGE_REL, 'Relationship')) {
      const target = attr(relationship, 'Target');
      if (!target || attr(relationship, 'TargetMode') === 'External') continue;
      const part = target.startsWith('/')
        ? posix.normalize(target).slice(1)
        : posix.normalize(posix.join(directory, target));
      if (!closure.has(part)) continue;
      if (owner === 'xl/workbook.xml' || owner.startsWith('xl/pivotTables/')) continue;
      dependents.push(part);
    }
  }
  return dependents;
}

/** Drop the `<Relationship>` entries with the given Ids from a `.rels` part. */
function removeRelationshipEntries(source: Uint8Array, ids: ReadonlySet<string>): Uint8Array {
  if (ids.size === 0) return source;
  const root = parseXml(source);
  if (root.ns !== PACKAGE_REL || root.localName !== 'Relationships')
    throw new OfficeError('packageInvalid', 'Relationships root is invalid.');
  const patches = directChildren(root, PACKAGE_REL, 'Relationship')
    .filter((item) => ids.has(attr(item, 'Id') ?? ''))
    .map((item) => ({ start: item.start, end: item.end, bytes: new Uint8Array() }));
  return patches.length === 0 ? source : applyBytePatches(source, patches);
}

/** Drop every top-level anchor of a drawing that references one of the given
 *  relationship Ids. A slicer or timeline shape is anchored through its whole
 *  `mc:AlternateContent` block, so removing the relationship without the
 *  anchor would leave the drawing pointing at a relationship that is gone. */
function removeDrawingAnchors(source: Uint8Array, ids: ReadonlySet<string>): Uint8Array {
  if (ids.size === 0) return source;
  const root = parseXml(source);
  const patches = root.children
    .filter(
      (node): node is XmlElement =>
        node.kind === 'element' &&
        node.end !== node.openEnd &&
        (() => {
          let references = false;
          walkElements(node, (element) => {
            if (ids.has(attr(element, 'id', REL) ?? '')) references = true;
          });
          return references;
        })()
    )
    .map((node) => ({ start: node.start, end: node.end, bytes: new Uint8Array() }));
  return patches.length === 0 ? source : applyBytePatches(source, patches);
}

/** The slicer and timeline parts that follow a recycled pivot cache: the
 *  caches that name the cache by workbook `cacheId`, and every shape - on any
 *  worksheet, including a surviving one - that names one of those caches
 *  (`cache="..."`, a NAME, never a relationship). Excel removes a slicer with
 *  its pivot table, so the delete cascades rather than refuse. Everything the
 *  engine cannot trace - a cache without a name, a shape carrying
 *  relationships of its own, an anchor shared with an object that stays, a
 *  surviving relationship into a recycled cache - still refuses with the
 *  part named, because guessing is not allowed (#378). */
function slicerCascadePlan(
  archive: OoxmlPackage,
  removed: ReadonlySet<string>,
  definitions: readonly string[]
): {
  blocker?: string;
  caches: string[];
  shapes: string[];
  /** `.rels` part -> relationship Ids to drop (hosting drawings that
   * survive keep their file, only the shape's entry leaves). */
  relationshipDrops: Record<string, string[]>;
  /** drawing part -> the dropped relationship Ids, so the anchored block
   * leaves the drawing XML together with its entry. */
  anchorDrops: Record<string, string[]>;
  /** Shapes on surviving worksheets, with host sheet and display name. */
  entries: SheetDeletionCascadeEntry[];
} {
  const empty = {
    caches: [],
    shapes: [],
    relationshipDrops: {},
    anchorDrops: {},
    entries: []
  };
  const names = new Set<string>();
  const caches: string[] = [];
  for (const definition of definitions) {
    for (const part of pivotCacheIdExtensionCaches(archive, definition, removed)) {
      if (caches.includes(part)) continue;
      const name = attr(parseXml(archive.part(part)), 'name');
      // Without a name no shape can be traced to the cache: recycling it
      // would leave its shapes pointing at nothing.
      if (!name) return { blocker: part, ...empty };
      caches.push(part);
      names.add(name);
    }
  }
  if (caches.length === 0) return empty;
  const shapes: string[] = [];
  const shapeMeta = new Map<string, { kind: 'slicer' | 'timeline'; name: string }>();
  for (const part of archive.names()) {
    if (removed.has(part) || !part.endsWith('.xml')) continue;
    if (!part.startsWith('xl/slicers/') && !part.startsWith('xl/timelines/')) continue;
    let named = false;
    const kind = part.startsWith('xl/timelines/') ? 'timeline' : 'slicer';
    let label = '';
    walkElements(parseXml(archive.part(part)), (element) => {
      if (names.has(attr(element, 'cache') ?? '')) named = true;
      if (element.localName === kind && !label)
        label = (attr(element, 'name') ?? attr(element, 'caption') ?? '').trim();
    });
    if (!named) continue;
    // A shape with relationships of its own (real slicers never carry any)
    // takes unknown targets with it the engine cannot classify.
    const rels = posix.join(
      part.slice(0, part.lastIndexOf('/')),
      '_rels',
      `${posix.basename(part)}.rels`
    );
    if (archive.has(rels)) return { blocker: part, ...empty };
    shapes.push(part);
    shapeMeta.set(part, { kind, name: label });
  }
  const shapeSet = new Set(shapes);
  const cacheSet = new Set(caches);
  const shapeHosts = new Map<string, string>();
  const relationshipDrops: Record<string, string[]> = {};
  for (const name of archive.names()) {
    if (!name.endsWith('.rels') || removed.has(name)) continue;
    const owner = relationshipOwnerPart(name);
    if (removed.has(owner)) continue;
    const root = parseXml(archive.part(name));
    if (root.ns !== PACKAGE_REL || root.localName !== 'Relationships') continue;
    const directory = owner.slice(0, owner.lastIndexOf('/'));
    const drops: string[] = [];
    for (const relationship of directChildren(root, PACKAGE_REL, 'Relationship')) {
      const target = attr(relationship, 'Target');
      if (!target || attr(relationship, 'TargetMode') === 'External') continue;
      const part = target.startsWith('/')
        ? posix.normalize(target).slice(1)
        : posix.normalize(posix.join(directory, target));
      const type = attr(relationship, 'Type') ?? '';
      const suffix = type.slice(type.lastIndexOf('/') + 1);
      if (cacheSet.has(part)) {
        // The workbook's own entry leaves with the part; any other
        // survivor holding a relationship into a recycled cache is
        // wiring the engine does not model.
        if (owner !== 'xl/workbook.xml') return { blocker: part, ...empty };
        continue;
      }
      if (!shapeSet.has(part)) continue;
      if (suffix !== 'slicer' && suffix !== 'timeline') return { blocker: part, ...empty };
      const id = attr(relationship, 'Id');
      if (id) {
        drops.push(id);
        shapeHosts.set(part, owner);
      }
    }
    if (drops.length > 0) relationshipDrops[name] = drops;
  }
  const anchorDrops: Record<string, string[]> = {};
  for (const [relsPart, drops] of Object.entries(relationshipDrops)) {
    const drawing = relationshipOwnerPart(relsPart);
    const dropped = new Set(drops);
    const root = parseXml(archive.part(drawing));
    for (const anchor of root.children) {
      if (anchor.kind !== 'element') continue;
      let references = false;
      const others: string[] = [];
      walkElements(anchor, (element) => {
        const id = attr(element, 'id', REL);
        if (id === undefined) return;
        if (dropped.has(id)) references = true;
        else others.push(id);
      });
      // An anchor shared with an object that stays cannot leave without
      // taking that object with it.
      if (references && others.length > 0) return { blocker: drawing, ...empty };
    }
    anchorDrops[drawing] = [...new Set([...(anchorDrops[drawing] ?? []), ...drops])];
  }
  const drawingSheets = new Map<string, string>();
  const hostDrawings = new Set(shapeHosts.values());
  for (const sheet of workbookSheets(archive)) {
    const relsPart = posix.join(
      sheet.part.slice(0, sheet.part.lastIndexOf('/')),
      '_rels',
      `${posix.basename(sheet.part)}.rels`
    );
    if (!archive.has(relsPart)) continue;
    const root = parseXml(archive.part(relsPart));
    if (root.ns !== PACKAGE_REL || root.localName !== 'Relationships') continue;
    const directory = sheet.part.slice(0, sheet.part.lastIndexOf('/'));
    for (const relationship of directChildren(root, PACKAGE_REL, 'Relationship')) {
      const target = attr(relationship, 'Target');
      if (!target || attr(relationship, 'TargetMode') === 'External') continue;
      const targetPart = target.startsWith('/')
        ? posix.normalize(target).slice(1)
        : posix.normalize(posix.join(directory, target));
      if (!hostDrawings.has(targetPart)) continue;
      drawingSheets.set(targetPart, sheet.name);
    }
  }
  const entries: SheetDeletionCascadeEntry[] = [];
  for (const part of shapes) {
    const drawing = shapeHosts.get(part);
    const sheet = drawing ? drawingSheets.get(drawing) : undefined;
    if (!sheet) continue;
    const meta = shapeMeta.get(part) ?? { kind: 'slicer' as const, name: '' };
    entries.push({ sheet, kind: meta.kind, name: meta.name });
  }
  return { caches, shapes, relationshipDrops, anchorDrops, entries };
}

/** Every part replacement a worksheet delete needs beyond the workbook part
 * itself. Charts and pivot caches never reach here naming the deleted sheet -
 * the capability analysis refuses those deletes - so the rewrite covers the
 * surviving worksheets (formulas and fragment hyperlink locations), tables,
 * drawings, control properties and `#` fragment relationships: exactly the
 * carriers a delete can maintain. */
function deleteReferenceReplacements(
  archive: OoxmlPackage,
  catalog: SheetEntry[],
  deleted: SheetEntry,
  dependent: RenameDependentParts,
  resolve: SheetReferenceResolver,
  removed: ReadonlySet<string>
): Record<string, Uint8Array> {
  const replacements: Record<string, Uint8Array> = {};
  const rewrite = (
    part: string,
    patch: (source: Uint8Array, resolve: SheetReferenceResolver) => Uint8Array
  ): void => {
    const source = archive.part(part);
    const next = patch(source, resolve);
    if (next !== source) replacements[part] = next;
  };
  // Which worksheet hyperlinks address a `#` fragment relationship, and so
  // carry their internal jump in the relationship target instead of `location`.
  const internalLinkIds = new Map<string, Set<string>>();
  for (const sheet of catalog) {
    if (sheet.id === deleted.id) continue;
    const relations = posix.join('xl/worksheets/_rels', `${posix.basename(sheet.part)}.rels`);
    if (!archive.has(relations)) continue;
    const ids = internalFragmentRelationshipIds(archive.part(relations));
    if (ids.size > 0) internalLinkIds.set(sheet.part, ids);
  }
  for (const sheet of catalog) {
    if (sheet.id === deleted.id) continue;
    const source = archive.part(sheet.part);
    const fragmentIds = internalLinkIds.get(sheet.part);
    const next = fragmentIds
      ? rewriteWorksheetSheetReferences(source, resolve, fragmentIds)
      : rewriteWorksheetSheetReferences(source, resolve);
    if (next !== source) replacements[sheet.part] = next;
  }
  // Surviving charts follow the deleted sheet like cell formulas: their
  // references become #REF! and the caches behind them turn into a labelled
  // historical snapshot (#378). Charts that die with the sheet are gone with
  // their parts and are not rewritten.
  for (const part of dependent.charts)
    if (!removed.has(part)) rewrite(part, rewriteChartSheetReferences);
  for (const part of dependent.chartExtensions)
    if (!removed.has(part)) rewrite(part, rewriteChartExtensionSheetReferences);
  for (const part of dependent.tables)
    if (!removed.has(part)) rewrite(part, rewriteTableSheetReferences);
  for (const part of dependent.drawings) rewrite(part, rewriteDrawingSheetReferences);
  for (const part of dependent.controlProperties)
    rewrite(part, rewriteControlPropertySheetReferences);
  for (const name of archive.names())
    if (name.endsWith('.rels') && !removed.has(relationshipOwnerPart(name)) && !removed.has(name))
      rewrite(name, rewriteRelationshipFragmentSheetReferences);
  return replacements;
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

/** The address half of an A1 reference: `A1`, `$A$1:$B$3`, whole columns
 * `A:B`, whole rows `1:3`, and the `#` of a spilled range. Excel drops this
 * when the sheet name in front of it dies, and so must we: `Data!A1` becomes
 * `#REF!`, not `#REF!A1`. Kept in step with the suffix the calculation layer
 * still tolerates in `xlsx-calculation.ts` so files written by older versions
 * keep reading. */
const DEAD_REFERENCE_SUFFIX =
  /^(?:\$?[A-Za-z]{1,3}\$?[1-9]\d*(?::\$?[A-Za-z]{1,3}\$?[1-9]\d*)?|\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}|\$?[1-9]\d*:\$?[1-9]\d*)#?/;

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
    if (reference.names.length < 2 || reference.names.every((name) => sameSheetName(name, deleted)))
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
function rewriteFormulaSheetReferences(formula: string, resolve: SheetReferenceResolver): string {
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
        // A dead reference loses its address too: Excel writes `#REF!`, never
        // `#REF!A1`, so the cells/rows/columns behind the `!` go with it.
        if (replaced === '#REF!') {
          const suffix = DEAD_REFERENCE_SUFFIX.exec(formula.slice(index));
          if (suffix) index += suffix[0].length;
        }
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
  resolve: SheetReferenceResolver,
  internalLinkIds: ReadonlySet<string> = new Set()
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
      // optional location belongs to that target, not this workbook — unless
      // the target is a `#` fragment, which is this workbook's own jump.
      const relationshipId = attr(element, 'id', REL);
      if (relationshipId !== undefined && !internalLinkIds.has(relationshipId)) return;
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
          bytes: encoder.encode(openMarkup(element, { location: `${hash ? '#' : ''}${rewritten}` }))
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
 * charts (`<c:f>` formulas), chart extensions (`<cx:f>`), tables
 * (calculated-column and totals formulas), pivot caches
 * (`worksheetSource@sheet`), form controls (`fmla*` attributes) and drawings
 * (shape hyperlink locations). Discovering them through relationships, not by
 * directory listing, is what lets a rename keep the objects themselves intact:
 * only formula text, the source attribute and the hyperlink target change.
 * External-link relationships describe another workbook's own sheets and are
 * not collected. */
interface RenameDependentParts {
  charts: string[];
  chartExtensions: string[];
  tables: string[];
  pivotCaches: string[];
  controlProperties: string[];
  drawings: string[];
}

function renameDependentParts(archive: OoxmlPackage): RenameDependentParts {
  const charts = new Set<string>();
  const chartExtensions = new Set<string>();
  const tables = new Set<string>();
  const pivotCaches = new Set<string>();
  const controlProperties = new Set<string>();
  const drawings = new Set<string>();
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
      // `/chartEx` is a relationship type of its own and must be tested first:
      // the extension parts are where the newer chart types keep their data.
      if (type.endsWith('/chartEx')) chartExtensions.add(part);
      else if (type.endsWith('/chart')) charts.add(part);
      else if (type.endsWith('/table')) tables.add(part);
      else if (type.endsWith('/pivotCacheDefinition')) pivotCaches.add(part);
      else if (type.endsWith('/ctrlProp')) controlProperties.add(part);
      else if (type.endsWith('/drawing')) drawings.add(part);
    }
  }
  return {
    charts: [...charts],
    chartExtensions: [...chartExtensions],
    tables: [...tables],
    pivotCaches: [...pivotCaches],
    controlProperties: [...controlProperties],
    drawings: [...drawings]
  };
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
 * name at all and pass through the scanner unchanged. Writers that store the
 * same formulas in the x14 extension namespace are covered too. */
const TABLE_FORMULA_ELEMENTS = new Set(['calculatedColumnFormula', 'totalsRowFormula']);
const TABLE_FORMULA_NAMESPACES = new Set([SHEET, SHEET_X14]);

function rewriteTableSheetReferences(
  source: Uint8Array,
  resolve: SheetReferenceResolver
): Uint8Array {
  const root = parseXml(source);
  const encoder = new TextEncoder();
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  walkElements(root, (element) => {
    if (!TABLE_FORMULA_NAMESPACES.has(element.ns) || !TABLE_FORMULA_ELEMENTS.has(element.localName))
      return;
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

/** Chart extension parts store their series, category and axis references as
 * `cx:f` formula text, the same way a classic chart part uses `c:f`; caches,
 * layout and styling carry no sheet names. */
function rewriteChartExtensionSheetReferences(
  source: Uint8Array,
  resolve: SheetReferenceResolver
): Uint8Array {
  const root = parseXml(source);
  const encoder = new TextEncoder();
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  walkElements(root, (element) => {
    if (element.ns !== CHART_EX || element.localName !== 'f') return;
    if (element.end === element.openEnd) return;
    if (element.children.some((node) => node.kind === 'element' || node.kind === 'other'))
      throw new OfficeError(
        'operationUnsupported',
        'Chart extension formula has unsupported content.'
      );
    const formula = text(element);
    if (formula.length > 8192)
      throw new OfficeError(
        'operationUnsupported',
        'Chart extension formula exceeds the safe edit limit.'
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

/** Form controls keep the cells they are bound to in the `fmla*` attributes of
 * their `formControlPr` part: `fmlaLink` is the linked cell of a check box or
 * spinner, `fmlaRange` the source range of a list box, `fmlaTxbx` the text of
 * an edit box. Those are sheet references like any other, so a rename follows
 * them or the control ends up pointing at a sheet that no longer exists. */
const CONTROL_FORMULA_ATTRIBUTE = /^fmla/;

function rewriteControlPropertySheetReferences(
  source: Uint8Array,
  resolve: SheetReferenceResolver
): Uint8Array {
  const root = parseXml(source);
  const encoder = new TextEncoder();
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  walkElements(root, (element) => {
    if (element.localName !== 'formControlPr') return;
    for (const attribute of element.attrs) {
      if (attribute.ns !== '' || !CONTROL_FORMULA_ATTRIBUTE.test(attribute.localName)) continue;
      const formula = attribute.value;
      if (formula === '') continue;
      if (formula.length > 8192)
        throw new OfficeError(
          'operationUnsupported',
          'Form control formula exceeds the safe edit limit.'
        );
      const rewritten = rewriteFormulaSheetReferences(formula, resolve);
      if (rewritten === formula) continue;
      patches.push({
        start: attribute.valueStart,
        end: attribute.valueEnd,
        bytes: encoder.encode(xmlAttribute(rewritten))
      });
    }
  });
  return patches.length === 0 ? source : applyBytePatches(source, patches);
}

/** A shape can carry an internal hyperlink: `a:hlinkClick` and its hover
 * variant address a place in this workbook through `location` when they have no
 * relationship id, exactly like a worksheet hyperlink does. A link with an id
 * addresses a separate target and keeps its own location. Shapes repeat the
 * same jump in their `textlink` attribute, which is rewritten with it. */
const DRAWING_LINK_ELEMENTS = new Set(['hlinkClick', 'hlinkHover']);

function rewriteDrawingSheetReferences(
  source: Uint8Array,
  resolve: SheetReferenceResolver
): Uint8Array {
  const root = parseXml(source);
  const encoder = new TextEncoder();
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  walkElements(root, (element) => {
    const link =
      element.ns === DRAWING_MAIN && DRAWING_LINK_ELEMENTS.has(element.localName)
        ? element.attrs.find((item) => item.localName === 'location' && item.ns === '')
        : element.attrs.find((item) => item.localName === 'textlink' && item.ns === '');
    if (!link || link.value === '') return;
    if (link.localName === 'location' && attr(element, 'id', REL) !== undefined) return;
    if (link.value.length > 2048)
      throw new OfficeError(
        'operationUnsupported',
        'Drawing hyperlink location exceeds the safe edit limit.'
      );
    const hash = link.value.startsWith('#');
    const body = hash ? link.value.slice(1) : link.value;
    const rewritten = rewriteFormulaSheetReferences(body, resolve);
    if (rewritten === body) return;
    patches.push({
      start: link.valueStart,
      end: link.valueEnd,
      bytes: encoder.encode(xmlAttribute(`${hash ? '#' : ''}${rewritten}`))
    });
  });
  return patches.length === 0 ? source : applyBytePatches(source, patches);
}

/** The characters a URI fragment cannot carry literally, so a producer that
 * escapes its link targets escapes exactly these — in upper or lower case hex.
 * A sheet reference's quotes, `!` and non-ASCII characters stay as written
 * (that is how Excel and LibreOffice spell the same jump) unless the target
 * escapes non-ASCII as UTF-8 too, which `encodeURIComponent` reproduces. */
const FRAGMENT_LITERAL_ESCAPE = /[\u0020"<>\\^`{|}%]|\p{Cc}/gu;

const percentEscape = (char: string, lowerCase: boolean): string => {
  const hex = char.charCodeAt(0).toString(16).padStart(2, '0');
  return `%${lowerCase ? hex.toLowerCase() : hex.toUpperCase()}`;
};

const lowerCaseEscapes = (encoded: string): string =>
  encoded.replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase());

const FRAGMENT_ENCODERS: ReadonlyArray<(text: string) => string> = [
  (text) => text.replace(FRAGMENT_LITERAL_ESCAPE, (char) => percentEscape(char, false)),
  (text) => text.replace(FRAGMENT_LITERAL_ESCAPE, (char) => percentEscape(char, true)),
  encodeURIComponent,
  (text) => lowerCaseEscapes(encodeURIComponent(text))
];

/** An escaped `#` fragment target, with the encoder that reproduces the raw
 * spelling byte for byte so a rewrite goes back in the style the file already
 * used. `undefined` means the target carries no escape at all, or its `%` is a
 * literal character of a sheet name such as `50%Off`, which `decodeURIComponent`
 * rejects. `'opaque'` means it is escaped in a style no encoder here reproduces:
 * rewriting it would respell the rest of the target, so the rename is refused
 * instead of leaving a jump that drifts from the `location` beside it. */
function escapedFragmentTarget(
  body: string
): { text: string; encode: (value: string) => string } | 'opaque' | undefined {
  if (!body.includes('%')) return undefined;
  let text: string;
  try {
    text = decodeURIComponent(body);
  } catch {
    return undefined;
  }
  for (const encode of FRAGMENT_ENCODERS) if (encode(text) === body) return { text, encode };
  return 'opaque';
}

/** Worksheets that an opaque escaped fragment still addresses, read with the
 * same token rules as every other reference: `OtherData!A1` is not a reference
 * to `Data`, and prose is not a reference at all. */
function opaqueFragmentReferences(source: Uint8Array, catalog: SheetEntry[]): Set<string> {
  const addressed = new Set<string>();
  const root = parseXml(source);
  if (root.ns !== PACKAGE_REL || root.localName !== 'Relationships') return addressed;
  for (const relationship of directChildren(root, PACKAGE_REL, 'Relationship')) {
    const target = attr(relationship, 'Target');
    if (!target?.startsWith('#')) continue;
    const body = target.slice(1);
    if (escapedFragmentTarget(body) !== 'opaque') continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(body);
    } catch {
      continue;
    }
    rewriteFormulaSheetReferences(decoded, (token) => {
      const match = catalog.find((sheet) => sameSheetName(token, sheet.name));
      if (match) addressed.add(match.name);
      return '\u0001';
    });
  }
  return addressed;
}

/** Internal hyperlink targets are also written as `#` fragments of a
 * relationship target — `Target="#'Q1 Data'!A1" TargetMode="External"` is how
 * LibreOffice stores a jump to another worksheet, and how Excel stores a shape
 * link. The fragment addresses this workbook, so it follows the rename; every
 * other external target (a file, a URL, another workbook's sheets) stays
 * verbatim. A target that escapes the reference is decoded first and written
 * back in its own escape style, because the scanner reads references the way
 * Excel spells them and would otherwise miss the escaped name entirely. */
function rewriteRelationshipFragmentSheetReferences(
  source: Uint8Array,
  resolve: SheetReferenceResolver
): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== PACKAGE_REL || root.localName !== 'Relationships') return source;
  const encoder = new TextEncoder();
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  for (const relationship of directChildren(root, PACKAGE_REL, 'Relationship')) {
    const target = relationship.attrs.find((item) => item.localName === 'Target' && item.ns === '');
    if (!target || !target.value.startsWith('#')) continue;
    const body = target.value.slice(1);
    if (body === '') continue;
    if (body.length > 2048)
      throw new OfficeError(
        'operationUnsupported',
        'Relationship hyperlink target exceeds the safe edit limit.'
      );
    const rewritten = rewriteFormulaSheetReferences(body, resolve);
    if (rewritten !== body) {
      patches.push({
        start: target.valueStart,
        end: target.valueEnd,
        bytes: encoder.encode(xmlAttribute(`#${rewritten}`))
      });
      continue;
    }
    const escaped = escapedFragmentTarget(body);
    if (escaped === undefined || escaped === 'opaque') continue;
    const decoded = rewriteFormulaSheetReferences(escaped.text, resolve);
    if (decoded === escaped.text) continue;
    patches.push({
      start: target.valueStart,
      end: target.valueEnd,
      bytes: encoder.encode(xmlAttribute(`#${escaped.encode(decoded)}`))
    });
  }
  return patches.length === 0 ? source : applyBytePatches(source, patches);
}

/** Relationship ids whose external target is a `#` fragment: an internal jump
 * spelled the way LibreOffice writes it. A worksheet hyperlink pointing at one
 * of these repeats the same jump in its `location`, so both follow the rename
 * and the two spellings cannot drift apart. */
function internalFragmentRelationshipIds(source: Uint8Array): Set<string> {
  const ids = new Set<string>();
  const root = parseXml(source);
  if (root.ns !== PACKAGE_REL || root.localName !== 'Relationships') return ids;
  for (const relationship of directChildren(root, PACKAGE_REL, 'Relationship')) {
    const id = attr(relationship, 'Id');
    const target = attr(relationship, 'Target');
    if (id && target?.startsWith('#')) ids.add(id);
  }
  return ids;
}

/** Worksheet titles inside `docProps/app.xml`. Producers that follow Excel
 * list every worksheet name under `TitlesOfParts`, bounded by the first
 * `HeadingPairs` count, with the defined-name titles behind that region. The
 * titles are plain names, not addressable references, so they never block a
 * rename — but leaving them stale would export document metadata announcing a
 * sheet name that no longer exists. A title is rewritten only when the whole
 * worksheet region lines up with the workbook position by position and name by
 * name, so a defined title that reads exactly like the renamed sheet is never
 * touched, and an `app.xml` this engine cannot reconcile stays byte-identical
 * instead of being half-patched. */
function rewriteAppPropertiesSheetTitles(
  source: Uint8Array,
  catalog: SheetEntry[],
  resolve: SheetReferenceResolver
): Uint8Array {
  let root: XmlElement;
  try {
    root = parseXml(source);
  } catch {
    // Unparsable extended properties stay exactly as they are: the part is
    // metadata, and a rename must not fail or half-write because of it.
    return source;
  }
  if (root.ns !== EXTENDED_PROPERTIES || root.localName !== 'Properties') return source;
  const heading = directChildren(root, EXTENDED_PROPERTIES, 'HeadingPairs')[0];
  const titles = directChildren(root, EXTENDED_PROPERTIES, 'TitlesOfParts')[0];
  if (!heading || !titles) return source;
  const headingVector = directChildren(heading, DOC_PROPS_VT, 'vector')[0];
  const titlesVector = directChildren(titles, DOC_PROPS_VT, 'vector')[0];
  if (!headingVector || !titlesVector) return source;
  // The first heading pair is always the worksheet group; its count bounds the
  // region of worksheet titles in front of the defined-name titles.
  const firstCount = directChildren(headingVector, DOC_PROPS_VT, 'variant')
    .flatMap((variant) => directChildren(variant, DOC_PROPS_VT, 'i4'))
    .map((element) => Number.parseInt(text(element).trim(), 10))
    .find((value) => Number.isInteger(value) && value >= 0);
  const entries = directChildren(titlesVector, DOC_PROPS_VT, 'lpstr');
  if (firstCount === undefined || firstCount !== catalog.length) return source;
  const encoder = new TextEncoder();
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  for (const [index, sheet] of catalog.entries()) {
    const entry = entries[index];
    if (!entry) return source;
    // Comments and processing instructions can split a simple XML string into
    // several text nodes. Compare the complete title and retain those nodes'
    // surrounding markup; nested elements are not valid lpstr content.
    if (entry.children.some((node) => node.kind === 'element')) return source;
    const nodes = entry.children.filter((node) => node.kind === 'text');
    const title = nodes.map((node) => node.text).join('');
    if (!sameSheetName(title, sheet.name)) return source;
    const replacement = resolve(title, { names: [title], index: 0 });
    if (typeof replacement !== 'string' || replacement === title) continue;
    for (const [nodeIndex, node] of nodes.entries()) {
      patches.push({
        start: node.start,
        end: node.end,
        bytes: encoder.encode(nodeIndex === 0 ? escapeXmlText(replacement) : '')
      });
    }
  }
  return patches.length === 0 ? source : applyBytePatches(source, patches);
}

/** Build every part replacement a worksheet rename needs apart from the
 * workbook part itself, which also carries the new sheet name. One plan shared
 * by the capability analysis and the apply path is what keeps them from
 * disagreeing, and building it completely before `replaceParts` is what makes
 * an unsupported dependency refuse the whole rename instead of writing half of
 * it. */
function renameReferenceReplacements(
  archive: OoxmlPackage,
  catalog: SheetEntry[],
  dependent: RenameDependentParts,
  resolve: SheetReferenceResolver
): Record<string, Uint8Array> {
  const replacements: Record<string, Uint8Array> = {};
  // Which worksheet hyperlinks address a `#` fragment relationship, and so
  // carry an internal jump in their `location` as well.
  const internalLinkIds = new Map<string, Set<string>>();
  for (const sheet of catalog) {
    const relations = posix.join('xl/worksheets/_rels', `${posix.basename(sheet.part)}.rels`);
    if (!archive.has(relations)) continue;
    const ids = internalFragmentRelationshipIds(archive.part(relations));
    if (ids.size > 0) internalLinkIds.set(sheet.part, ids);
  }
  const rewrite = (
    part: string,
    patch: (source: Uint8Array, resolve: SheetReferenceResolver) => Uint8Array
  ): void => {
    const source = archive.part(part);
    const next = patch(source, resolve);
    if (next !== source) replacements[part] = next;
  };
  for (const sheet of catalog) {
    const source = archive.part(sheet.part);
    const fragmentIds = internalLinkIds.get(sheet.part);
    const next = fragmentIds
      ? rewriteWorksheetSheetReferences(source, resolve, fragmentIds)
      : rewriteWorksheetSheetReferences(source, resolve);
    if (next !== source) replacements[sheet.part] = next;
  }
  for (const part of dependent.charts) rewrite(part, rewriteChartSheetReferences);
  for (const part of dependent.chartExtensions) rewrite(part, rewriteChartExtensionSheetReferences);
  for (const part of dependent.tables) rewrite(part, rewriteTableSheetReferences);
  for (const part of dependent.pivotCaches) rewrite(part, rewritePivotCacheSheetReferences);
  for (const part of dependent.controlProperties)
    rewrite(part, rewriteControlPropertySheetReferences);
  for (const part of dependent.drawings) rewrite(part, rewriteDrawingSheetReferences);
  for (const name of archive.names())
    if (name.endsWith('.rels')) rewrite(name, rewriteRelationshipFragmentSheetReferences);
  if (archive.has('docProps/app.xml'))
    rewrite('docProps/app.xml', (part, resolver) =>
      rewriteAppPropertiesSheetTitles(part, catalog, resolver)
    );
  return replacements;
}

/** Parts the dependency scan neither blocks on nor reads: binary payloads,
 * another workbook's own sheets (external links), prose (comments, shared
 * strings) and cached values. None of them can carry an addressable sheet
 * reference, so the scan skips them instead of inflating them on every
 * inspect. `docProps/` belongs here as well — the worksheet titles in
 * `app.xml` do follow the rename through the replacement plan, but a title is
 * a plain name, never an addressable reference, and can never block one. */
function renameNeutralPart(name: string): boolean {
  if (name === '[Content_Types].xml' || name.startsWith('docProps/')) return true;
  // Binary payloads (VBA, ActiveX properties, printer settings) are out of
  // reach for an XML rewrite — and Excel leaves VBA source alone on a rename
  // too, so matching that behaviour is the compatible choice.
  if (name.endsWith('.bin')) return true;
  return [
    'xl/media/',
    'xl/embeddings/',
    'xl/printerSettings/',
    'xl/styles.xml',
    'xl/sharedStrings.xml',
    'xl/theme/',
    'xl/calcChain.xml',
    'xl/externalLinks/',
    'xl/comments',
    'xl/threadedComments/',
    'xl/persons/',
    'xl/richData/',
    'xl/customXml/',
    'xl/pivotCache/pivotCacheRecords',
    'xl/slicers/',
    'xl/slicerCaches/',
    'xl/timelines/',
    'xl/timelineCaches/',
    'xl/charts/colors',
    'xl/charts/style'
  ].some((prefix) => name.startsWith(prefix));
}

/** Name the object a refusal is about, so the reason says what to look at
 * instead of only that something blocked the operation. */
function unsupportedPartLabel(part: string): string {
  const label = part.endsWith('.vml')
    ? '遗留 VML 控件'
    : part.startsWith('xl/queryTables/')
      ? '查询表'
      : part === 'xl/connections.xml'
        ? '数据连接'
        : part.startsWith('xl/maps/')
          ? 'XML 映射'
          : part.startsWith('xl/pivotTables/')
            ? '透视表扩展'
            : part.startsWith('xl/chartsheets/')
              ? '图表工作表'
              : part.startsWith('xl/dialogsheets/')
                ? '对话框工作表'
                : '';
  return label === '' ? `部件 ${part}` : `${label}（${part}）`;
}

function renameUnsupportedReason(part: string): string {
  if (part.endsWith('.rels'))
    return `内部超链接目标（${part}）的转义写法无法安全改写，仍引用该工作表`;
  return `${unsupportedPartLabel(part)}仍引用该工作表，暂不支持安全重命名`;
}

/** A query table or a connection names its source sheet the way SQL does
 * (`SELECT * FROM [Data$A1:B3]`). Neither the query nor the connection follows
 * a rename, so the dependency is reported rather than silently broken. */
function sqlSourceReferencesSheet(text: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp(`\\[${escaped}(?:\\$[^\\]]{0,64})?\\]`, 'iu').test(text);
}

/** Find the worksheets that parts the engine cannot maintain still address.
 * Detection reuses the formula scanner, so it reads references the way Excel
 * does: `OtherData!A1` does not block renaming `Data`, prose and cached values
 * never block anything, and the blocker stays scoped to the sheets the
 * unsupported part actually references — an unrelated legacy control leaves
 * the rest of the workbook renamable. Every part is returned per sheet, so
 * the rename reason and the delete's own-part filter build on one scan. */
function unsupportedSheetReferences(
  archive: OoxmlPackage,
  catalog: SheetEntry[],
  dependent: RenameDependentParts
): Map<string, Set<string>> {
  const maintained = new Set<string>(['xl/workbook.xml', ...catalog.map((sheet) => sheet.part)]);
  for (const parts of [
    dependent.charts,
    dependent.chartExtensions,
    dependent.tables,
    dependent.pivotCaches,
    dependent.controlProperties,
    dependent.drawings
  ])
    for (const part of parts) maintained.add(part);
  const reasons = new Map<string, Set<string>>();
  if (catalog.length === 0) return reasons;
  // One case-insensitive prefilter covering every sheet name keeps the scan a
  // single pass per part instead of one pass per sheet, and the scanner below
  // runs only for parts that mention a sheet name at all.
  const mentioned = new RegExp(
    catalog
      .flatMap((sheet) => [sheet.name, sheet.name.replaceAll("'", "''")])
      .map((name) => name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'))
      .join('|'),
    'i'
  );
  for (const name of archive.names()) {
    if (maintained.has(name) || renameNeutralPart(name)) continue;
    // Relationship parts are maintained too: a `#` fragment in them is an
    // internal hyperlink target and is rewritten with the sheet it addresses.
    // Only a fragment escaped in a style no encoder reproduces stays behind,
    // and it must not be left pointing at the old name while the `location`
    // beside it follows the rename.
    if (name.endsWith('.rels')) {
      const source = archive.part(name);
      const raw = new TextDecoder().decode(source);
      if (!raw.includes('%') || !raw.includes('#')) continue;
      for (const sheetName of opaqueFragmentReferences(source, catalog)) {
        const parts = reasons.get(sheetName) ?? new Set<string>();
        parts.add(name);
        reasons.set(sheetName, parts);
      }
      continue;
    }
    // Parse before matching: both the prefilter and the formula scanner must
    // see decoded entities in text and attributes, just as Excel does. Scan
    // values separately so XML attribute delimiters are not formula quotes and
    // references cannot accidentally span unrelated XML nodes.
    const values: string[] = [];
    walkElements(parseXml(archive.part(name)), (element) => {
      for (const attribute of element.attrs) values.push(attribute.value);
      for (const child of element.children) if (child.kind === 'text') values.push(child.text);
    });
    const addressed = new Set<string>();
    const sql = name.startsWith('xl/queryTables/') || name === 'xl/connections.xml';
    for (const value of values) {
      if (!mentioned.test(value)) continue;
      rewriteFormulaSheetReferences(value, (token) => {
        const match = catalog.find((sheet) => sameSheetName(token, sheet.name));
        if (!match) return undefined;
        addressed.add(match.name);
        return '\u0001';
      });
      if (sql)
        for (const sheet of catalog)
          if (sqlSourceReferencesSheet(value, sheet.name)) addressed.add(sheet.name);
    }
    for (const sheetName of addressed) {
      const parts = reasons.get(sheetName) ?? new Set<string>();
      parts.add(name);
      reasons.set(sheetName, parts);
    }
  }
  return reasons;
}

function renameUnsupportedReferences(
  archive: OoxmlPackage,
  catalog: SheetEntry[],
  dependent: RenameDependentParts
): Map<string, string> {
  const reasons = new Map<string, string>();
  for (const [sheet, parts] of unsupportedSheetReferences(archive, catalog, dependent)) {
    const part = parts.values().next();
    if (part.done !== true) reasons.set(sheet, renameUnsupportedReason(part.value));
  }
  return reasons;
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

function workbookViewPatches(root: XmlElement, count: number, remap: (index: number) => number) {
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

/** Set or replace the workbook `_xlnm.Print_Titles` for one sheet. The value
 *  repeats rows (`'Data'!$1:$2`) and/or columns (`'Data'!$A:$B`) on every
 *  printed page; both empty removes the name so no titles repeat. */
function patchPrintTitles(
  source: Uint8Array,
  index: number,
  sheetName: string,
  titles: { rows?: string; columns?: string }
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
      attr(name, 'name') === '_xlnm.Print_Titles' && attr(name, 'localSheetId') === String(index)
  );
  if (matching.length > 1)
    throw new OfficeError('packageInvalid', 'Workbook has duplicate print titles.');
  const existing = matching[0];
  if (
    existing &&
    existing.children.some((node) => node.kind === 'element' || node.kind === 'other')
  )
    throw new OfficeError('operationUnsupported', 'Print titles have unsupported content.');
  const quoted = `'${sheetName.replaceAll("'", "''")}'`;
  const parts: string[] = [];
  if (titles.rows) parts.push(`${quoted}!$${titles.rows.replace(':', ':$')}`);
  if (titles.columns) parts.push(`${quoted}!$${titles.columns.replace(':', ':$')}`);
  if (!parts.length) {
    if (!existing || !group) return source;
    if (names.length === 1)
      return applyBytePatches(source, [
        { start: group.start, end: group.end, bytes: new Uint8Array() }
      ]);
    return applyBytePatches(source, [
      { start: existing.start, end: existing.end, bytes: new Uint8Array() }
    ]);
  }
  const value = parts.join(',');
  const prefix = existing?.prefix ?? group?.prefix ?? root.prefix;
  const name = prefix ? `${prefix}:definedName` : 'definedName';
  const markup = `<${name} name="_xlnm.Print_Titles" localSheetId="${index}">${escapeXmlText(value)}</${name}>`;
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

/** Set or replace the workbook `_xlnm.Print_Area` for one sheet. Print areas
 *  are workbook-global defined names keyed by sheet name (`'Sheet1'!$A$1:$D$20`);
 *  a per-sheet localSheetId keeps two sheets' areas independent. Passing a null
 *  range removes the area so the sheet prints in full. */
function patchPrintArea(
  source: Uint8Array,
  index: number,
  sheetName: string,
  range: RangeBounds | null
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
      attr(name, 'name') === '_xlnm.Print_Area' && attr(name, 'localSheetId') === String(index)
  );
  if (matching.length > 1)
    throw new OfficeError('packageInvalid', 'Workbook has duplicate print areas.');
  const existing = matching[0];
  if (
    existing &&
    existing.children.some((node) => node.kind === 'element' || node.kind === 'other')
  )
    throw new OfficeError('operationUnsupported', 'Print area has unsupported content.');
  if (!range) {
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
  const markup = `<${name} name="_xlnm.Print_Area" localSheetId="${index}">${escapeXmlText(value)}</${name}>`;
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

/** The `<definedNames>` group and its `<definedName>` children, or the pieces
 *  needed to create them, refusing any content this engine cannot preserve. */
function definedNameGroup(root: XmlElement): {
  group: XmlElement | undefined;
  names: XmlElement[];
} {
  const groups = directChildren(root, SHEET, 'definedNames');
  if (groups.length > 1)
    throw new OfficeError('packageInvalid', 'Workbook has multiple defined-name groups.');
  const group = groups[0];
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
  return { group, names: group ? directChildren(group, SHEET, 'definedName') : [] };
}

/** The localSheetId of a sheet-scoped name, or undefined for a global one.
 *  Refuses a malformed index rather than guessing. */
function definedNameScope(element: XmlElement): number | undefined {
  const local = attr(element, 'localSheetId');
  if (local === undefined) return undefined;
  const index = Number(local);
  if (!Number.isInteger(index) || index < 0)
    throw new OfficeError('packageInvalid', 'Workbook name sheet index is invalid.');
  return index;
}

/** Insert or replace a workbook-global defined name. A sheet-scoped name of the
 *  same text (e.g. a `_xlnm` built-in) is left alone; this manages the user's
 *  global names. The value is stored as the `<definedName>` text. */
function patchDefinedName(source: Uint8Array, name: string, refersTo: string): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'workbook')
    throw new OfficeError('packageInvalid', 'Workbook root is invalid.');
  const { group, names } = definedNameGroup(root);
  const value = refersTo.startsWith('=') ? refersTo.slice(1) : refersTo;
  const matching = names.filter(
    (element) => attr(element, 'name') === name && definedNameScope(element) === undefined
  );
  if (matching.length > 1)
    throw new OfficeError('packageInvalid', 'Workbook has duplicate defined names.');
  const existing = matching[0];
  if (
    existing &&
    existing.children.some((node) => node.kind === 'element' || node.kind === 'other')
  )
    throw new OfficeError('operationUnsupported', 'Defined name has unsupported content.');
  const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
  const prefix = existing?.prefix ?? group?.prefix ?? root.prefix;
  const element = prefix ? `${prefix}:definedName` : 'definedName';
  const markup = `<${element} name="${xmlAttribute(name)}">${escapeXmlText(value)}</${element}>`;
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

/** Remove a workbook-global defined name. A missing name is a no-op; the last
 *  name in the group removes the empty `<definedNames>` wrapper too. */
function patchDeleteDefinedName(source: Uint8Array, name: string): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'workbook')
    throw new OfficeError('packageInvalid', 'Workbook root is invalid.');
  const { group, names } = definedNameGroup(root);
  const matching = names.filter(
    (element) => attr(element, 'name') === name && definedNameScope(element) === undefined
  );
  if (matching.length === 0 || !group) return source;
  if (matching.length > 1)
    throw new OfficeError('packageInvalid', 'Workbook has duplicate defined names.');
  if (names.length === 1)
    return applyBytePatches(source, [
      { start: group.start, end: group.end, bytes: new Uint8Array() }
    ]);
  const target = matching[0]!;
  return applyBytePatches(source, [
    { start: target.start, end: target.end, bytes: new Uint8Array() }
  ]);
}

/** The workbook's current calculation mode from calcPr@calcMode. Excel treats a
 *  missing or unrecognized value as automatic. */
function workbookCalcMode(archive: OoxmlPackage): 'auto' | 'manual' {
  const settings = directChildren(parseXml(archive.part('xl/workbook.xml')), SHEET, 'calcPr');
  const mode = settings[0] ? attr(settings[0], 'calcMode') : undefined;
  return mode === 'manual' ? 'manual' : 'auto';
}

function requestWorkbookRecalculation(source: Uint8Array): Uint8Array {
  return patchWorkbookCalcMode(source, 'auto', true);
}

/** Write calcPr@calcMode and, when `markDirty` is set, ask Excel to recompute
 *  on open. Other calcPr attributes (calcId, iterate, …) are preserved; an
 *  existing empty element is rewritten in place, and a missing one is inserted
 *  in schema order. Setting automatic mode without `markDirty` leaves an
 *  already-correct element untouched. */
function patchWorkbookCalcMode(
  source: Uint8Array,
  mode: 'auto' | 'manual',
  markDirty: boolean
): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'workbook')
    throw new OfficeError('packageInvalid', 'Workbook root is invalid.');
  const settings = directChildren(root, SHEET, 'calcPr');
  if (settings.length > 1)
    throw new OfficeError('packageInvalid', 'Workbook has multiple calculation settings.');
  const existing = settings[0];
  if (existing) {
    if (
      existing.children.some((node) =>
        node.kind === 'element'
          ? node.ns !== SHEET || node.localName !== 'iterate'
          : node.kind !== 'text' || node.text.trim() !== ''
      )
    )
      throw new OfficeError('operationInvalid', 'Workbook calculation settings are complex.');
    const removed = markDirty ? [] : ['fullCalcOnLoad', 'forceFullCalc'];
    const changes = markDirty
      ? { calcMode: mode, fullCalcOnLoad: '1', forceFullCalc: '1' }
      : { calcMode: mode };
    const markup = openMarkupWithout(existing, removed, changes);
    if (existing.children.length === 0) {
      const rendered = markup.endsWith('/>') ? markup : `${markup.slice(0, -1)}/>`;
      return applyBytePatches(source, [
        { start: existing.start, end: existing.end, bytes: new TextEncoder().encode(rendered) }
      ]);
    }
    return applyBytePatches(source, [
      { start: existing.start, end: existing.openEnd, bytes: new TextEncoder().encode(markup) }
    ]);
  }
  return insertWorkbookChild(
    source,
    root,
    'calcPr',
    childMarkup(
      root.prefix,
      'calcPr',
      markDirty ? { calcMode: mode, fullCalcOnLoad: '1', forceFullCalc: '1' } : { calcMode: mode }
    )
  );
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

/** The command with dates and percentages stored the way their cells' formats show them. */
function typedCommand<T extends CellEdit>(
  archive: OoxmlPackage,
  parsed: ParsedSheet,
  command: T
): T {
  if (command.type !== 'setRangeValues' && command.type !== 'setTableCell') return command;
  if (
    command.type === 'setTableCell'
      ? typeof command.value !== 'string'
      : !command.values.some((row) => row.some((value) => typeof value === 'string'))
  )
    return command;
  const styles = styleViews(archive);
  const properties = child(parseXml(archive.part('xl/workbook.xml')), 'workbookPr');
  const date1904 = ['1', 'true'].includes((properties && attr(properties, 'date1904')) ?? '');
  const formats = new Map(
    parsed.cells.map((cell) => [
      cell.cell.toUpperCase(),
      styles[cell.style]?.numberFormat ?? styles[cell.style]?.numberFormatId
    ])
  );
  const typed = (cell: string, value: string) =>
    typedSheetValue(
      formats.get(cell.toUpperCase()) as string | number | undefined,
      value,
      date1904
    );
  if (command.type === 'setTableCell') {
    const value = typed(command.cell, command.value!);
    if (typeof value === 'string') return command;
    const { value: _text, ...rest } = command;
    return { ...rest, number: value } as T;
  }
  const bounds = rangeBounds(command.range)!;
  return {
    ...command,
    values: command.values.map((row, down) =>
      row.map((value, across) =>
        typeof value === 'string'
          ? typed(cellName(bounds.top + down, bounds.left + across), value)
          : value
      )
    )
  };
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
  command: Extract<CellEdit, { type: 'setRangeValues' | 'reorderRangeRows' }>,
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
      if (command.type === 'reorderRangeRows')
        throw new OfficeError('operationInvalid', 'Range overlaps an existing merged cell.');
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
  if (command.type === 'setRangeValues') {
    for (let row = bounds.top; row <= bounds.bottom; row += 1) {
      for (let column = bounds.left; column <= bounds.right; column += 1) {
        const value = command.values[row - bounds.top]?.[column - bounds.left];
        const replacingWithFormula =
          command.parseFormulas === true && typeof value === 'string' && value.startsWith('=');
        if (value !== null && !replacingWithFormula)
          refuseFormulaValue(parsed, cellName(row, column));
      }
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
  // Resolve implicit row and column references before moving anything. The source
  // nodes belong to the original worksheet, including any rich or shared strings.
  const sourceCells = new Map<string, XmlElement>();
  if (command.type === 'reorderRangeRows') {
    let row = 0;
    for (const rowNode of directChildren(data, SHEET, 'row')) {
      row = Number(attr(rowNode, 'r') ?? row + 1);
      if (row < bounds.top || row > bounds.bottom) continue;
      if (
        rowNode.attrs.some(
          (item) =>
            item.rawName === 'xmlns' ||
            item.rawName.startsWith('xmlns:') ||
            item.rawName.startsWith('xml:')
        )
      )
        throw new OfficeError(
          'operationUnsupported',
          'Cannot move cells with row-local XML context.'
        );
      let column = 0;
      for (const cell of directChildren(rowNode, SHEET, 'c')) {
        const ref = attr(cell, 'r');
        column = ref ? cellPosition(ref)!.column : column + 1;
        if (column >= bounds.left && column <= bounds.right)
          sourceCells.set(cellName(row, column), cell);
      }
    }
  }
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
    if (command.type === 'setRangeValues' && command.parseFormulas && value.startsWith('='))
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
      if (command.type === 'reorderRangeRows') {
        const sourceRow = command.sourceRows[rowNumber - bounds.top]!;
        const cell = sourceCells.get(cellName(sourceRow, column));
        if (!cell) {
          result.push(valueMarkup(rowNumber, column, null, style, cellPrefix));
        } else {
          // Only the value moves. Keep destination formatting and the source's
          // original type, text runs, raw numeric precision, and formula markup.
          const opening = openMarkupWithout(cell, ['s'], {
            r: cellName(rowNumber, column),
            ...(style ? { s: style } : {})
          });
          result.push(opening + decoder.decode(source.subarray(cell.openEnd, cell.end)));
        }
        return;
      }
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

/** Reject a worksheet that carries drawing objects (shapes, pictures, OLE
 *  controls). Their anchors are EMU coordinates that an insert would leave
 *  pointing at the wrong cells; the package guard already refuses workbooks
 *  with charts, tables or pivots, so this covers the sheet-only drawing case.
 *  `axis` names the inserted direction (行/列) in the message. */
function refuseInsertDrawing(root: XmlElement, axis: string): void {
  for (const name of [
    'drawing',
    'legacyDrawing',
    'legacyDrawingHF',
    'picture',
    'oleObjects',
    'controls'
  ])
    if (directChildren(root, SHEET, name).length > 0)
      throw new OfficeError(
        'operationUnsupported',
        `工作表含有图形或对象，插入${axis}会使其位置失效，原文件未修改。`
      );
}

/** Formula bodies and internal hyperlink destinations need cell-reference rewrites too. */
function refuseInsertInlineReferences(root: XmlElement, axis: string): void {
  const hasFormula = (element: XmlElement): boolean =>
    element.children.some(
      (node) =>
        node.kind === 'element' &&
        (['formula', 'formula1', 'formula2'].includes(node.localName) || hasFormula(node))
    );
  const formulaRanges = [
    ...directChildren(root, SHEET, 'conditionalFormatting'),
    ...directChildren(child(root, 'dataValidations') ?? root, SHEET, 'dataValidation')
  ];
  if (formulaRanges.some(hasFormula))
    throw new OfficeError(
      'operationUnsupported',
      `工作表含有条件公式或验证公式，插入${axis}未改写这些引用，原文件未修改。`
    );
  if (
    directChildren(child(root, 'hyperlinks') ?? root, SHEET, 'hyperlink').some((link) =>
      attr(link, 'location')
    )
  )
    throw new OfficeError(
      'operationUnsupported',
      `工作表含有内部超链接目标，插入${axis}未改写这些引用，原文件未修改。`
    );
}

/** Refuse a sheet with any formula: the engine rewrites only sheet names inside
 *  formulas, not cell references, so an insert would silently corrupt them. */
function refuseInsertFormulas(parsed: ParsedSheet, axis: string): void {
  if (parsed.formula)
    throw new OfficeError(
      'operationUnsupported',
      `工作表包含公式，插入${axis}会破坏公式引用，原文件未修改。`
    );
}

/** Insert `count` blank rows before `atRow`, shifting every row at or below it
 *  down. Row heights, hidden flags and outline levels ride on the `<row>` so
 *  they move with their rows; each cell keeps its raw bytes and only its `r`
 *  reference is rewritten. Worksheet-level references (merges, auto filter,
 *  conditional formats, validations, hyperlinks, page breaks, dimension) are
 *  shifted on their open tags. Mirrors the full-`<sheetData>` rebuild in
 *  patchRangeValues. */
function patchInsertRows(source: Uint8Array, at: number, count: number): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  refuseInsertDrawing(root, '行');
  refuseInsertInlineReferences(root, '行');
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  const shiftOpen = (element: XmlElement, attribute: string, value: string): void => {
    patches.push({
      start: element.start,
      end: element.openEnd,
      bytes: encode(openMarkup(element, { [attribute]: value }))
    });
  };

  // <dimension ref> is advisory but cheap to keep consistent.
  const dimension = child(root, 'dimension');
  const dimensionRef = dimension ? attr(dimension, 'ref') : undefined;
  if (dimension && dimensionRef) {
    const next = shiftReferenceRows(dimensionRef, at, count);
    if (next === null)
      throw new OfficeError('operationUnsupported', '现有引用地址无法安全平移，原文件未修改。');
    if (next !== dimensionRef) shiftOpen(dimension, 'ref', next);
  }

  // <sheetData>: materialize implicit indices, shift rows at/after `at`.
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
  const output: string[] = [];
  let previousRow = 0;
  for (const row of directChildren(data, SHEET, 'row')) {
    const number = attr(row, 'r') === undefined ? previousRow + 1 : Number(attr(row, 'r'));
    if (!Number.isInteger(number) || number <= previousRow || number > 1_048_576)
      throw new OfficeError('packageInvalid', 'Worksheet row index is invalid.');
    previousRow = number;
    if (number < at) {
      output.push(raw(row));
      continue;
    }
    const newRow = number + count;
    if (newRow > 1_048_576)
      throw new OfficeError('operationInvalid', '插入行超出工作表边界，原文件未修改。');
    if (
      row.children.some((node) =>
        node.kind === 'element'
          ? node.ns !== SHEET || node.localName !== 'c'
          : node.kind !== 'text' || node.text.trim() !== ''
      )
    )
      throw new OfficeError('operationUnsupported', 'Worksheet row has unsupported content.');
    const open = openMarkup(row, { r: String(newRow) });
    if (row.end === row.openEnd) {
      output.push(open);
      continue;
    }
    const cells: string[] = [];
    let previousColumn = 0;
    for (const cell of directChildren(row, SHEET, 'c')) {
      const reference = attr(cell, 'r');
      const position = reference ? cellPosition(reference) : null;
      if (reference && (!position || position.row !== number))
        throw new OfficeError('packageInvalid', 'Worksheet cell reference is invalid.');
      const column = position ? position.column : previousColumn + 1;
      if (column <= previousColumn)
        throw new OfficeError('packageInvalid', 'Worksheet cell reference is invalid.');
      previousColumn = column;
      const cellOpen = openMarkupWithout(cell, [], { r: cellName(newRow, column) });
      const inner =
        cell.end === cell.openEnd ? '' : decoder.decode(source.subarray(cell.openEnd, cell.end));
      cells.push(cellOpen + inner);
    }
    const name = row.rawName;
    output.push(`${open}${cells.join('')}</${name}>`);
  }
  if (data.end === data.openEnd)
    patches.push({
      start: data.start,
      end: data.end,
      bytes: encode(`${openMarkup(data, {}).slice(0, -2)}>${output.join('')}</${data.rawName}>`)
    });
  else patches.push({ start: data.openEnd, end: data.closeStart, bytes: encode(output.join('')) });

  // <mergeCell ref>
  const mergeCells = child(root, 'mergeCells');
  if (mergeCells)
    for (const merge of directChildren(mergeCells, SHEET, 'mergeCell')) {
      const ref = attr(merge, 'ref');
      if (!ref) continue;
      const next = shiftReferenceRows(ref, at, count);
      if (next === null)
        throw new OfficeError('operationUnsupported', '现有引用地址无法安全平移，原文件未修改。');
      if (next !== ref) shiftOpen(merge, 'ref', next);
    }

  // <autoFilter ref>
  const autoFilter = child(root, 'autoFilter');
  const autoFilterRef = autoFilter ? attr(autoFilter, 'ref') : undefined;
  if (autoFilter && autoFilterRef) {
    const next = shiftReferenceRows(autoFilterRef, at, count);
    if (next === null)
      throw new OfficeError('operationUnsupported', '现有引用地址无法安全平移，原文件未修改。');
    if (next !== autoFilterRef) shiftOpen(autoFilter, 'ref', next);
  }

  // <conditionalFormatting sqref>
  for (const block of directChildren(root, SHEET, 'conditionalFormatting')) {
    const sqref = attr(block, 'sqref');
    if (!sqref) continue;
    const next = shiftSqrefRows(sqref, at, count);
    if (next === null)
      throw new OfficeError('operationUnsupported', '现有引用地址无法安全平移，原文件未修改。');
    if (next !== sqref) shiftOpen(block, 'sqref', next);
  }

  // <dataValidations><dataValidation sqref>
  const validations = child(root, 'dataValidations');
  if (validations)
    for (const validation of directChildren(validations, SHEET, 'dataValidation')) {
      const sqref = attr(validation, 'sqref');
      if (!sqref) continue;
      const next = shiftSqrefRows(sqref, at, count);
      if (next === null)
        throw new OfficeError('operationUnsupported', '现有引用地址无法安全平移，原文件未修改。');
      if (next !== sqref) shiftOpen(validation, 'sqref', next);
    }

  // <hyperlinks><hyperlink ref>
  const hyperlinks = child(root, 'hyperlinks');
  if (hyperlinks)
    for (const link of directChildren(hyperlinks, SHEET, 'hyperlink')) {
      const ref = attr(link, 'ref');
      if (!ref) continue;
      const next = shiftReferenceRows(ref, at, count);
      if (next === null)
        throw new OfficeError('operationUnsupported', '现有引用地址无法安全平移，原文件未修改。');
      if (next !== ref) shiftOpen(link, 'ref', next);
    }

  // <rowBreaks><brk id> — only ids at/after the insert move; `max` is the
  // opposite-axis extent and stays.
  const rowBreaks = child(root, 'rowBreaks');
  if (rowBreaks)
    for (const brk of directChildren(rowBreaks, SHEET, 'brk')) {
      const id = Number(attr(brk, 'id'));
      if (!Number.isInteger(id) || id <= 0) continue;
      if (id >= at) shiftOpen(brk, 'id', String(id + count));
    }

  return applyBytePatches(
    source,
    patches.sort((left, right) => left.start - right.start)
  );
}

/** Insert `count` blank columns before `atCol`, shifting every column at or
 *  right of it to the right. The `<row>` elements and their cell order stay;
 *  each cell whose column is at/right of `at` is re-emitted with its column
 *  letters shifted, keeping its raw bytes otherwise. `<cols>` ranges that
 *  straddle `at` are split so the new columns take the default width while the
 *  left segment keeps its own. Worksheet-level references (merges, auto filter,
 *  conditional formats, validations, hyperlinks, column page breaks, dimension)
 *  are shifted on their open tags. Mirrors patchInsertRows. */
function patchInsertColumns(source: Uint8Array, at: number, count: number): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  refuseInsertDrawing(root, '列');
  refuseInsertInlineReferences(root, '列');
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  const decoder = new TextDecoder();
  const raw = (element: XmlElement): string =>
    decoder.decode(source.subarray(element.start, element.end));
  const shiftOpen = (element: XmlElement, attribute: string, value: string): void => {
    patches.push({
      start: element.start,
      end: element.openEnd,
      bytes: encode(openMarkup(element, { [attribute]: value }))
    });
  };
  const shiftRef = (value: string): string => {
    const next = shiftReferenceColumns(value, at, count);
    if (next === null)
      throw new OfficeError('operationUnsupported', '现有引用地址无法安全平移，原文件未修改。');
    return next;
  };
  const shiftSqref = (value: string): string => {
    const next = shiftSqrefColumns(value, at, count);
    if (next === null)
      throw new OfficeError('operationUnsupported', '现有引用地址无法安全平移，原文件未修改。');
    return next;
  };

  // <dimension ref> is advisory but cheap to keep consistent.
  const dimension = child(root, 'dimension');
  const dimensionRef = dimension ? attr(dimension, 'ref') : undefined;
  if (dimension && dimensionRef) {
    const next = shiftRef(dimensionRef);
    if (next !== dimensionRef) shiftOpen(dimension, 'ref', next);
  }

  // <cols>: split any range straddling `at`; shift ranges at/right of it.
  const { container, ranges } = columnRanges(root);
  if (container && ranges.length) {
    const cols: string[] = [];
    for (const range of ranges) {
      if (range.max < at) {
        cols.push(raw(range.element));
        continue;
      }
      if (range.min < at) {
        // Left segment keeps its own width up to at-1; right segment moves.
        cols.push(columnMarkup(range.element, { min: String(range.min), max: String(at - 1) }));
        if (range.max + count > 16_384)
          throw new OfficeError('operationInvalid', '插入列超出工作表边界，原文件未修改。');
        cols.push(
          columnMarkup(range.element, {
            min: String(at + count),
            max: String(range.max + count)
          })
        );
        continue;
      }
      if (range.max + count > 16_384)
        throw new OfficeError('operationInvalid', '插入列超出工作表边界，原文件未修改。');
      cols.push(
        columnMarkup(range.element, {
          min: String(range.min + count),
          max: String(range.max + count)
        })
      );
    }
    if (container.end === container.openEnd)
      patches.push({
        start: container.start,
        end: container.end,
        bytes: encode(
          `${openMarkup(container, {}).slice(0, -2)}>${cols.join('')}</${container.rawName}>`
        )
      });
    else
      patches.push({
        start: container.openEnd,
        end: container.closeStart,
        bytes: encode(cols.join(''))
      });
  }

  // <sheetData>: each row keeps its number; shift the cells at/right of `at`.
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
  const output: string[] = [];
  let previousRow = 0;
  for (const row of directChildren(data, SHEET, 'row')) {
    const number = attr(row, 'r') === undefined ? previousRow + 1 : Number(attr(row, 'r'));
    if (!Number.isInteger(number) || number <= previousRow || number > 1_048_576)
      throw new OfficeError('packageInvalid', 'Worksheet row index is invalid.');
    previousRow = number;
    if (
      row.children.some((node) =>
        node.kind === 'element'
          ? node.ns !== SHEET || node.localName !== 'c'
          : node.kind !== 'text' || node.text.trim() !== ''
      )
    )
      throw new OfficeError('operationUnsupported', 'Worksheet row has unsupported content.');
    const cells = directChildren(row, SHEET, 'c');
    // Columns are only rewritten when a cell sits at/right of the insert; rows
    // wholly left of it keep their exact bytes.
    let touches = false;
    const positions: number[] = [];
    let previousColumn = 0;
    for (const cell of cells) {
      const reference = attr(cell, 'r');
      const position = reference ? cellPosition(reference) : null;
      if (reference && (!position || position.row !== number))
        throw new OfficeError('packageInvalid', 'Worksheet cell reference is invalid.');
      const column = position ? position.column : previousColumn + 1;
      if (column <= previousColumn)
        throw new OfficeError('packageInvalid', 'Worksheet cell reference is invalid.');
      previousColumn = column;
      positions.push(column);
      if (column >= at) touches = true;
    }
    if (!touches) {
      output.push(raw(row));
      continue;
    }
    const open = openMarkup(row, {});
    const body = cells
      .map((cell, index) => {
        const column = positions[index]!;
        if (column < at) return raw(cell);
        const cellOpen = openMarkupWithout(cell, [], { r: cellName(number, column + count) });
        const inner =
          cell.end === cell.openEnd ? '' : decoder.decode(source.subarray(cell.openEnd, cell.end));
        return cellOpen + inner;
      })
      .join('');
    output.push(`${open}${body}</${row.rawName}>`);
  }
  if (data.end === data.openEnd)
    patches.push({
      start: data.start,
      end: data.end,
      bytes: encode(`${openMarkup(data, {}).slice(0, -2)}>${output.join('')}</${data.rawName}>`)
    });
  else patches.push({ start: data.openEnd, end: data.closeStart, bytes: encode(output.join('')) });

  // <mergeCell ref>
  const mergeCells = child(root, 'mergeCells');
  if (mergeCells)
    for (const merge of directChildren(mergeCells, SHEET, 'mergeCell')) {
      const ref = attr(merge, 'ref');
      if (!ref) continue;
      const next = shiftRef(ref);
      if (next !== ref) shiftOpen(merge, 'ref', next);
    }

  // <autoFilter ref>: shift the range, and re-base each <filterColumn colId>.
  // colId is the offset from the range's first column, so inserting inside the
  // range to the left of a filtered column must raise that column's offset.
  const autoFilter = child(root, 'autoFilter');
  const autoFilterRef = autoFilter ? attr(autoFilter, 'ref') : undefined;
  if (autoFilter && autoFilterRef) {
    const next = shiftRef(autoFilterRef);
    if (next !== autoFilterRef) shiftOpen(autoFilter, 'ref', next);
    const bounds = rangeBounds(autoFilterRef);
    if (bounds) {
      const newLeft = bounds.left >= at ? bounds.left + count : bounds.left;
      for (const column of directChildren(autoFilter, SHEET, 'filterColumn')) {
        const colId = Number(attr(column, 'colId'));
        if (!Number.isInteger(colId) || colId < 0) continue;
        const absolute = bounds.left + colId;
        const newAbsolute = absolute >= at ? absolute + count : absolute;
        const newColId = newAbsolute - newLeft;
        if (newColId !== colId) shiftOpen(column, 'colId', String(newColId));
      }
    }
  }

  // <conditionalFormatting sqref>
  for (const block of directChildren(root, SHEET, 'conditionalFormatting')) {
    const sqref = attr(block, 'sqref');
    if (!sqref) continue;
    const next = shiftSqref(sqref);
    if (next !== sqref) shiftOpen(block, 'sqref', next);
  }

  // <dataValidations><dataValidation sqref>
  const validations = child(root, 'dataValidations');
  if (validations)
    for (const validation of directChildren(validations, SHEET, 'dataValidation')) {
      const sqref = attr(validation, 'sqref');
      if (!sqref) continue;
      const next = shiftSqref(sqref);
      if (next !== sqref) shiftOpen(validation, 'sqref', next);
    }

  // <hyperlinks><hyperlink ref>
  const hyperlinks = child(root, 'hyperlinks');
  if (hyperlinks)
    for (const link of directChildren(hyperlinks, SHEET, 'hyperlink')) {
      const ref = attr(link, 'ref');
      if (!ref) continue;
      const next = shiftRef(ref);
      if (next !== ref) shiftOpen(link, 'ref', next);
    }

  // <colBreaks><brk id> — only ids at/right of the insert move; `max` is the
  // opposite-axis extent and stays.
  const colBreaks = child(root, 'colBreaks');
  if (colBreaks)
    for (const brk of directChildren(colBreaks, SHEET, 'brk')) {
      const id = Number(attr(brk, 'id'));
      if (!Number.isInteger(id) || id <= 0) continue;
      if (id >= at) shiftOpen(brk, 'id', String(id + count));
    }

  return applyBytePatches(
    source,
    patches.sort((left, right) => left.start - right.start)
  );
}

/** Delete `count` rows starting at `atRow` (1-based, inclusive), pulling every
 *  row below them up. A `<row>` inside the band is dropped; a row below moves
 *  up by `count` keeping its attributes and cells. References on the row axis
 *  shrink or disappear: a merge fully inside the band is dropped (a merge only
 *  partly covered is refused, as Excel does), an auto filter / conditional
 *  format / validation / hyperlink that falls wholly inside is dropped, a
 *  straddling one shrinks, and page breaks inside the band are removed. */
function patchDeleteRows(source: Uint8Array, at: number, count: number): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  refuseInsertDrawing(root, '行');
  const bandEnd = at + count - 1;
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  const decoder = new TextDecoder();
  const raw = (element: XmlElement): string =>
    decoder.decode(source.subarray(element.start, element.end));
  const shiftOpen = (element: XmlElement, attribute: string, value: string): void => {
    patches.push({
      start: element.start,
      end: element.openEnd,
      bytes: encode(openMarkup(element, { [attribute]: value }))
    });
  };
  const drop = (element: XmlElement): void => {
    patches.push({ start: element.start, end: element.end, bytes: new Uint8Array() });
  };
  // Shrink a container's counted children on the row axis; drop children wholly
  // inside the band, shift straddling ones, and recompute/drop the container.
  const shrinkChildren = (
    container: XmlElement | undefined,
    childName: string,
    attribute: string,
    transform: (
      child: XmlElement
    ) => { kind: 'drop' } | { kind: 'keep'; value: string } | { kind: 'refuse' } | null,
    countAttr?: string
  ): void => {
    if (!container) return;
    const children = directChildren(container, SHEET, childName);
    if (!children.length) return;
    const drops: XmlElement[] = [];
    const keeps: Array<{ child: XmlElement; value: string }> = [];
    for (const child of children) {
      const plan = transform(child);
      if (!plan) continue;
      if (plan.kind === 'refuse')
        throw new OfficeError('operationInvalid', '不能删除合并单元格的一部分，原文件未修改。');
      if (plan.kind === 'drop') drops.push(child);
      else keeps.push({ child, value: plan.value });
    }
    if (!drops.length && !keeps.length) return;
    const remaining = children.length - drops.length;
    if (remaining === 0) {
      drop(container);
      return;
    }
    for (const child of drops) drop(child);
    for (const { child, value } of keeps) shiftOpen(child, attribute, value);
    if (drops.length && countAttr)
      patches.push({
        start: container.start,
        end: container.openEnd,
        bytes: encode(openMarkup(container, { [countAttr]: String(remaining) }))
      });
  };
  // Classify an [lo,hi] span against the deleted band on the row axis.
  const classify = (lo: number, hi: number): 'outside' | 'inside' | 'straddle' =>
    hi < at || lo > bandEnd ? 'outside' : lo >= at && hi <= bandEnd ? 'inside' : 'straddle';

  // <dimension ref> is advisory; contract it when possible, keep it otherwise.
  const dimension = child(root, 'dimension');
  const dimensionRef = dimension ? attr(dimension, 'ref') : undefined;
  if (dimension && dimensionRef) {
    const result = shrinkReference(dimensionRef, at, count, 'row');
    if (result.kind === 'keep' && result.ref !== dimensionRef)
      shiftOpen(dimension, 'ref', result.ref);
  }

  // <sheetData>: drop rows inside the band, pull later rows up.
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
  const output: string[] = [];
  let previousRow = 0;
  for (const row of directChildren(data, SHEET, 'row')) {
    const number = attr(row, 'r') === undefined ? previousRow + 1 : Number(attr(row, 'r'));
    if (!Number.isInteger(number) || number <= previousRow || number > 1_048_576)
      throw new OfficeError('packageInvalid', 'Worksheet row index is invalid.');
    previousRow = number;
    if (number >= at && number <= bandEnd) continue; // dropped
    if (
      row.children.some((node) =>
        node.kind === 'element'
          ? node.ns !== SHEET || node.localName !== 'c'
          : node.kind !== 'text' || node.text.trim() !== ''
      )
    )
      throw new OfficeError('operationUnsupported', 'Worksheet row has unsupported content.');
    if (number < at) {
      output.push(raw(row));
      continue;
    }
    const newRow = number - count;
    const open = openMarkup(row, { r: String(newRow) });
    if (row.end === row.openEnd) {
      output.push(open);
      continue;
    }
    const cells: string[] = [];
    let previousColumn = 0;
    for (const cell of directChildren(row, SHEET, 'c')) {
      const reference = attr(cell, 'r');
      const position = reference ? cellPosition(reference) : null;
      if (reference && (!position || position.row !== number))
        throw new OfficeError('packageInvalid', 'Worksheet cell reference is invalid.');
      const column = position ? position.column : previousColumn + 1;
      if (column <= previousColumn)
        throw new OfficeError('packageInvalid', 'Worksheet cell reference is invalid.');
      previousColumn = column;
      const cellOpen = openMarkupWithout(cell, [], { r: cellName(newRow, column) });
      const inner =
        cell.end === cell.openEnd ? '' : decoder.decode(source.subarray(cell.openEnd, cell.end));
      cells.push(cellOpen + inner);
    }
    output.push(`${open}${cells.join('')}</${row.rawName}>`);
  }
  if (data.end === data.openEnd)
    patches.push({
      start: data.start,
      end: data.end,
      bytes: encode(`${openMarkup(data, {}).slice(0, -2)}>${output.join('')}</${data.rawName}>`)
    });
  else patches.push({ start: data.openEnd, end: data.closeStart, bytes: encode(output.join('')) });

  // <mergeCell ref> — a merge only partly inside the band is refused.
  shrinkChildren(
    child(root, 'mergeCells'),
    'mergeCell',
    'ref',
    (merge) => {
      const ref = attr(merge, 'ref');
      const bounds = ref ? rangeBounds(ref) : null;
      if (!ref || !bounds) return null;
      const relation = classify(bounds.top, bounds.bottom);
      if (relation === 'inside') return { kind: 'drop' };
      if (relation === 'straddle') return { kind: 'refuse' };
      const result = shrinkReference(ref, at, count, 'row');
      if (result.kind === 'drop') return { kind: 'drop' };
      return result.ref === ref ? null : { kind: 'keep', value: result.ref };
    },
    'count'
  );

  // <autoFilter ref> — rows only, so filter column offsets are unchanged.
  const autoFilter = child(root, 'autoFilter');
  if (autoFilter) {
    const ref = attr(autoFilter, 'ref');
    const result = ref ? shrinkReference(ref, at, count, 'row') : null;
    if (result?.kind === 'drop') drop(autoFilter);
    else if (result && ref && result.ref !== ref) shiftOpen(autoFilter, 'ref', result.ref);
  }

  // <conditionalFormatting sqref>
  for (const block of directChildren(root, SHEET, 'conditionalFormatting')) {
    const sqref = attr(block, 'sqref');
    if (!sqref) continue;
    const result = shrinkSqref(sqref, at, count, 'row');
    if (result.dropped) drop(block);
    else if (result.value !== sqref) shiftOpen(block, 'sqref', result.value);
  }

  // <dataValidations><dataValidation sqref>
  shrinkChildren(
    child(root, 'dataValidations'),
    'dataValidation',
    'sqref',
    (validation) => {
      const sqref = attr(validation, 'sqref');
      if (!sqref) return null;
      const result = shrinkSqref(sqref, at, count, 'row');
      if (result.dropped) return { kind: 'drop' };
      return result.value === sqref ? null : { kind: 'keep', value: result.value };
    },
    'count'
  );

  // <hyperlinks><hyperlink ref>
  shrinkChildren(child(root, 'hyperlinks'), 'hyperlink', 'ref', (link) => {
    const ref = attr(link, 'ref');
    if (!ref) return null;
    const result = shrinkReference(ref, at, count, 'row');
    if (result.kind === 'drop') return { kind: 'drop' };
    return result.ref === ref ? null : { kind: 'keep', value: result.ref };
  });

  // <rowBreaks><brk id> — drop breaks inside the band, move those below it up.
  shrinkChildren(
    child(root, 'rowBreaks'),
    'brk',
    'id',
    (brk) => {
      const id = Number(attr(brk, 'id'));
      if (!Number.isInteger(id) || id <= 0) return null;
      if (id >= at && id <= bandEnd) return { kind: 'drop' };
      if (id > bandEnd) return { kind: 'keep', value: String(id - count) };
      return null;
    },
    'count'
  );

  return applyBytePatches(
    source,
    patches.sort((left, right) => left.start - right.start)
  );
}

/** Delete `count` columns starting at `atCol` (1-based, inclusive), pulling
 *  every column to the right left. Each row keeps its number; a cell inside the
 *  band is dropped, a cell to the right moves left by `count`. `<cols>` ranges
 *  split or shrink so widths follow their columns. References on the column
 *  axis shrink or disappear like patchDeleteRows, and the auto filter's
 *  per-column filters are re-based (dropped columns lose their filter). */
function patchDeleteColumns(source: Uint8Array, at: number, count: number): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  refuseInsertDrawing(root, '列');
  const bandEnd = at + count - 1;
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  const decoder = new TextDecoder();
  const raw = (element: XmlElement): string =>
    decoder.decode(source.subarray(element.start, element.end));
  const shiftOpen = (element: XmlElement, attribute: string, value: string): void => {
    patches.push({
      start: element.start,
      end: element.openEnd,
      bytes: encode(openMarkup(element, { [attribute]: value }))
    });
  };
  const drop = (element: XmlElement): void => {
    patches.push({ start: element.start, end: element.end, bytes: new Uint8Array() });
  };
  const shrinkChildren = (
    container: XmlElement | undefined,
    childName: string,
    attribute: string,
    transform: (
      child: XmlElement
    ) => { kind: 'drop' } | { kind: 'keep'; value: string } | { kind: 'refuse' } | null,
    countAttr?: string
  ): void => {
    if (!container) return;
    const children = directChildren(container, SHEET, childName);
    if (!children.length) return;
    const drops: XmlElement[] = [];
    const keeps: Array<{ child: XmlElement; value: string }> = [];
    for (const child of children) {
      const plan = transform(child);
      if (!plan) continue;
      if (plan.kind === 'refuse')
        throw new OfficeError('operationInvalid', '不能删除合并单元格的一部分，原文件未修改。');
      if (plan.kind === 'drop') drops.push(child);
      else keeps.push({ child, value: plan.value });
    }
    if (!drops.length && !keeps.length) return;
    const remaining = children.length - drops.length;
    if (remaining === 0) {
      drop(container);
      return;
    }
    for (const child of drops) drop(child);
    for (const { child, value } of keeps) shiftOpen(child, attribute, value);
    if (drops.length && countAttr)
      patches.push({
        start: container.start,
        end: container.openEnd,
        bytes: encode(openMarkup(container, { [countAttr]: String(remaining) }))
      });
  };
  const classify = (lo: number, hi: number): 'outside' | 'inside' | 'straddle' =>
    hi < at || lo > bandEnd ? 'outside' : lo >= at && hi <= bandEnd ? 'inside' : 'straddle';

  // <dimension ref>
  const dimension = child(root, 'dimension');
  const dimensionRef = dimension ? attr(dimension, 'ref') : undefined;
  if (dimension && dimensionRef) {
    const result = shrinkReference(dimensionRef, at, count, 'column');
    if (result.kind === 'keep' && result.ref !== dimensionRef)
      shiftOpen(dimension, 'ref', result.ref);
  }

  // <cols>: drop widths inside the band, shift those to the right, split those
  // straddling it.
  const { container, ranges } = columnRanges(root);
  if (container && ranges.length) {
    const cols: string[] = [];
    for (const range of ranges) {
      if (range.max < at) {
        cols.push(raw(range.element));
        continue;
      }
      if (range.min > bandEnd) {
        cols.push(
          columnMarkup(range.element, {
            min: String(range.min - count),
            max: String(range.max - count)
          })
        );
        continue;
      }
      // Straddles or is wholly inside: keep the left part, shift the right part.
      if (range.min < at)
        cols.push(columnMarkup(range.element, { min: String(range.min), max: String(at - 1) }));
      if (range.max > bandEnd)
        cols.push(
          columnMarkup(range.element, {
            min: String(at),
            max: String(range.max - count)
          })
        );
    }
    if (cols.length === 0) drop(container);
    else if (container.end === container.openEnd)
      patches.push({
        start: container.start,
        end: container.end,
        bytes: encode(
          `${openMarkup(container, {}).slice(0, -2)}>${cols.join('')}</${container.rawName}>`
        )
      });
    else
      patches.push({
        start: container.openEnd,
        end: container.closeStart,
        bytes: encode(cols.join(''))
      });
  }

  // <sheetData>: keep every row; drop cells inside the band, move the rest left.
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
  const output: string[] = [];
  let previousRow = 0;
  for (const row of directChildren(data, SHEET, 'row')) {
    const number = attr(row, 'r') === undefined ? previousRow + 1 : Number(attr(row, 'r'));
    if (!Number.isInteger(number) || number <= previousRow || number > 1_048_576)
      throw new OfficeError('packageInvalid', 'Worksheet row index is invalid.');
    previousRow = number;
    if (
      row.children.some((node) =>
        node.kind === 'element'
          ? node.ns !== SHEET || node.localName !== 'c'
          : node.kind !== 'text' || node.text.trim() !== ''
      )
    )
      throw new OfficeError('operationUnsupported', 'Worksheet row has unsupported content.');
    const cells = directChildren(row, SHEET, 'c');
    let touches = false;
    const positions: number[] = [];
    let previousColumn = 0;
    for (const cell of cells) {
      const reference = attr(cell, 'r');
      const position = reference ? cellPosition(reference) : null;
      if (reference && (!position || position.row !== number))
        throw new OfficeError('packageInvalid', 'Worksheet cell reference is invalid.');
      const column = position ? position.column : previousColumn + 1;
      if (column <= previousColumn)
        throw new OfficeError('packageInvalid', 'Worksheet cell reference is invalid.');
      previousColumn = column;
      positions.push(column);
      if (column >= at) touches = true;
    }
    if (!touches) {
      output.push(raw(row));
      continue;
    }
    const body = cells
      .map((cell, index) => {
        const column = positions[index]!;
        if (column >= at && column <= bandEnd) return '';
        if (column < at) return raw(cell);
        const cellOpen = openMarkupWithout(cell, [], { r: cellName(number, column - count) });
        const inner =
          cell.end === cell.openEnd ? '' : decoder.decode(source.subarray(cell.openEnd, cell.end));
        return cellOpen + inner;
      })
      .join('');
    output.push(`${openMarkup(row, {})}${body}</${row.rawName}>`);
  }
  if (data.end === data.openEnd)
    patches.push({
      start: data.start,
      end: data.end,
      bytes: encode(`${openMarkup(data, {}).slice(0, -2)}>${output.join('')}</${data.rawName}>`)
    });
  else patches.push({ start: data.openEnd, end: data.closeStart, bytes: encode(output.join('')) });

  // <mergeCell ref> — a merge only partly inside the band is refused.
  shrinkChildren(
    child(root, 'mergeCells'),
    'mergeCell',
    'ref',
    (merge) => {
      const ref = attr(merge, 'ref');
      const bounds = ref ? rangeBounds(ref) : null;
      if (!ref || !bounds) return null;
      const relation = classify(bounds.left, bounds.right);
      if (relation === 'inside') return { kind: 'drop' };
      if (relation === 'straddle') return { kind: 'refuse' };
      const result = shrinkReference(ref, at, count, 'column');
      if (result.kind === 'drop') return { kind: 'drop' };
      return result.ref === ref ? null : { kind: 'keep', value: result.ref };
    },
    'count'
  );

  // <autoFilter ref> and its per-column filters (colId is an offset from the
  // range's left edge, so a deleted left edge or filtered column re-bases them).
  const autoFilter = child(root, 'autoFilter');
  if (autoFilter) {
    const ref = attr(autoFilter, 'ref');
    const bounds = ref ? rangeBounds(ref) : null;
    const result = ref ? shrinkReference(ref, at, count, 'column') : null;
    if (result?.kind === 'drop') drop(autoFilter);
    else if (result && ref && bounds) {
      if (result.ref !== ref) shiftOpen(autoFilter, 'ref', result.ref);
      const newBounds = rangeBounds(result.ref) ?? bounds;
      for (const column of directChildren(autoFilter, SHEET, 'filterColumn')) {
        const colId = Number(attr(column, 'colId'));
        if (!Number.isInteger(colId) || colId < 0) continue;
        const absolute = bounds.left + colId;
        if (absolute >= at && absolute <= bandEnd) {
          drop(column);
          continue;
        }
        const newColId = (absolute > bandEnd ? absolute - count : absolute) - newBounds.left;
        if (newColId !== colId && newColId >= 0) shiftOpen(column, 'colId', String(newColId));
      }
    }
  }

  // <conditionalFormatting sqref>
  for (const block of directChildren(root, SHEET, 'conditionalFormatting')) {
    const sqref = attr(block, 'sqref');
    if (!sqref) continue;
    const result = shrinkSqref(sqref, at, count, 'column');
    if (result.dropped) drop(block);
    else if (result.value !== sqref) shiftOpen(block, 'sqref', result.value);
  }

  // <dataValidations><dataValidation sqref>
  shrinkChildren(
    child(root, 'dataValidations'),
    'dataValidation',
    'sqref',
    (validation) => {
      const sqref = attr(validation, 'sqref');
      if (!sqref) return null;
      const result = shrinkSqref(sqref, at, count, 'column');
      if (result.dropped) return { kind: 'drop' };
      return result.value === sqref ? null : { kind: 'keep', value: result.value };
    },
    'count'
  );

  // <hyperlinks><hyperlink ref>
  shrinkChildren(child(root, 'hyperlinks'), 'hyperlink', 'ref', (link) => {
    const ref = attr(link, 'ref');
    if (!ref) return null;
    const result = shrinkReference(ref, at, count, 'column');
    if (result.kind === 'drop') return { kind: 'drop' };
    return result.ref === ref ? null : { kind: 'keep', value: result.ref };
  });

  // <colBreaks><brk id>
  shrinkChildren(
    child(root, 'colBreaks'),
    'brk',
    'id',
    (brk) => {
      const id = Number(attr(brk, 'id'));
      if (!Number.isInteger(id) || id <= 0) return null;
      if (id >= at && id <= bandEnd) return { kind: 'drop' };
      if (id > bandEnd) return { kind: 'keep', value: String(id - count) };
      return null;
    },
    'count'
  );

  return applyBytePatches(
    source,
    patches.sort((left, right) => left.start - right.start)
  );
}

/** Decide how `bounds` moves when `count` cells at/after `at` (on one axis) are
 *  shifted by `count`. A range wholly before `at` stays; one wholly at/after
 *  `at` moves by `count`; a single-cell range sitting exactly at `at` (inside the
 *  band) is ambiguous but handled by the caller; a range that partly overlaps
 *  the band straddles it and cannot be rewritten safely. `axis` selects column
 *  or row. Returns the shifted bounds, or 'straddle' to refuse. */
function shiftBandBounds(
  bounds: RangeBounds,
  at: number,
  count: number,
  axis: 'column' | 'row'
): RangeBounds | 'straddle' {
  const lo = axis === 'column' ? bounds.left : bounds.top;
  const hi = axis === 'column' ? bounds.right : bounds.bottom;
  const move = (value: number): number => (value >= at ? value + count : value);
  if (hi < at) return bounds; // wholly before the band
  if (lo >= at) {
    // wholly at/after the band
    return axis === 'column'
      ? { ...bounds, left: move(bounds.left), right: move(bounds.right) }
      : { ...bounds, top: move(bounds.top), bottom: move(bounds.bottom) };
  }
  // lo < at <= hi: the band cuts through the range. The band is [at, sheetEnd]
  // on this axis, so the range necessarily spills past it — rewriting one edge
  // would silently change what the reference covers.
  return 'straddle';
}

/** Refuse if any worksheet reference straddles the band, so insertCells never
 *  rewrites a reference it cannot keep faithful. `at` is the first row/column
 *  the cells are pushed away from. */
function refuseStraddlingReferences(root: XmlElement, at: number, axis: 'column' | 'row'): void {
  const check = (value: string | undefined, what: string): void => {
    if (!value) return;
    for (const token of value.split(/\s+/).filter(Boolean)) {
      const bounds = rangeBounds(token);
      if (bounds && shiftBandBounds(bounds, at, 1, axis) === 'straddle')
        throw new OfficeError(
          'operationUnsupported',
          `工作表含有跨越插入区域的${what}，插入单元格无法安全改写，原文件未修改。`
        );
    }
  };
  for (const merge of directChildren(child(root, 'mergeCells') ?? root, SHEET, 'mergeCell'))
    check(attr(merge, 'ref'), '合并单元格');
  for (const block of directChildren(root, SHEET, 'conditionalFormatting'))
    check(attr(block, 'sqref'), '条件格式区域');
  for (const validation of directChildren(
    child(root, 'dataValidations') ?? root,
    SHEET,
    'dataValidation'
  ))
    check(attr(validation, 'sqref'), '数据验证区域');
  for (const link of directChildren(child(root, 'hyperlinks') ?? root, SHEET, 'hyperlink'))
    check(attr(link, 'ref'), '超链接');
  const autoFilter = child(root, 'autoFilter');
  check(autoFilter ? attr(autoFilter, 'ref') : undefined, '筛选区域');
}

/** Insert blank cells for `range`, pushing existing cells aside. `shift:'right'`
 *  moves every cell in the range's rows from its left column across by the
 *  range's width; `shift:'down'` moves every cell in the range's columns from
 *  its top row down by the range's height. Cells that would leave the sheet or
 *  the loaded window are dropped, matching Excel; the dimension grows to the new
 *  extent. References (merges, conditional formats, validations, hyperlinks,
 *  auto filter) wholly before the band stay, wholly after it move, and one that
 *  straddles refuses the command. Refuses formulas and drawing objects like the
 *  row/column inserts. */
function patchInsertCells(
  source: Uint8Array,
  bounds: RangeBounds,
  shift: 'right' | 'down'
): Uint8Array {
  const root = parseXml(source);
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  refuseInsertDrawing(root, '单元格');
  refuseInsertInlineReferences(root, '单元格');
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  const decoder = new TextDecoder();
  const shiftOpen = (element: XmlElement, attribute: string, value: string): void => {
    patches.push({
      start: element.start,
      end: element.openEnd,
      bytes: encode(openMarkup(element, { [attribute]: value }))
    });
  };
  const count = shift === 'right' ? bounds.right - bounds.left + 1 : bounds.bottom - bounds.top + 1;
  const at = shift === 'right' ? bounds.left : bounds.top;
  const axis: 'column' | 'row' = shift === 'right' ? 'column' : 'row';
  const limit = shift === 'right' ? 16_384 : 1_048_576;
  if (at + count - 1 > limit)
    throw new OfficeError('operationInvalid', '插入单元格超出工作表边界，原文件未修改。');

  // Refuse before any bytes change: a straddling reference cannot be rewritten.
  refuseStraddlingReferences(root, at, axis);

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

  // Map the old cell position to its new one, or drop it.
  const relocate = (row: number, column: number): { row: number; column: number } | null => {
    if (shift === 'right') {
      if (row < bounds.top || row > bounds.bottom) return { row, column };
      if (column < bounds.left) return { row, column };
      const next = column + count;
      return next > limit ? null : { row, column: next };
    }
    if (column < bounds.left || column > bounds.right) return { row, column };
    if (row < bounds.top) return { row, column };
    const next = row + count;
    return next > limit ? null : { row: next, column };
  };

  // Rebuild sheetData. Rows never move on either axis — right-shift reorders
  // each row's cells, down-shift pushes only the rows' in-band cells down — so
  // every row keeps its own number and attributes; a cell's ride on its `<c>`.
  interface RowBuilder {
    source: XmlElement | null;
    cells: Array<{ column: number; cell: XmlElement; inner: string }>;
  }
  const rows = new Map<number, RowBuilder>();
  const builderFor = (number: number): RowBuilder => {
    let entry = rows.get(number);
    if (!entry) {
      entry = { source: null, cells: [] };
      rows.set(number, entry);
    }
    return entry;
  };
  let previousRow = 0;
  for (const row of directChildren(data, SHEET, 'row')) {
    const number = attr(row, 'r') === undefined ? previousRow + 1 : Number(attr(row, 'r'));
    if (!Number.isInteger(number) || number <= previousRow || number > 1_048_576)
      throw new OfficeError('packageInvalid', 'Worksheet row index is invalid.');
    previousRow = number;
    if (
      row.children.some((node) =>
        node.kind === 'element'
          ? node.ns !== SHEET || node.localName !== 'c'
          : node.kind !== 'text' || node.text.trim() !== ''
      )
    )
      throw new OfficeError('operationUnsupported', 'Worksheet row has unsupported content.');
    // Rows never move on either axis: right-shift reorders each row's cells,
    // and down-shift pushes only the rows' in-band cells down while the row
    // heights, hidden flags and out-of-band cells stay. So the row keeps its
    // own number and attributes throughout.
    const dest = builderFor(number);
    if (!dest.source) dest.source = row;
    let previousColumn = 0;
    for (const cell of directChildren(row, SHEET, 'c')) {
      const reference = attr(cell, 'r');
      const position = reference ? cellPosition(reference) : null;
      if (reference && (!position || position.row !== number))
        throw new OfficeError('packageInvalid', 'Worksheet cell reference is invalid.');
      const column = position ? position.column : previousColumn + 1;
      if (column <= previousColumn)
        throw new OfficeError('packageInvalid', 'Worksheet cell reference is invalid.');
      previousColumn = column;
      const target = relocate(number, column);
      if (!target) continue;
      const inner =
        cell.end === cell.openEnd ? '' : decoder.decode(source.subarray(cell.openEnd, cell.end));
      builderFor(target.row).cells.push({ column: target.column, cell, inner });
    }
  }

  const output: string[] = [];
  for (const number of [...rows.keys()].sort((a, b) => a - b)) {
    const entry = rows.get(number)!;
    if (entry.cells.length === 0 && !entry.source) continue;
    const name = entry.source ? entry.source.rawName : 'row';
    const open = entry.source
      ? openMarkup(entry.source, { r: String(number) })
      : `<${name} r="${number}">`;
    const body = entry.cells
      .sort((a, b) => a.column - b.column)
      .map(
        (item) =>
          openMarkupWithout(item.cell, [], { r: cellName(number, item.column) }) + item.inner
      )
      .join('');
    output.push(`${open}${body}</${name}>`);
  }
  if (data.end === data.openEnd)
    patches.push({
      start: data.start,
      end: data.end,
      bytes: encode(`${openMarkup(data, {}).slice(0, -2)}>${output.join('')}</${data.rawName}>`)
    });
  else patches.push({ start: data.openEnd, end: data.closeStart, bytes: encode(output.join('')) });

  // dimension grows to the new extent (advisory but cheap to keep consistent).
  const dimension = child(root, 'dimension');
  if (dimension) {
    const ref = attr(dimension, 'ref');
    const existing = ref ? rangeBounds(ref) : null;
    if (existing) {
      const next =
        shift === 'right'
          ? { ...existing, right: Math.min(limit, existing.right + count) }
          : { ...existing, bottom: Math.min(limit, existing.bottom + count) };
      const value = `${cellName(next.top, next.left)}:${cellName(next.bottom, next.right)}`;
      if (value !== ref) shiftOpen(dimension, 'ref', value);
    }
  }

  // Shift references wholly after the band; straddlers already refused.
  const moveRange = (value: string): string | null => {
    const b = rangeBounds(value);
    if (!b) return null;
    const next = shiftBandBounds(b, at, count, axis);
    if (next === 'straddle') return null;
    return `${cellName(next.top, next.left)}:${cellName(next.bottom, next.right)}`;
  };
  for (const merge of directChildren(child(root, 'mergeCells') ?? root, SHEET, 'mergeCell')) {
    const ref = attr(merge, 'ref');
    if (!ref) continue;
    const next = moveRange(ref);
    if (next && next !== ref) shiftOpen(merge, 'ref', next);
  }
  const autoFilter = child(root, 'autoFilter');
  const filterRef = autoFilter ? attr(autoFilter, 'ref') : undefined;
  if (autoFilter && filterRef) {
    const next = moveRange(filterRef);
    if (next && next !== filterRef) shiftOpen(autoFilter, 'ref', next);
  }
  for (const block of directChildren(root, SHEET, 'conditionalFormatting')) {
    const sqref = attr(block, 'sqref');
    if (!sqref) continue;
    const moved = sqref
      .split(/\s+/)
      .filter(Boolean)
      .map((token) => moveRange(token) ?? token);
    const joined = moved.join(' ');
    if (joined !== sqref) shiftOpen(block, 'sqref', joined);
  }
  for (const validation of directChildren(
    child(root, 'dataValidations') ?? root,
    SHEET,
    'dataValidation'
  )) {
    const sqref = attr(validation, 'sqref');
    if (!sqref) continue;
    const moved = sqref
      .split(/\s+/)
      .filter(Boolean)
      .map((token) => moveRange(token) ?? token);
    const joined = moved.join(' ');
    if (joined !== sqref) shiftOpen(validation, 'sqref', joined);
  }
  for (const link of directChildren(child(root, 'hyperlinks') ?? root, SHEET, 'hyperlink')) {
    const ref = attr(link, 'ref');
    if (!ref) continue;
    const next = moveRange(ref);
    if (next && next !== ref) shiftOpen(link, 'ref', next);
  }

  return applyBytePatches(
    source,
    patches.sort((left, right) => left.start - right.start)
  );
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
  return attachXlsxTheme(next, themePack.part('xl/theme/theme1.xml'));
}

function attachXlsxTheme(document: Uint8Array, theme: Uint8Array): Uint8Array {
  const encoder = new TextEncoder();
  const pack = new OoxmlPackage(document);
  const types = new TextDecoder().decode(pack.part('[Content_Types].xml'));
  const rels = new TextDecoder().decode(pack.part('xl/_rels/workbook.xml.rels'));
  const override = types.includes('/xl/theme/theme1.xml')
    ? ''
    : '<Override PartName="/xl/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>';
  const relationship = rels.includes('Id="rIdTheme"')
    ? ''
    : '<Relationship Id="rIdTheme" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>';
  return pack.replaceParts({
    'xl/theme/theme1.xml': theme,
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

/** The row/column/value fields a pivot table is built from, by name. Names come
 *  from the cache definition's shared items and fields; a field the pivot only
 *  positions in `<pivotField>` falls back to its index. */
interface PivotFieldSummary {
  name: string;
  /** Cache field index the pivot refers to, when known. */
  field?: number;
}

interface PivotSummary {
  /** The source worksheet and range the cache pivots from, e.g. `Data!A1:C20`. */
  source?: string;
  /** Fields placed on the row axis. */
  rows: PivotFieldSummary[];
  /** Fields placed on the column axis. */
  columns: PivotFieldSummary[];
  /** Value (data) fields with their aggregation function. */
  values: PivotFieldSummary[];
}

/** Cache field names, indexed as the pivot's `x`/`fld` attributes address them.
 *  A cache either lists a `<cacheField name=…>` per column or omits the names;
 *  a missing name is left blank so the caller can fall back to the index. */
function pivotCacheFieldNames(cacheRoot: XmlElement): string[] {
  const names: string[] = [];
  // The fields live in a `<cacheFields>` container, not directly on the root.
  for (const container of directChildren(cacheRoot, SHEET, 'cacheFields'))
    for (const field of directChildren(container, SHEET, 'cacheField'))
      names.push(attr(field, 'name') ?? '');
  return names;
}

/** The worksheet + range a cache pivots from. A source defined by name
 *  (`worksheetSource@name`) has no fixed range, so it is reported by name. */
function pivotCacheSource(cacheRoot: XmlElement): string | undefined {
  let source: string | undefined;
  walkElements(cacheRoot, (element) => {
    if (source !== undefined || element.ns !== SHEET || element.localName !== 'worksheetSource')
      return;
    const name = attr(element, 'name');
    if (name) {
      source = name;
      return;
    }
    const sheet = attr(element, 'sheet');
    const ref = attr(element, 'ref');
    if (sheet && ref) source = `${sheet}!${ref}`;
    else if (sheet) source = sheet;
  });
  return source;
}

/** Read the row/column/value placement from a pivot table definition. The axes
 *  are `<rowFields count><field x="…"/>`, `<colFields>` and `<dataFields><dataField
 *  fld="…" subtotal="…">`. Field names resolve through the cache's `cacheField`s. */
function pivotDefinitionSummary(definition: XmlElement, cacheRoot?: XmlElement): PivotSummary {
  const names = cacheRoot ? pivotCacheFieldNames(cacheRoot) : [];
  const named = (field: number): PivotFieldSummary =>
    names[field] !== undefined && names[field] !== ''
      ? { name: names[field]!, field }
      : { name: `字段 ${field + 1}`, field };
  const axis = (local: 'rowFields' | 'colFields'): PivotFieldSummary[] => {
    const container = child(definition, local);
    if (!container) return [];
    const result: PivotFieldSummary[] = [];
    for (const field of directChildren(container, SHEET, 'field')) {
      const index = Number(attr(field, 'x'));
      if (Number.isSafeInteger(index) && index >= 0) result.push(named(index));
    }
    return result;
  };
  const values: PivotFieldSummary[] = [];
  const dataFields = child(definition, 'dataFields');
  if (dataFields)
    for (const dataField of directChildren(dataFields, SHEET, 'dataField')) {
      const index = Number(attr(dataField, 'fld'));
      if (!Number.isSafeInteger(index) || index < 0) continue;
      const entry = named(index);
      const label = attr(dataField, 'name');
      values.push(label ? { ...entry, name: label } : entry);
    }
  const source = cacheRoot ? pivotCacheSource(cacheRoot) : undefined;
  return {
    rows: axis('rowFields'),
    columns: axis('colFields'),
    values,
    ...(source !== undefined ? { source } : {})
  };
}

function relatedPivotParts(
  archive: OoxmlPackage,
  relationshipsPart: string,
  kind: 'pivotTable' | 'pivotCacheDefinition'
): string[] {
  if (!archive.has(relationshipsPart)) return [];
  const owner = relationshipOwnerPart(relationshipsPart);
  const directory = owner.slice(0, owner.lastIndexOf('/'));
  const root = parseXml(archive.part(relationshipsPart));
  const parts: string[] = [];
  for (const relationship of directChildren(root, PACKAGE_REL, 'Relationship')) {
    const target = attr(relationship, 'Target');
    if (
      !target ||
      attr(relationship, 'TargetMode') === 'External' ||
      !attr(relationship, 'Type')?.endsWith(`/${kind}`)
    )
      continue;
    parts.push(
      target.startsWith('/') ? posix.normalize(target).slice(1) : posix.join(directory, target)
    );
  }
  return parts;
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
  pivots: Array<{
    name: string;
    /** The pivot's output range on this sheet. */
    ref: string;
    /** The cache definition part the pivot reads its records from. */
    cacheId: string;
    part: string;
    /** Row/column/value fields and the source range, when the cache is readable. */
    summary?: PivotSummary;
  }>;
} {
  const relPart = `xl/worksheets/_rels/${posix.basename(entry.part)}.rels`;
  if (!archive.has(relPart)) return { tables: [], charts: [], pivots: [] };
  const rels = new TextDecoder().decode(archive.part(relPart));
  const resolve = (base: string, target: string) =>
    target.startsWith('/') ? target.slice(1) : posix.normalize(posix.join(base, target));
  const tables = [];
  const resolveTableStyle = tableStyleResolver(archive);
  // A pivot table belongs to exactly one worksheet; the cache definition behind
  // it is shared. The worksheet's `.rels` names the pivot table part, whose own
  // `.rels` names the cache — one hop each, no directory listing.
  const pivots: Array<{
    name: string;
    ref: string;
    cacheId: string;
    part: string;
    summary?: PivotSummary;
  }> = [];
  for (const part of relatedPivotParts(archive, relPart, 'pivotTable')) {
    if (!archive.has(part)) continue;
    const root = parseXml(archive.part(part));
    const definition = root.localName === 'pivotTableDefinition' ? root : undefined;
    const location = definition ? child(definition, 'location') : undefined;
    const pivotRels = posix.join(
      part.slice(0, part.lastIndexOf('/')),
      '_rels',
      `${posix.basename(part)}.rels`
    );
    const cacheId = relatedPivotParts(archive, pivotRels, 'pivotCacheDefinition')[0] ?? '';
    const cacheRoot = cacheId && archive.has(cacheId) ? parseXml(archive.part(cacheId)) : undefined;
    const summary =
      definition && cacheRoot ? pivotDefinitionSummary(definition, cacheRoot) : undefined;
    pivots.push({
      name: attr(root, 'name') ?? '',
      ref: location ? (attr(location, 'ref') ?? '') : '',
      cacheId,
      part,
      ...(summary ? { summary } : {})
    });
  }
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
        // A `#REF!` reference means the chart's source range is gone (usually a
        // deleted worksheet): the affected series are named so the client can
        // report the deleted data source instead of trusting the snapshot.
        const chartView = parseChart(parseXml(archive.part(part)));
        const deletedSources = chartView?.deletedSources;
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
          ...(deletedSources?.length ? { dataSourceDeleted: deletedSources } : {}),
          ...(chartView?.titleSourceDeleted ? { titleSourceDeleted: true } : {}),
          part
        });
      }
    }
  }
  return { tables, charts, pivots };
}

/** Partial editing requires every output to be placed and this sheet to be
 * outside every known cache source; otherwise cached pivot values can diverge. */
function editablePivotOutputs(
  archive: OoxmlPackage,
  entry: SheetEntry,
  pivots: Array<{ ref: string }>
): boolean {
  if (!pivots.length || pivots.some((pivot) => !pivot.ref || !rangeBounds(pivot.ref))) return false;
  const caches = archive
    .names()
    .filter((part) => /^xl\/pivotCache\/pivotCacheDefinition[^/]*\.xml$/.test(part));
  if (!caches.length) return false;
  return caches.every((part) => {
    const cacheSource = child(parseXml(archive.part(part)), 'cacheSource');
    const source = cacheSource && child(cacheSource, 'worksheetSource');
    const sheet = source && attr(source, 'sheet');
    return Boolean(sheet && sheet !== entry.name && !attr(source!, 'name'));
  });
}

/** The cell/range a write command targets, as bounds. A sheet-wide command
 *  (column width, row height, filter) has no cell target and returns null. */
function commandCellBounds(command: CellEdit): RangeBounds | null {
  switch (command.type) {
    case 'setTableCell':
    case 'setCellFormula':
    case 'setCellStyle': {
      const cell = cellPosition(command.cell);
      return cell
        ? { left: cell.column, top: cell.row, right: cell.column, bottom: cell.row }
        : null;
    }
    case 'setRangeStyle':
    case 'setRangeValues':
    case 'mergeCells':
    case 'unmergeCells':
    case 'setAutoFilter':
    case 'setDataValidation':
    case 'setConditionalFormat':
    case 'setTable':
    case 'insertChart':
      return rangeBounds(command.range);
    case 'reorderRangeRows':
      return rangeBounds(command.range);
    default:
      return null;
  }
}

function boundsIntersect(a: RangeBounds, b: RangeBounds): boolean {
  return a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;
}

/** Refuse a write that would overwrite a pivot table's output region. The
 *  pivot's cached cells are owned by Excel until a refresh; writing them would
 *  desync the pivot from its layout. A pivot-only sheet is editable elsewhere. */
function refusePivotWrite(pivots: Array<{ ref: string }>, command: CellEdit): void {
  const target = commandCellBounds(command);
  if (!target) return;
  for (const pivot of pivots) {
    const bounds = pivot.ref ? rangeBounds(pivot.ref) : null;
    if (bounds && boundsIntersect(target, bounds))
      throw new OfficeError(
        'operationUnsupported',
        '数据透视表的输出区域为只读，请刷新或在透视表外编辑。'
      );
  }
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
      kind === 'pie' || kind === 'doughnut'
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
  const radial = kind === 'pie' || kind === 'doughnut';
  const axis = radial ? '' : '<c:axId val="184422312"/><c:axId val="184424376"/>';
  const body = series.join('');
  // Data labels sit after the series in every CT_*Chart sequence. Show values
  // (and percentages on a pie) without a legend-style leader.
  const labels =
    command.showValues === true
      ? `<c:dLbls><c:showVal val="1"/>${kind === 'pie' ? '<c:showPercent val="0"/>' : ''}<c:showCatName val="0"/><c:showSerName val="0"/></c:dLbls>`
      : '';
  const plot =
    kind === 'column' || kind === 'bar'
      ? `<c:barChart><c:barDir val="${kind === 'column' ? 'col' : 'bar'}"/><c:grouping val="clustered"/><c:varyColors val="0"/>${body}${labels}<c:gapWidth val="90"/>${axis}</c:barChart>`
      : kind === 'line'
        ? `<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>${body}${labels}<c:marker val="1"/>${axis}</c:lineChart>`
        : kind === 'area'
          ? `<c:areaChart><c:grouping val="standard"/><c:varyColors val="0"/>${body}${labels}${axis}</c:areaChart>`
          : kind === 'doughnut'
            ? `<c:doughnutChart><c:varyColors val="1"/>${body}${labels}<c:firstSliceAng val="270"/><c:holeSize val="50"/></c:doughnutChart>`
            : `<c:pieChart><c:varyColors val="1"/>${body}${labels}<c:firstSliceAng val="270"/></c:pieChart>`;
  const axes = radial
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

/** Set or clear the hyperlink on one cell. An http(s)/mailto/file target is an
 *  external link stored as a worksheet relationship (`TargetMode="External"`)
 *  referenced by `r:id`; a `#`-prefixed target is an in-workbook jump stored in
 *  the `<hyperlink>`'s `location` attribute. Every other `<hyperlink>` and any
 *  orphaned relationship are preserved, so a link removed here never disturbs
 *  the cell's other formatting or an unrelated relationship. */
function placeSheetHyperlink(
  archive: OoxmlPackage,
  entry: SheetEntry,
  command: Extract<CellEdit, { type: 'setHyperlink' }>
): Uint8Array {
  const position = cellPosition(command.cell)!;
  const cellRef = cellName(position.row, position.column);
  const root = parseXml(archive.part(entry.part));
  if (root.ns !== SHEET || root.localName !== 'worksheet')
    throw new OfficeError('packageInvalid', 'Worksheet root is invalid.');
  const containers = directChildren(root, SHEET, 'hyperlinks');
  if (containers.length > 1)
    throw new OfficeError('packageInvalid', 'Worksheet has multiple hyperlink groups.');
  const container = containers[0];
  const existing = container ? directChildren(container, SHEET, 'hyperlink') : [];
  if (
    container &&
    container.children.some((node) =>
      node.kind === 'element'
        ? node.ns !== SHEET || node.localName !== 'hyperlink'
        : node.kind !== 'text' || node.text.trim() !== ''
    )
  )
    throw new OfficeError('operationUnsupported', 'Hyperlink group has unsupported content.');
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const raw = (element: XmlElement): string =>
    decoder.decode(archive.part(entry.part).subarray(element.start, element.end));
  const matches = (link: XmlElement): boolean => {
    const ref = attr(link, 'ref');
    const bounds = ref ? rangeBounds(ref) : null;
    return Boolean(
      bounds &&
      position.row >= bounds.top &&
      position.row <= bounds.bottom &&
      position.column >= bounds.left &&
      position.column <= bounds.right
    );
  };
  const target = command.url;
  // Re-emit every hyperlink except the ones covering this cell, then append the
  // new link (if any) so a single cell never ends up with two targets.
  const others = existing.filter((link) => !matches(link));
  const removed = existing.filter((link) => matches(link));
  const removedIds = new Set(
    removed.map((link) => attr(link, 'id', REL)).filter((id): id is string => Boolean(id))
  );
  const relsPart = sheetRelsPath(entry);
  const relsXml = archive.has(relsPart) ? decoder.decode(archive.part(relsPart)) : undefined;
  let nextRels = relsXml;
  let markup = '';
  if (target) {
    if (target.startsWith('#')) {
      // An in-workbook jump carries its destination in `location`.
      markup = `<hyperlink ref="${xmlAttribute(cellRef)}" location="${xmlAttribute(target.slice(1))}"/>`;
    } else {
      // A fresh id keeps the new relationship independent of any link removed
      // from this cell; the old relationship is dropped below as an orphan.
      let index = 1;
      while (relsXml?.includes(`Id="rIdHyperlink${index}"`)) index += 1;
      const newId = `rIdHyperlink${index}`;
      const relationship = `<Relationship Id="${newId}" Type="${REL}/hyperlink" Target="${xmlAttribute(target)}" TargetMode="External"/>`;
      nextRels = relsXml
        ? relsXml.replace('</Relationships>', `${relationship}</Relationships>`)
        : `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PACKAGE_REL}">${relationship}</Relationships>`;
      markup = `<hyperlink ref="${xmlAttribute(cellRef)}" r:id="${newId}"/>`;
    }
  }
  // Drop the relationships of links removed from this cell that no surviving
  // hyperlink still references.
  if (nextRels && removedIds.size) {
    const stillUsed = new Set(
      others.map((link) => attr(link, 'id', REL)).filter((id): id is string => Boolean(id))
    );
    for (const id of removedIds)
      if (!stillUsed.has(id))
        nextRels = nextRels!.replace(
          new RegExp(`<Relationship[^>]*\\bId="${xmlAttribute(id)}"[^>]*/>`),
          ''
        );
  }
  const children = [...others.map(raw), markup].filter((value) => value !== '');
  const encoderParts: Record<string, Uint8Array> = {};
  if (children.length) {
    if (container) {
      const open = openMarkup(container, {});
      const body = open.endsWith('/>')
        ? `${open.slice(0, -2)}>${children.join('')}</${container.rawName}>`
        : `${open}${children.join('')}</${container.rawName}>`;
      encoderParts[entry.part] = applyBytePatches(archive.part(entry.part), [
        { start: container.start, end: container.end, bytes: encoder.encode(body) }
      ]);
    } else {
      encoderParts[entry.part] = insertWorksheetChild(
        archive.part(entry.part),
        root,
        'hyperlinks',
        `<hyperlinks>${children.join('')}</hyperlinks>`
      );
    }
  } else if (container) {
    encoderParts[entry.part] = applyBytePatches(archive.part(entry.part), [
      { start: container.start, end: container.end, bytes: new Uint8Array() }
    ]);
  }
  if (nextRels !== relsXml) encoderParts[relsPart] = encoder.encode(nextRels!);
  return archive.replaceParts(encoderParts);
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
      italic: { type: 'boolean' },
      underline: { type: 'boolean' },
      strike: { type: 'boolean' },
      wrapText: { type: 'boolean' },
      vertAlign: { type: 'string', enum: ['superscript', 'subscript', 'baseline'] },
      fontSizePt: { type: 'number' },
      fontName: { type: 'string' },
      textColor: { type: 'string' },
      fillColor: { type: 'string' },
      fillPattern: {
        type: 'string',
        enum: [
          'solid',
          'none',
          'gray125',
          'gray0625',
          'lightGray',
          'mediumGray',
          'darkGray',
          'lightUp',
          'lightDown',
          'lightHorizontal',
          'lightVertical',
          'lightTrellis',
          'darkUp',
          'darkDown',
          'darkHorizontal',
          'darkVertical',
          'darkTrellis'
        ]
      },
      align: { type: 'string' },
      vertical: { type: 'string' },
      textRotation: { type: 'number' },
      indent: { type: 'number', minimum: 0, maximum: 250 },
      shrinkToFit: { type: 'boolean' },
      readingOrder: { type: 'number', enum: [0, 1, 2] },
      locked: { type: 'boolean' },
      formulaHidden: { type: 'boolean' },
      doubleUnderline: { type: 'boolean' },
      border: {
        type: 'string',
        enum: ['', 'thin', 'medium', 'thick', 'dashed', 'dotted', 'double']
      },
      diagonalBorder: { type: 'string', enum: ['up', 'down', 'both', 'none'] },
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
  reorderRangeRows: {
    type: 'object',
    required: ['type', 'sheetId', 'range', 'sourceRows'],
    additionalProperties: false,
    description:
      'Move cell values within a rectangle. sourceRows lists each original worksheet row once in destination order. Destination cell formatting stays in place.',
    properties: {
      type: { const: 'reorderRangeRows' },
      sheetId: { type: 'string' },
      range: { type: 'string' },
      sourceRows: { type: 'array', items: { type: 'integer', minimum: 1 }, uniqueItems: true }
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
  setHyperlink: {
    type: 'object',
    required: ['type', 'sheetId', 'cell', 'url'],
    additionalProperties: false,
    description:
      'Put a hyperlink on one cell, replacing any link already covering it. url is an http(s), mailto or file address (stored as a worksheet relationship), a #-prefixed in-workbook jump such as #Sheet2!A1, or null to remove the cell’s link. Other links on the sheet and the cell content are untouched.',
    properties: {
      type: { const: 'setHyperlink' },
      sheetId: { type: 'string' },
      cell: { type: 'string' },
      url: { type: ['string', 'null'] }
    }
  },
  setPrintArea: {
    type: 'object',
    required: ['type', 'sheetId', 'range'],
    additionalProperties: false,
    description:
      'Set the sheet print area to a range (e.g. A1:D20). Writes the workbook _xlnm.Print_Area defined name for this sheet, keeping other sheets’ areas.',
    properties: {
      type: { const: 'setPrintArea' },
      sheetId: { type: 'string' },
      range: { type: 'string' }
    }
  },
  setFilterColumn: {
    type: 'object',
    required: ['type', 'sheetId', 'colId', 'values'],
    additionalProperties: false,
    description:
      'Filter one column of an existing auto filter to the given display values. colId is the zero-based offset from the filter range’s first column; values is the accepted list (an empty string is the (空白) entry). An empty values array clears just this column’s filter, which is different from turning the whole filter off with setAutoFilter enabled=false. The filter range must already exist.',
    properties: {
      type: { const: 'setFilterColumn' },
      sheetId: { type: 'string' },
      colId: { type: 'integer', minimum: 0, maximum: 16383 },
      values: { type: 'array', maxItems: 10000, items: { type: 'string', maxLength: 255 } }
    }
  },
  setDataValidation: {
    type: 'object',
    required: ['type', 'sheetId', 'range', 'kind'],
    additionalProperties: false,
    description:
      'Add a data validation over a range, or clear the validations on it with kind "none". kind "list" takes values (1–32 dropdown options, each up to 255 characters and without a comma; the list is comma-joined inline). kind "listSource" takes source, an A1 range reference such as "$A$1:$A$10" (this sheet) or "Data!$A$1:$A$10" (another tab); the dropdown reads its options from that range. kind "whole" or "decimal" takes a numeric rule: operator (between, notBetween, greaterThan, lessThan, greaterThanOrEqual, lessThanOrEqual, equal, notEqual), value1, and value2 for the two between operators. Re-applying to the same range replaces the entry.',
    properties: {
      type: { const: 'setDataValidation' },
      sheetId: { type: 'string' },
      range: { type: 'string' },
      kind: { type: 'string', enum: ['list', 'listSource', 'none', 'whole', 'decimal'] },
      values: { type: 'array', items: { type: 'string' } },
      source: { type: 'string' },
      operator: {
        type: 'string',
        enum: [
          'between',
          'notBetween',
          'greaterThan',
          'lessThan',
          'greaterThanOrEqual',
          'lessThanOrEqual',
          'equal',
          'notEqual'
        ]
      },
      value1: { type: 'number' },
      value2: { type: 'number' }
    }
  },
  setConditionalFormat: {
    type: 'object',
    required: ['type', 'sheetId', 'range', 'rule'],
    additionalProperties: false,
    description:
      'Add a conditional-format rule over a range, or clear the rules on it with rule "none". A cellIs rule compares the cell value with operator (greaterThan, lessThan, between, notBetween, greaterThanOrEqual, lessThanOrEqual, equal, notEqual) against value1 (and value2 for between/notBetween); a preset rule with preset "duplicate" or "unique" marks cells whose value repeats or does not repeat in the range; an expression rule shades every cell whose formula evaluates true. Each paints the fill "#RRGGBB" when it matches. Re-applying to the same range replaces its rule.',
    properties: {
      type: { const: 'setConditionalFormat' },
      sheetId: { type: 'string' },
      range: { type: 'string' },
      rule: {
        anyOf: [
          { const: 'none' },
          {
            type: 'object',
            required: ['operator', 'value1', 'fill'],
            additionalProperties: false,
            properties: {
              operator: {
                type: 'string',
                enum: [
                  'greaterThan',
                  'lessThan',
                  'between',
                  'notBetween',
                  'greaterThanOrEqual',
                  'lessThanOrEqual',
                  'equal',
                  'notEqual'
                ]
              },
              value1: { type: 'string' },
              value2: { type: 'string' },
              fill: { type: 'string', pattern: '^#[0-9A-Fa-f]{6}$' }
            }
          },
          {
            type: 'object',
            required: ['preset', 'fill'],
            additionalProperties: false,
            properties: {
              preset: { type: 'string', enum: ['duplicate', 'unique'] },
              fill: { type: 'string', pattern: '^#[0-9A-Fa-f]{6}$' }
            }
          },
          {
            type: 'object',
            required: ['expression', 'fill'],
            additionalProperties: false,
            properties: {
              expression: { type: 'string', minLength: 1 },
              fill: { type: 'string', pattern: '^#[0-9A-Fa-f]{6}$' }
            }
          }
        ]
      }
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
  setSheetZeroHeight: {
    type: 'object',
    required: ['type', 'sheetId', 'zeroHeight'],
    additionalProperties: false,
    description:
      'Hide every row that has no custom height (sheetFormatPr@zeroHeight). zeroHeight=true collapses default-height rows; false shows them again.',
    properties: {
      type: { const: 'setSheetZeroHeight' },
      sheetId: { type: 'string' },
      zeroHeight: { type: 'boolean' }
    }
  },
  setPageOrientation: {
    type: 'object',
    required: ['type', 'sheetId', 'orientation'],
    additionalProperties: false,
    description:
      'Set the sheet print orientation to portrait or landscape. It writes pageSetup@orientation and keeps the paper size, margins and other print settings.',
    properties: {
      type: { const: 'setPageOrientation' },
      sheetId: { type: 'string' },
      orientation: { type: 'string', enum: ['portrait', 'landscape'] }
    }
  },
  setPaperSize: {
    type: 'object',
    required: ['type', 'sheetId', 'paperSize'],
    additionalProperties: false,
    description:
      'Set the sheet print paper size to A4, A3, A5, Letter or Legal. It writes pageSetup@paperSize (the OOXML paper code) and keeps orientation, scale, margins and print options.',
    properties: {
      type: { const: 'setPaperSize' },
      sheetId: { type: 'string' },
      paperSize: { type: 'string', enum: ['A4', 'A3', 'A5', 'Letter', 'Legal'] }
    }
  },
  setPageMargins: {
    type: 'object',
    required: ['type', 'sheetId', 'preset'],
    additionalProperties: false,
    description:
      'Set the sheet print margins to an Excel preset: normal (0.7in left/right, 0.75in top/bottom), narrow (0.25in sides) or wide (1in all sides). It writes pageMargins and keeps the paper size and orientation.',
    properties: {
      type: { const: 'setPageMargins' },
      sheetId: { type: 'string' },
      preset: { type: 'string', enum: ['normal', 'narrow', 'wide'] }
    }
  },
  setPageMarginsHeaderFooter: {
    type: 'object',
    required: ['type', 'sheetId', 'header', 'footer'],
    additionalProperties: false,
    description:
      'Set the header and footer distance from the page edge in inches (pageMargins@header/@footer, 0–10). The body margins left/right/top/bottom stay.',
    properties: {
      type: { const: 'setPageMarginsHeaderFooter' },
      sheetId: { type: 'string' },
      header: { type: 'number' },
      footer: { type: 'number' }
    }
  },
  setPrintOptions: {
    type: 'object',
    required: ['type', 'sheetId'],
    additionalProperties: false,
    description:
      'Toggle printOptions flags: grid lines (gridLines), row/column headings (headings), centering the printed area horizontally (horizontalCentered) or vertically (verticalCentered), and forcing left-to-right print order (leftToRight). Pass at least one boolean; each writes its printOptions attribute.',
    properties: {
      type: { const: 'setPrintOptions' },
      sheetId: { type: 'string' },
      gridLines: { type: 'boolean' },
      headings: { type: 'boolean' },
      horizontalCentered: { type: 'boolean' },
      verticalCentered: { type: 'boolean' },
      leftToRight: { type: 'boolean' }
    }
  },
  setPrintTitles: {
    type: 'object',
    required: ['type', 'sheetId'],
    additionalProperties: false,
    description:
      'Repeat rows (rows, e.g. "1:2") and/or columns (columns, e.g. "A:B") on every printed page. Writes the workbook _xlnm.Print_Titles defined name for this sheet; pass an empty string to clear a title.',
    properties: {
      type: { const: 'setPrintTitles' },
      sheetId: { type: 'string' },
      rows: { type: 'string' },
      columns: { type: 'string' }
    }
  },
  setPageScale: {
    type: 'object',
    required: ['type', 'sheetId', 'scale'],
    additionalProperties: false,
    description:
      'Set the sheet print scale as an integer percent 10–400. It writes pageSetup@scale and keeps the paper size, orientation and margins.',
    properties: {
      type: { const: 'setPageScale' },
      sheetId: { type: 'string' },
      scale: { type: 'integer', minimum: 10, maximum: 400 }
    }
  },
  setPageBlackAndWhite: {
    type: 'object',
    required: ['type', 'sheetId', 'blackAndWhite'],
    additionalProperties: false,
    description:
      'Print the sheet in black and white when blackAndWhite is true. It writes pageSetup@blackAndWhite and keeps the orientation, scale and margins.',
    properties: {
      type: { const: 'setPageBlackAndWhite' },
      sheetId: { type: 'string' },
      blackAndWhite: { type: 'boolean' }
    }
  },
  setPageCopies: {
    type: 'object',
    required: ['type', 'sheetId', 'copies'],
    additionalProperties: false,
    description:
      'Set the number of printed copies as an integer 1–32767. It writes pageSetup@copies and keeps the orientation, scale and margins.',
    properties: {
      type: { const: 'setPageCopies' },
      sheetId: { type: 'string' },
      copies: { type: 'integer', minimum: 1, maximum: 32767 }
    }
  },
  setPageDraft: {
    type: 'object',
    required: ['type', 'sheetId', 'draft'],
    additionalProperties: false,
    description:
      'Print the sheet in draft quality when draft is true. It writes pageSetup@draft and keeps the orientation, scale and margins.',
    properties: {
      type: { const: 'setPageDraft' },
      sheetId: { type: 'string' },
      draft: { type: 'boolean' }
    }
  },
  setPageCellComments: {
    type: 'object',
    required: ['type', 'sheetId', 'cellComments'],
    additionalProperties: false,
    description:
      'Choose how cell comments print (pageSetup@cellComments): none, asDisplayed, or atEnd. It keeps the orientation, scale and margins.',
    properties: {
      type: { const: 'setPageCellComments' },
      sheetId: { type: 'string' },
      cellComments: { enum: ['none', 'asDisplayed', 'atEnd'] }
    }
  },
  setPageErrors: {
    type: 'object',
    required: ['type', 'sheetId', 'errors'],
    additionalProperties: false,
    description:
      'Choose how error values print (pageSetup@errors): displayed, blank, or dash. It keeps the orientation, scale and margins.',
    properties: {
      type: { const: 'setPageErrors' },
      sheetId: { type: 'string' },
      errors: { enum: ['displayed', 'blank', 'dash'] }
    }
  },
  setHeaderFooterOddEven: {
    type: 'object',
    required: ['type', 'sheetId', 'differentOddEven'],
    additionalProperties: false,
    description:
      'Give odd and even pages separate headers and footers when differentOddEven is true (headerFooter@differentOddEven). Existing header and footer text stays.',
    properties: {
      type: { const: 'setHeaderFooterOddEven' },
      sheetId: { type: 'string' },
      differentOddEven: { type: 'boolean' }
    }
  },
  setSheetPageBreakZoom: {
    type: 'object',
    required: ['type', 'sheetId', 'zoom'],
    additionalProperties: false,
    description:
      'Set the page-break-preview zoom as an integer percent 10–400. It writes sheetView@zoomScaleSheetLayoutView and keeps the panes and selections.',
    properties: {
      type: { const: 'setSheetPageBreakZoom' },
      sheetId: { type: 'string' },
      zoom: { type: 'integer', minimum: 10, maximum: 400 }
    }
  },
  setSheetPageLayoutZoom: {
    type: 'object',
    required: ['type', 'sheetId', 'zoomScale'],
    additionalProperties: false,
    description:
      'Persist the page-layout-view on-screen zoom as an integer percent 10–400 (sheetView@zoomScalePageLayoutView). The cells are unchanged.',
    properties: {
      type: { const: 'setSheetPageLayoutZoom' },
      sheetId: { type: 'string' },
      zoomScale: { type: 'integer', minimum: 10, maximum: 400 }
    }
  },
  setSheetNormalZoom: {
    type: 'object',
    required: ['type', 'sheetId', 'zoomScale'],
    additionalProperties: false,
    description:
      'Persist the normal-view on-screen zoom as an integer percent 10–400 (sheetView@zoomScaleNormalView), distinct from the print scale. The cells are unchanged.',
    properties: {
      type: { const: 'setSheetNormalZoom' },
      sheetId: { type: 'string' },
      zoomScale: { type: 'integer', minimum: 10, maximum: 400 }
    }
  },
  setSheetRuler: {
    type: 'object',
    required: ['type', 'sheetId', 'show'],
    additionalProperties: false,
    description:
      'Show or hide the ruler in page-layout view (sheetView@showRuler). The cells and print settings are unchanged.',
    properties: {
      type: { const: 'setSheetRuler' },
      sheetId: { type: 'string' },
      show: { type: 'boolean' }
    }
  },
  setSheetZoomToFit: {
    type: 'object',
    required: ['type', 'sheetId', 'fit'],
    additionalProperties: false,
    description:
      'Size the sheet to the window when it opens (sheetView@zoomToFit). fit=false restores the saved zoom. The cells and print settings are unchanged.',
    properties: {
      type: { const: 'setSheetZoomToFit' },
      sheetId: { type: 'string' },
      fit: { type: 'boolean' }
    }
  },
  setSheetWhitespace: {
    type: 'object',
    required: ['type', 'sheetId', 'hide'],
    additionalProperties: false,
    description:
      'Hide or show page whitespace in page-break preview (sheetView@showWhiteSpace; hide=true writes "0"). The cells and print settings are unchanged.',
    properties: {
      type: { const: 'setSheetWhitespace' },
      sheetId: { type: 'string' },
      hide: { type: 'boolean' }
    }
  },
  setSheetViewMode: {
    type: 'object',
    required: ['type', 'sheetId', 'mode'],
    additionalProperties: false,
    description:
      'Choose the on-screen view mode (sheetView@view): normal, pageLayout or pageBreakPreview. It changes only how the sheet is displayed, not its cells or print settings.',
    properties: {
      type: { const: 'setSheetViewMode' },
      sheetId: { type: 'string' },
      mode: { enum: ['normal', 'pageLayout', 'pageBreakPreview'] }
    }
  },
  setSheetOutlineSymbols: {
    type: 'object',
    required: ['type', 'sheetId', 'show'],
    additionalProperties: false,
    description:
      'Show or hide the outline (grouping) level symbols in a sheet view (sheetView@showOutlineSymbols). The grouped rows and columns themselves are unchanged.',
    properties: {
      type: { const: 'setSheetOutlineSymbols' },
      sheetId: { type: 'string' },
      show: { type: 'boolean' }
    }
  },
  setSheetRightToLeft: {
    type: 'object',
    required: ['type', 'sheetId', 'rightToLeft'],
    additionalProperties: false,
    description:
      'Lay a sheet out right-to-left (sheetView@rightToLeft), so column A sits at the right. rightToLeft=false restores the left-to-right default.',
    properties: {
      type: { const: 'setSheetRightToLeft' },
      sheetId: { type: 'string' },
      rightToLeft: { type: 'boolean' }
    }
  },
  setShowFormulas: {
    type: 'object',
    required: ['type', 'sheetId', 'show'],
    additionalProperties: false,
    description:
      'Show formulas instead of their results in a sheet view (sheetView@showFormulas). show=false restores the displayed results; the formulas and cached values are unchanged.',
    properties: {
      type: { const: 'setShowFormulas' },
      sheetId: { type: 'string' },
      show: { type: 'boolean' }
    }
  },
  setSheetHeaders: {
    type: 'object',
    required: ['type', 'sheetId', 'show'],
    additionalProperties: false,
    description:
      'Show or hide the row and column headers on screen by writing sheetView@showRowColHeaders. This is the view setting, distinct from printOptions@headings which controls printing.',
    properties: {
      type: { const: 'setSheetHeaders' },
      sheetId: { type: 'string' },
      show: { type: 'boolean' }
    }
  },
  setShowZeros: {
    type: 'object',
    required: ['type', 'sheetId', 'show'],
    additionalProperties: false,
    description:
      'Show or hide cells whose value is zero by writing sheetView@showZeros. show=false blanks zero cells on screen; the underlying values stay intact.',
    properties: {
      type: { const: 'setShowZeros' },
      sheetId: { type: 'string' },
      show: { type: 'boolean' }
    }
  },
  setSheetZoom: {
    type: 'object',
    required: ['type', 'sheetId', 'zoomScale'],
    additionalProperties: false,
    description:
      'Set the sheet on-screen zoom as an integer percent 10–400, writing sheetView@zoomScale. This is the view zoom, distinct from the print scale.',
    properties: {
      type: { const: 'setSheetZoom' },
      sheetId: { type: 'string' },
      zoomScale: { type: 'integer', minimum: 10, maximum: 400 }
    }
  },
  setSheetGridlines: {
    type: 'object',
    required: ['type', 'sheetId', 'show'],
    additionalProperties: false,
    description:
      'Show or hide the sheet gridlines on screen by writing sheetView@showGridLines. This is the view setting, distinct from printOptions@gridLines which controls printing.',
    properties: {
      type: { const: 'setSheetGridlines' },
      sheetId: { type: 'string' },
      show: { type: 'boolean' }
    }
  },
  setFirstPageNumber: {
    type: 'object',
    required: ['type', 'sheetId'],
    additionalProperties: false,
    description:
      'Number the first printed page with the given positive integer, writing pageSetup@firstPageNumber and useFirstPageNumber. Omit firstPageNumber to resume numbering from 1.',
    properties: {
      type: { const: 'setFirstPageNumber' },
      sheetId: { type: 'string' },
      firstPageNumber: { type: 'integer', minimum: 1, maximum: 9999 }
    }
  },
  setPageOrder: {
    type: 'object',
    required: ['type', 'sheetId', 'order'],
    additionalProperties: false,
    description:
      'Choose how multi-page output is ordered: downThenOver prints down each column of pages then across, overThenDown prints across each row then down. Writes pageSetup@pageOrder.',
    properties: {
      type: { const: 'setPageOrder' },
      sheetId: { type: 'string' },
      order: { type: 'string', enum: ['downThenOver', 'overThenDown'] }
    }
  },
  setPageFit: {
    type: 'object',
    required: ['type', 'sheetId', 'width', 'height'],
    additionalProperties: false,
    description:
      'Scale the sheet to fit a number of pages: width pages wide and height pages tall, 0 meaning automatic. Writes pageSetup@fitToWidth/fitToHeight and turns on pageSetUpPr@fitToPage, replacing any manual print scale. At least one of width or height must be positive.',
    properties: {
      type: { const: 'setPageFit' },
      sheetId: { type: 'string' },
      width: { type: 'integer', minimum: 0, maximum: 99 },
      height: { type: 'integer', minimum: 0, maximum: 99 }
    }
  },
  setColumnPageBreak: {
    type: 'object',
    required: ['type', 'sheetId', 'columns', 'enabled'],
    additionalProperties: false,
    description:
      'Insert or remove manual column page breaks. columns are the 1-based columns each break sits left of; enabled:true writes a manual brk in colBreaks for each, enabled:false removes them. It keeps any existing breaks not listed.',
    properties: {
      type: { const: 'setColumnPageBreak' },
      sheetId: { type: 'string' },
      columns: {
        type: 'array',
        items: { type: 'integer', minimum: 1, maximum: 16384 },
        minItems: 1
      },
      enabled: { type: 'boolean' }
    }
  },
  setRowPageBreak: {
    type: 'object',
    required: ['type', 'sheetId', 'rows', 'enabled'],
    additionalProperties: false,
    description:
      'Insert or remove manual row page breaks. rows are the 1-based rows each break sits above; enabled:true writes a manual brk in rowBreaks for each, enabled:false removes them. It keeps any existing breaks not listed.',
    properties: {
      type: { const: 'setRowPageBreak' },
      sheetId: { type: 'string' },
      rows: {
        type: 'array',
        items: { type: 'integer', minimum: 1, maximum: 1048576 },
        minItems: 1
      },
      enabled: { type: 'boolean' }
    }
  },
  setPrintHeaderFooter: {
    type: 'object',
    required: ['type', 'sheetId'],
    additionalProperties: false,
    description:
      'Set the sheet odd-page print header and/or footer text (each ≤255 chars). It writes headerFooter/oddHeader and headerFooter/oddFooter; an empty string clears that edge. Pass at least one of header or footer.',
    properties: {
      type: { const: 'setPrintHeaderFooter' },
      sheetId: { type: 'string' },
      header: { type: 'string', maxLength: 255 },
      footer: { type: 'string', maxLength: 255 }
    }
  },
  setHeaderFooterFirstPage: {
    type: 'object',
    required: ['type', 'sheetId', 'differentFirst'],
    additionalProperties: false,
    description:
      'Give the first printed page its own header/footer (headerFooter@differentFirst). differentFirst=true enables a distinct first page; false prints the same on every page.',
    properties: {
      type: { const: 'setHeaderFooterFirstPage' },
      sheetId: { type: 'string' },
      differentFirst: { type: 'boolean' }
    }
  },
  setHeaderFooterScaleWithDoc: {
    type: 'object',
    required: ['type', 'sheetId', 'scaleWithDoc'],
    additionalProperties: false,
    description:
      'Scale the header/footer with the page (headerFooter@scaleWithDoc). scaleWithDoc=true scales with the document; false keeps it at a fixed size.',
    properties: {
      type: { const: 'setHeaderFooterScaleWithDoc' },
      sheetId: { type: 'string' },
      scaleWithDoc: { type: 'boolean' }
    }
  },
  setHeaderFooterAlignWithMargins: {
    type: 'object',
    required: ['type', 'sheetId', 'alignWithMargins'],
    additionalProperties: false,
    description:
      'Align the header/footer with the page margins (headerFooter@alignWithMargins). true aligns the header/footer to the margins; false centers it across the page.',
    properties: {
      type: { const: 'setHeaderFooterAlignWithMargins' },
      sheetId: { type: 'string' },
      alignWithMargins: { type: 'boolean' }
    }
  },
  setSheetAutoPageBreaks: {
    type: 'object',
    required: ['type', 'sheetId', 'autoPageBreaks'],
    additionalProperties: false,
    description:
      'Insert automatic page breaks when printing (pageSetUpPr@autoPageBreaks). true lets Excel add breaks at page boundaries; false relies only on manual breaks.',
    properties: {
      type: { const: 'setSheetAutoPageBreaks' },
      sheetId: { type: 'string' },
      autoPageBreaks: { type: 'boolean' }
    }
  },
  setOutlineSummaryBelow: {
    type: 'object',
    required: ['type', 'sheetId', 'summaryBelow'],
    additionalProperties: false,
    description:
      'Place row outline summary rows below or above their detail (sheetPr/outlinePr@summaryBelow). true puts summary rows below; false above.',
    properties: {
      type: { const: 'setOutlineSummaryBelow' },
      sheetId: { type: 'string' },
      summaryBelow: { type: 'boolean' }
    }
  },
  setOutlineSummaryRight: {
    type: 'object',
    required: ['type', 'sheetId', 'summaryRight'],
    additionalProperties: false,
    description:
      'Place column outline summary columns to the right or left of their detail (sheetPr/outlinePr@summaryRight). true puts summary columns to the right; false to the left.',
    properties: {
      type: { const: 'setOutlineSummaryRight' },
      sheetId: { type: 'string' },
      summaryRight: { type: 'boolean' }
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
  setRowOutline: {
    type: 'object',
    required: ['type', 'sheetId', 'row', 'level'],
    additionalProperties: false,
    description:
      'Group a run of rows into an Excel outline, using row "3" or "3:7". level is the outline depth 0–7; 0 removes the group. The sheet summary outline level is raised to match, so the grouping controls appear.',
    properties: {
      type: { const: 'setRowOutline' },
      sheetId: { type: 'string' },
      row: { type: 'string' },
      level: { type: 'integer', minimum: 0, maximum: 7 }
    }
  },
  setColumnOutline: {
    type: 'object',
    required: ['type', 'sheetId', 'column', 'level'],
    additionalProperties: false,
    description:
      'Group a contiguous column range A:C into an Excel outline. level is the outline depth 0–7; 0 removes the group. The sheet summary outline level is raised to match.',
    properties: {
      type: { const: 'setColumnOutline' },
      sheetId: { type: 'string' },
      column: { type: 'string' },
      level: { type: 'integer', minimum: 0, maximum: 7 }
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
  setDefinedName: {
    type: 'object',
    required: ['type', 'name', 'refersTo'],
    additionalProperties: false,
    description:
      'Insert or replace a workbook-global defined name (Excel “名称管理器”). name starts with a letter, underscore or backslash and uses letters, digits, periods and underscores; it must not read as a cell reference. refersTo is the name’s target, either a range (Sheet1!$A$1:$B$2) or a formula (SUM(...)); a leading = is accepted and dropped. Re-applying the same name replaces its target. Sheet-scoped built-in names (e.g. _xlnm.Print_Area) are managed by their own commands and are never touched here.',
    properties: {
      type: { const: 'setDefinedName' },
      name: { type: 'string' },
      refersTo: { type: 'string' }
    }
  },
  deleteDefinedName: {
    type: 'object',
    required: ['type', 'name'],
    additionalProperties: false,
    description:
      'Remove a workbook-global defined name by its exact text. A missing name is a no-op. Formulas that used the name are not rewritten; a workbook with a calculation chain is still editable here, and Excel recomputes on open.',
    properties: {
      type: { const: 'deleteDefinedName' },
      name: { type: 'string' }
    }
  },
  setCalcMode: {
    type: 'object',
    required: ['type', 'mode'],
    additionalProperties: false,
    description:
      'Set the workbook calculation mode (Excel 公式 → 计算选项). "auto" recalculates on every change; "manual" waits for the user to press F9. Both write calcPr@calcMode and ask Excel to refresh cached results on the next open; other calcPr attributes (calcId, iterate, …) are preserved. A protected workbook refuses the change.',
    properties: {
      type: { const: 'setCalcMode' },
      mode: { type: 'string', enum: ['auto', 'manual'] }
    }
  },
  insertChart: {
    type: 'object',
    required: ['type', 'sheetId', 'range'],
    additionalProperties: false,
    description:
      'Chart a range on the same sheet. The range is at least 2 by 2: header row, category column, one data row. chartType is column, bar, line, area, pie or doughnut; the default is column. Pie and doughnut allow one series. showValues draws each point value as a data label. Series colors use the theme accents. Do not supply geometry. A stale chart cache is reported as calculationMismatch.',
    properties: {
      type: { const: 'insertChart' },
      sheetId: { type: 'string' },
      range: { type: 'string' },
      chartType: { type: 'string', enum: ['column', 'bar', 'line', 'area', 'pie', 'doughnut'] },
      title: { type: 'string' },
      showValues: { type: 'boolean' }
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
  },
  insertRows: {
    type: 'object',
    required: ['type', 'sheetId', 'atRow', 'count'],
    additionalProperties: false,
    description:
      'Insert count blank rows before row atRow, shifting atRow and every row below it down. Row heights, hidden flags and outline levels move with their rows. Merged cells, page breaks, the auto filter, conditional formats, validations, hyperlinks and the used range shift too. Refuses a sheet that contains formulas or drawing objects, and a workbook that carries named or print areas, charts, tables or pivots, because those references cannot be shifted safely.',
    properties: {
      type: { const: 'insertRows' },
      sheetId: { type: 'string' },
      atRow: { type: 'integer', minimum: 1, maximum: 1048576 },
      count: { type: 'integer', minimum: 1, maximum: 1048576 }
    }
  },
  insertColumns: {
    type: 'object',
    required: ['type', 'sheetId', 'atCol', 'count'],
    additionalProperties: false,
    description:
      'Insert count blank columns before column atCol, shifting atCol and every column to its right. Column widths, hidden flags and outline levels move with their columns; a width range straddling atCol is split so the new columns take the default width. Merged cells, column page breaks, the auto filter, conditional formats, validations, hyperlinks and the used range shift too. Refuses a sheet that contains formulas or drawing objects, and a workbook that carries named or print areas, charts, tables or pivots, because those references cannot be shifted safely.',
    properties: {
      type: { const: 'insertColumns' },
      sheetId: { type: 'string' },
      atCol: { type: 'integer', minimum: 1, maximum: 16384 },
      count: { type: 'integer', minimum: 1, maximum: 16384 }
    }
  },
  deleteRows: {
    type: 'object',
    required: ['type', 'sheetId', 'atRow', 'count'],
    additionalProperties: false,
    description:
      'Delete count rows starting at row atRow, pulling every row below them up. A merge fully inside the deleted rows is removed, a merge only partly covered is refused, and a merge below moves up. Merged cells, page breaks, the auto filter, conditional formats, validations and hyperlinks that fall wholly inside are removed, straddling ones shrink, and the used range contracts. Refuses a sheet that contains formulas or drawing objects, and a workbook that carries named or print areas, charts, tables or pivots.',
    properties: {
      type: { const: 'deleteRows' },
      sheetId: { type: 'string' },
      atRow: { type: 'integer', minimum: 1, maximum: 1048576 },
      count: { type: 'integer', minimum: 1, maximum: 1048576 }
    }
  },
  deleteColumns: {
    type: 'object',
    required: ['type', 'sheetId', 'atCol', 'count'],
    additionalProperties: false,
    description:
      'Delete count columns starting at column atCol, pulling every column to the right left. Column widths split or shrink so widths follow their columns. A merge fully inside the deleted columns is removed, a merge only partly covered is refused, and a merge to the right moves left. The auto filter re-bases its per-column filters and drops the filters of deleted columns; conditional formats, validations and hyperlinks that fall wholly inside are removed, straddling ones shrink. Refuses a sheet that contains formulas or drawing objects, and a workbook that carries named or print areas, charts, tables or pivots.',
    properties: {
      type: { const: 'deleteColumns' },
      sheetId: { type: 'string' },
      atCol: { type: 'integer', minimum: 1, maximum: 16384 },
      count: { type: 'integer', minimum: 1, maximum: 16384 }
    }
  },
  insertCells: {
    type: 'object',
    required: ['type', 'sheetId', 'range', 'shift'],
    additionalProperties: false,
    description:
      'Insert blank cells for range, pushing the existing cells aside: shift "right" moves the cells in the range’s rows from its left column onward across the sheet, shift "down" moves the cells in the range’s columns from its top row down. Cells that would leave the loaded window or the sheet edge are dropped, matching Excel. Merged cells, conditional formats, validations, hyperlinks, the auto filter and the used range shift only when they sit wholly outside the affected band; one that straddles it refuses the command. Refuses a sheet that contains formulas or drawing objects, and a workbook that carries named or print areas, charts, tables or pivots, because those references cannot be shifted safely.',
    properties: {
      type: { const: 'insertCells' },
      sheetId: { type: 'string' },
      range: { type: 'string' },
      shift: { type: 'string', enum: ['right', 'down'] }
    }
  }
};

function layoutDraftSheet(
  source: Uint8Array,
  parsed: ParsedSheet,
  calculated: Map<string, CalculatedCell>,
  commands: CellEdit[],
  tables: RangeBounds[]
) {
  const root = parseXml(source);
  const data = child(root, 'sheetData');
  if (!data || parsed.protected || parsed.mergedCells.some((range) => !range.startsWith('A1:')))
    return source;
  const { container, ranges } = columnRanges(root);
  const fixed = new Map<number, number>();
  const existing = new Set<number>();
  for (const { min, max, element } of ranges)
    for (let column = min; column <= max; column++) {
      existing.add(column);
      if (attr(element, 'bestFit') !== '1' || attr(element, 'customWidth') === '1')
        fixed.set(column, Number(attr(element, 'width') ?? 16));
    }
  const { widths, heights, formats, freeze, blanks, names, printWidth } = draftLayout(
    parsed.cells,
    calculated,
    fixed,
    (cell) => tables.some((area) => inInputArea(cell, area))
  );
  const encoder = new TextEncoder();
  const patches: { start: number; end: number; bytes: Uint8Array }[] = [];
  const patch = (element: XmlElement, changes: Record<string, string>, remove: string[] = []) =>
    patches.push({
      start: element.start,
      end: element.openEnd,
      bytes: encoder.encode(openMarkupWithout(element, remove, changes))
    });
  const defaults = child(root, 'sheetFormatPr');
  if (attr(defaults ?? root, 'defaultColWidth') === '16') {
    const columns = ranges.map(({ min, max, element }) => ({
      min,
      xml: columnMarkup(
        element,
        min === max && widths.has(min) && !fixed.has(min) ? { width: String(widths.get(min)) } : {}
      )
    }));
    for (const [column, width] of widths)
      if (!existing.has(column))
        columns.push({
          min: column,
          xml: `<col min="${column}" max="${column}" width="${width}" bestFit="1"/>`
        });
    if (columns.length)
      patches.push({
        start: container?.start ?? data.start,
        end: container?.end ?? data.start,
        bytes: encoder.encode(
          '<cols>' +
            columns
              .sort((a, b) => a.min - b.min)
              .map((item) => item.xml)
              .join('') +
            '</cols>'
        )
      });
  }
  let printHeight = parsed.rowCount * 23;
  for (const row of directChildren(data, SHEET, 'row')) {
    const index = Number(attr(row, 'r'));
    const height = heights.get(index);
    printHeight += (attr(row, 'customHeight') ? Number(attr(row, 'ht')) : (height ?? 23)) - 23;
    if (height && !attr(row, 'customHeight') && attr(defaults ?? root, 'defaultRowHeight') === '23')
      patch(row, { ht: String(height), ...(height > 23 ? { customHeight: '1' } : {}) });
    for (const cell of directChildren(row, SHEET, 'c')) {
      const ref = attr(cell, 'r') ?? '';
      let style = formats.get(ref);
      if (
        !tables.length &&
        style === undefined &&
        !attr(cell, 's') &&
        names.has(cellPosition(ref)?.column ?? 0)
      )
        style = blanks.get(index);
      if (style === 0) patch(cell, {}, ['s']);
      else if (style !== undefined) patch(cell, { s: String(style) });
    }
  }
  const setup = child(root, 'pageSetup');
  // Excel defaults fitToWidth to one. User page-fit commands always set it explicitly.
  if (setup && parsed.pageFit && !attr(setup, 'fitToWidth') && names.size) {
    const orientation = parsed.pageOrientation ?? (printWidth <= 110 ? 'portrait' : 'landscape');
    const compact = parsed.rowCount <= 26 && printHeight < (orientation === 'portrait' ? 780 : 595);
    patch(setup, { orientation, fitToHeight: compact ? '1' : '0' });
  }
  const styled = applyBytePatches(source, patches);
  return freeze &&
    !parsed.frozenRows &&
    !parsed.frozenColumns &&
    !commands.some((cmd) => cmd.type === 'freezePanes')
    ? patchFrozenPanes(styled, freeze, widths.size >= 8 ? 1 : 0)
    : styled;
}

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
        'reorderRangeRows',
        'setColumnWidth',
        'setDefaultColumnWidth',
        'setPageOrientation',
        'setPaperSize',
        'setPageMargins',
        'setPageMarginsHeaderFooter',
        'setPrintOptions',
        'setPageScale',
        'setPageBlackAndWhite',
        'setPageCopies',
        'setPageDraft',
        'setPageCellComments',
        'setPageErrors',
        'setHeaderFooterOddEven',
        'setHeaderFooterFirstPage',
        'setHeaderFooterScaleWithDoc',
        'setHeaderFooterAlignWithMargins',
        'setSheetAutoPageBreaks',
        'setOutlineSummaryBelow',
        'setOutlineSummaryRight',
        'setSheetPageBreakZoom',
        'setSheetPageLayoutZoom',
        'setSheetNormalZoom',
        'setSheetRuler',
        'setSheetZoomToFit',
        'setSheetWhitespace',
        'setSheetViewMode',
        'setSheetOutlineSymbols',
        'setSheetRightToLeft',
        'setShowFormulas',
        'setSheetHeaders',
        'setShowZeros',
        'setSheetZoom',
        'setSheetGridlines',
        'setFirstPageNumber',
        'setPageOrder',
        'setPageFit',
        'setColumnPageBreak',
        'setRowPageBreak',
        'setPrintHeaderFooter',
        'setColumnHidden',
        'setRowHidden',
        'setRowHeight',
        'insertRows',
        'insertColumns',
        'insertCells',
        'deleteRows',
        'deleteColumns',
        'setDefaultRowHeight',
        'setSheetZeroHeight',
        'setRowOutline',
        'setColumnOutline',
        'mergeCells',
        'unmergeCells',
        'setAutoFilter',
        'setFilterColumn',
        'setHyperlink',
        'setPrintTitles',
        'setPrintArea',
        'setDataValidation',
        'setConditionalFormat',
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
        'setSheetTabColor',
        'setDefinedName',
        'deleteDefinedName',
        'setCalcMode'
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
    const printTitles = printTitleViews(archive);
    const printAreas = printAreaViews(archive);
    for (const [sheetIndex, entry] of catalog.entries()) {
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
      const linked = linkedSheetParts(archive, entry);
      // A pivot-only sheet (it owns placeable pivots, no external links or
      // calculation chain) no longer locks the whole sheet: its pivot output
      // region stays read-only, but the surrounding cells are editable. Every
      // other sheet of a pivot workbook stays locked, matching the write guard,
      // which is judged workbook-wide: editing a source sheet would desync the
      // pivot cache. External links and the calculation chain lock every sheet.
      const hasExternalLinks = archive.names().some((name) => name.startsWith('xl/externalLinks/'));
      const hasCalcChain = archive.has('xl/calcChain.xml');
      const hasPivotParts = archive.names().some((name) => name.startsWith('xl/pivot'));
      // A pivot we can place (its output `ref` parses) is what makes the
      // partial-editability split meaningful; an unplaceable pivot keeps the lock.
      const pivotOnly =
        editablePivotOutputs(archive, entry, linked.pivots) && !hasExternalLinks && !hasCalcChain;
      const blocksCells =
        safety.protected ||
        parsed.protected ||
        hasCalcChain ||
        hasExternalLinks ||
        (hasPivotParts && !pivotOnly);
      view['editable'] = !blocksCells;
      if (blocksCells)
        view['readOnlyCode'] = parsed.protected
          ? 'protected_worksheet'
          : safety.protected
            ? 'protected_workbook'
            : 'structured_workbook';
      if (linked.pivots.length > 0) {
        view['pivots'] = linked.pivots.map(({ part: _part, ...rest }) => rest);
        if (pivotOnly) {
          const ranges = linked.pivots.map((pivot) => pivot.ref).filter(Boolean);
          if (ranges.length) view['pivotRanges'] = ranges;
          view['pivotReadOnly'] = true;
        }
      }
      if (blocksCells)
        // A pivot table, calculation chain or external link makes the engine
        // read-only; name the actual cause so the client explains why instead
        // of the bare "structured workbook".
        view['readOnlyReason'] = parsed.protected
          ? '此工作表受保护，暂为只读。'
          : safety.protected
            ? '此工作簿受保护，暂为只读。'
            : linked.pivots.length > 0
              ? '此工作表含数据透视表，暂为只读。'
              : '此工作簿含数据透视表、外部链接或计算链，暂为只读。';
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
            ...(cell.hyperlink ? { hyperlink: cell.hyperlink } : {}),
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
          if (parsed.filterColumns?.length) {
            const filtered = filterHiddenRows(parsed);
            if (filtered.length) {
              const merged = new Set<number>(
                Array.isArray(view['hiddenRows']) ? (view['hiddenRows'] as number[]) : []
              );
              for (const row of filtered) merged.add(row);
              view['hiddenRows'] = [...merged].sort((a, b) => a - b);
            }
            view['filterColumns'] = parsed.filterColumns;
          }
          view['mergedCells'] = parsed.mergedCells;
          view['frozenRows'] = parsed.frozenRows;
          view['frozenColumns'] = parsed.frozenColumns;
          if (parsed.pageOrientation) view['pageOrientation'] = parsed.pageOrientation;
          if (parsed.paperSize) view['paperSize'] = parsed.paperSize;
          if (parsed.pageMargins) view['pageMargins'] = parsed.pageMargins;
          if (parsed.printOptions) view['printOptions'] = parsed.printOptions;
          if (parsed.pageScale) view['pageScale'] = parsed.pageScale;
          if (parsed.printBlackAndWhite !== undefined)
            view['printBlackAndWhite'] = parsed.printBlackAndWhite;
          if (parsed.printCopies) view['printCopies'] = parsed.printCopies;
          if (parsed.printDraft !== undefined) view['printDraft'] = parsed.printDraft;
          if (parsed.printCellComments) view['printCellComments'] = parsed.printCellComments;
          if (parsed.printErrors) view['printErrors'] = parsed.printErrors;
          if (parsed.printDifferentOddEven !== undefined)
            view['printDifferentOddEven'] = parsed.printDifferentOddEven;
          if (parsed.pageBreakZoom) view['pageBreakZoom'] = parsed.pageBreakZoom;
          if (parsed.zoomScalePageLayoutView)
            view['zoomScalePageLayoutView'] = parsed.zoomScalePageLayoutView;
          if (parsed.zoomScaleNormalView) view['zoomScaleNormalView'] = parsed.zoomScaleNormalView;
          if (parsed.showRuler !== undefined) view['showRuler'] = parsed.showRuler;
          if (parsed.zoomToFit !== undefined) view['zoomToFit'] = parsed.zoomToFit;
          if (parsed.hideWhitespace !== undefined) view['hideWhitespace'] = parsed.hideWhitespace;
          if (parsed.viewMode) view['viewMode'] = parsed.viewMode;
          if (parsed.outlineSymbols !== undefined) view['outlineSymbols'] = parsed.outlineSymbols;
          if (parsed.rightToLeft !== undefined) view['rightToLeft'] = parsed.rightToLeft;
          if (parsed.showFormulas !== undefined) view['showFormulas'] = parsed.showFormulas;
          if (parsed.showRowColHeaders !== undefined)
            view['showRowColHeaders'] = parsed.showRowColHeaders;
          if (parsed.showZeros !== undefined) view['showZeros'] = parsed.showZeros;
          if (parsed.zoomScale) view['zoomScale'] = parsed.zoomScale;
          if (parsed.showGridLines !== undefined) view['showGridLines'] = parsed.showGridLines;
          if (parsed.firstPageNumber) view['firstPageNumber'] = parsed.firstPageNumber;
          if (parsed.pageOrder) view['pageOrder'] = parsed.pageOrder;
          if (parsed.pageFit) view['pageFit'] = parsed.pageFit;
          if (parsed.columnPageBreaks?.length) view['columnPageBreaks'] = parsed.columnPageBreaks;
          if (parsed.rowPageBreaks?.length) view['rowPageBreaks'] = parsed.rowPageBreaks;
          if (parsed.printHeaderFooter) view['printHeaderFooter'] = parsed.printHeaderFooter;
          if (parsed.printDifferentFirst !== undefined)
            view['printDifferentFirst'] = parsed.printDifferentFirst;
          if (parsed.printHeaderScalesWithDoc !== undefined)
            view['printHeaderScalesWithDoc'] = parsed.printHeaderScalesWithDoc;
          if (parsed.printHeaderAlignWithMargins !== undefined)
            view['printHeaderAlignWithMargins'] = parsed.printHeaderAlignWithMargins;
          if (parsed.autoPageBreaks !== undefined) view['autoPageBreaks'] = parsed.autoPageBreaks;
          if (parsed.outlineSummaryBelow !== undefined)
            view['outlineSummaryBelow'] = parsed.outlineSummaryBelow;
          if (parsed.outlineSummaryRight !== undefined)
            view['outlineSummaryRight'] = parsed.outlineSummaryRight;
          const titles = printTitles.get(sheetIndex);
          if (titles) view['printTitles'] = titles;
          const printArea = printAreas.get(sheetIndex);
          if (printArea) view['printArea'] = printArea;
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
    // pivots and external links too, so only protection blocks it. Duplicate
    // still needs those objects' lifecycle and stays locked.
    const structure = {
      structureSafe: !protectedWorkbook && !safety.packageConstraint
    };
    // Rename capability is per sheet and independent from delete. Protection
    // (workbook-level or on any sheet) blocks every tab; an object the engine
    // cannot maintain — a legacy VML control, a query table source — blocks
    // only the tabs it actually references. Both report a reason the sheet menu
    // can show instead of failing after the click.
    const renameProtected = protectedWorkbook || safety.protected;
    // One scan serves both capabilities: the rename reasons name the part,
    // the delete plan keeps the per-part set so the objects a sheet takes
    // with it stop counting as unsupported references.
    const deleteContext = sheetDeleteContext(archive, catalog);
    const unsupportedReferences = new Map<string, string>();
    for (const [sheet, parts] of deleteContext.unsupportedParts) {
      const part = parts.values().next();
      if (part.done !== true) unsupportedReferences.set(sheet, renameUnsupportedReason(part.value));
    }
    for (const view of sheets) {
      const entry = catalog.find((sheet) => sheet.id === view['sheetId']);
      const reason = renameProtected
        ? '工作簿受保护，不能重命名工作表'
        : entry
          ? unsupportedReferences.get(entry.name)
          : undefined;
      if (reason === undefined) continue;
      view['renameBlocked'] = true;
      view['renameReason'] = reason;
    }
    const renameBlocked = renameProtected || unsupportedReferences.size > 0;
    // Delete capability is per sheet as well, and independent from rename:
    // the objects the sheet owns now leave with it once their shared users
    // are sorted out, and what cannot be maintained - a surviving chart that
    // names the sheet, a pivot cache source, an unmaintained part - states
    // its exact blocker instead of locking the whole workbook.
    for (const [index, view] of sheets.entries()) {
      const plan = sheetDeletionPlan(archive, catalog, index, deleteContext, protectedWorkbook);
      if (plan.blocker) {
        view['deleteBlocked'] = true;
        view['deleteReason'] = SHEET_DELETE_BLOCKERS[plan.blocker.code].reason(plan.blocker.detail);
      }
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
              sheetStructureReason: '当前文件受保护或含图表、透视表、外部链接，不能安全复制工作表',
              sheetStructureConstraint: protectedWorkbook
                ? 'protected_workbook'
                : 'external_or_structured_references'
            }
          : {}),
        definedNames: definedNameViews(archive),
        cellStyles: namedCellStyles(archive),
        calcMode: workbookCalcMode(archive),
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

  create(title: string, theme = '', variant = '', sheetDraft?: string): XlsxResult {
    const draft = !theme && sheetDraft && /^[a-f0-9]{64}$/.test(sheetDraft) ? sheetDraft : '';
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
        `<dc:title>${escapeXmlText(name)}</dc:title>` +
        (draft ? `<dc:identifier>${draft}</dc:identifier>` : '') +
        '</cp:coreProperties>',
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
    if (draft) {
      parts['xl/worksheets/sheet1.xml'] = draftWorksheet(escapeXmlText(name));
      parts['xl/styles.xml'] = draftStyles;
    }
    let document = zipFromParts(
      Object.fromEntries(Object.entries(parts).map(([part, xml]) => [part, encoder.encode(xml)]))
    );
    if (draft) document = attachXlsxTheme(document, encoder.encode(draftTheme));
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

  apply(content: Uint8Array, rawCommands: unknown, sheetDraft?: string): XlsxResult {
    const commands = parseCellEdits(rawCommands);
    const sheetDeletionCascade: SheetDeletionCascadeEntry[] = [];
    const initial = sheetDraft ? new OoxmlPackage(content) : undefined;
    const draft =
      initial?.has('docProps/core.xml') &&
      new TextDecoder()
        .decode(initial.part('docProps/core.xml'))
        .includes(`<dc:identifier>${sheetDraft}</dc:identifier>`);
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
      if (command.type === 'setDefinedName' || command.type === 'deleteDefinedName') {
        // Defined names are workbook-global; a protected workbook blocks the edit
        // the same way it blocks every other structural change.
        if (workbookSafety(archive).protected)
          throw new OfficeError('operationUnsupported', 'Workbook is protected and read-only.');
        const workbook =
          command.type === 'setDefinedName'
            ? patchDefinedName(archive.part('xl/workbook.xml'), command.name, command.refersTo)
            : patchDeleteDefinedName(archive.part('xl/workbook.xml'), command.name);
        updated = archive.replace('xl/workbook.xml', workbook);
        continue;
      }
      if (command.type === 'setCalcMode') {
        // Calculation mode is workbook-global and touches only calcPr, so a
        // protected workbook is the only blocker.
        if (workbookSafety(archive).protected)
          throw new OfficeError('operationUnsupported', 'Workbook is protected and read-only.');
        // Ask Excel to refresh cached results on open so a switch to manual
        // never leaves stale values behind.
        updated = archive.replace(
          'xl/workbook.xml',
          patchWorkbookCalcMode(archive.part('xl/workbook.xml'), command.mode, true)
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
        // the rename rewrites their formulas and source attributes too. Delete
        // is a per-sheet decision (#378): only the objects the sheet owns and
        // the charts or pivot caches that name it block it, each with its own
        // reason. Duplicate keeps the whole-workbook lock, its object
        // lifecycle is not modelled yet.
        if (command.type === 'duplicateSheet' && !safety.structureSafe)
          throw new OfficeError(
            'operationUnsupported',
            'Workbook has charts, tables, pivot caches, or external links.'
          );
        if (command.type === 'deleteSheet') {
          const index = catalog.findIndex((sheet) => sheet.id === command.sheetId);
          if (index < 0) throw new OfficeError('targetMissing', 'Worksheet not found.');
          const entry = catalog[index]!;
          const context = sheetDeleteContext(archive, catalog);
          const plan = sheetDeletionPlan(archive, catalog, index, context, safety.protected);
          if (plan.blocker)
            throw new OfficeError(
              'operationUnsupported',
              SHEET_DELETE_BLOCKERS[plan.blocker.code].message(plan.blocker.detail)
            );
          for (const removedCascade of plan.cascadeEntries)
            sheetDeletionCascade.push(removedCascade);
          const workbook = deleteWorkbookSheet(archive.part('xl/workbook.xml'), index, entry);
          // References to the deleted sheet become #REF! and 3D spans shrink
          // toward the surviving neighbour, exactly like Excel does;
          // fullCalcOnLoad refreshes the cached values on the next open, and
          // the stale calculation chain is dropped for Excel to rebuild.
          const dropDeleted = deletedSheetResolver(
            catalog.map((sheet) => sheet.name),
            index
          );
          const removals = new Set(plan.removals);
          const dropCalcChain = archive.has('xl/calcChain.xml');
          // A cache definition whose last pivot table leaves with this sheet is
          // recycled as a whole: the definition, its records and both `.rels`,
          // plus the workbook `<pivotCache>` registration and the workbook
          // relationship that name it. A definition another pivot table still
          // uses never reaches here - the plan refuses instead (#378).
          const recycledRegistrations = plan.recycledPivotCaches.map((definition) => ({
            definition,
            registrations: workbookPivotCacheRegistrations(archive, definition)
          }));
          const recycledIds = new Set(
            recycledRegistrations.flatMap(({ registrations }) =>
              registrations.map((registration) => registration.relationshipId)
            )
          );
          for (const { definition } of recycledRegistrations)
            for (const part of pivotCacheClosure(archive, definition)) removals.add(part);
          // The worksheet relationship is mandatory, the calc chain one is
          // only there while the part is; every object the sheet owns leaves
          // with its part, its own relationships and its content-type
          // override, so the package never carries a dangling target.
          let types = deleteWorksheetContentType(archive.part('[Content_Types].xml'), entry.part);
          for (const part of removals)
            if (part !== entry.part) types = removeOptionalContentTypeOverride(types, part);
          if (dropCalcChain) types = removeOptionalContentTypeOverride(types, 'xl/calcChain.xml');
          let workbookRelationships = removeOptionalWorkbookRelationship(
            deleteWorkbookRelationship(
              archive.part('xl/_rels/workbook.xml.rels'),
              workbook.relationshipId
            ),
            'xl/calcChain.xml'
          );
          for (const { definition } of recycledRegistrations)
            workbookRelationships = removeOptionalWorkbookRelationship(
              workbookRelationships,
              definition
            );
          // The connections part leaves its workbook relationship behind when
          // the last connection died with this sheet's query tables (#378).
          if (removals.has('xl/connections.xml'))
            workbookRelationships = removeOptionalWorkbookRelationship(
              workbookRelationships,
              'xl/connections.xml'
            );
          // A slicer or timeline cache leaves its workbook relationship
          // behind once the last shape that named it died with the sheet.
          for (const part of removals)
            if (part.startsWith('xl/slicerCaches/') || part.startsWith('xl/timelineCaches/'))
              workbookRelationships = removeOptionalWorkbookRelationship(
                workbookRelationships,
                part
              );
          const replacements: Record<string, Uint8Array> = {
            'xl/workbook.xml': removeWorkbookExtensionCaches(
              removeWorkbookPivotCaches(
                requestWorkbookRecalculation(workbook.document),
                recycledIds
              ),
              new Set(plan.recycledExtensionCacheRelIds)
            ),
            'xl/_rels/workbook.xml.rels': workbookRelationships,
            '[Content_Types].xml': types,
            ...(plan.recycledConnectionIds.length > 0 && !removals.has('xl/connections.xml')
              ? {
                  'xl/connections.xml': removeWorkbookConnections(
                    archive.part('xl/connections.xml'),
                    new Set(plan.recycledConnectionIds)
                  )
                }
              : {}),
            ...deleteReferenceReplacements(
              archive,
              catalog,
              entry,
              context.dependent,
              dropDeleted,
              removals
            )
          };
          // The slicer cascade drops entries from `.rels` files and anchors
          // from drawings that survive, so its patches layer on top of the
          // reference rewrites instead of racing them for the same part.
          const cascadePart = (part: string): Uint8Array =>
            replacements[part] ?? archive.part(part);
          for (const [part, ids] of Object.entries(plan.shapeRelationshipDrops))
            replacements[part] = removeRelationshipEntries(cascadePart(part), new Set(ids));
          for (const [part, ids] of Object.entries(plan.shapeAnchorDrops))
            replacements[part] = removeDrawingAnchors(cascadePart(part), new Set(ids));
          for (const part of removals)
            if (part.startsWith('xl/slicerCaches/') || part.startsWith('xl/timelineCaches/'))
              workbookRelationships = removeOptionalWorkbookRelationship(
                workbookRelationships,
                part
              );
          replacements['xl/_rels/workbook.xml.rels'] = workbookRelationships;
          const rewritten = archive.replaceParts(replacements);
          const removed = new OoxmlPackage(rewritten);
          updated = removed.removeParts(
            dropCalcChain ? [...removals, 'xl/calcChain.xml'] : [...removals]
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
            draft
              ? draftWorksheet()
              : `<worksheet xmlns="${SHEET}"><sheetFormatPr defaultColWidth="8.54" defaultRowHeight="16.8" customHeight="1"/><sheetData/></worksheet>`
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
          const dependent = renameDependentParts(archive);
          // A dependency the engine cannot maintain refuses only the sheets it
          // actually references, and it refuses before a single part is
          // written, so a partial rename can never reach the file.
          const blocked = renameUnsupportedReferences(archive, catalog, dependent).get(previous);
          if (blocked) throw new OfficeError('operationUnsupported', blocked);
          // Every formula and defined name that addresses the sheet follows the
          // rename; cached values stay valid because no cell moves. Charts,
          // tables and pivot caches follow through their own formulas and
          // source attributes, discovered by relationship so object identity,
          // parts and relationships all stay put.
          const matchRenamed = (referenced: string): string | undefined =>
            referenced.toLocaleLowerCase('en-US') === previous.toLocaleLowerCase('en-US')
              ? command.name
              : undefined;
          const replacements = renameReferenceReplacements(
            archive,
            catalog,
            dependent,
            matchRenamed
          );
          replacements['xl/workbook.xml'] = renameWorkbookSheet(
            archive.part('xl/workbook.xml'),
            index,
            previous,
            command.name
          );
          updated = archive.replaceParts(replacements);
        }
        continue;
      }
      const entry = catalog.find((sheet) => sheet.id === command.sheetId);
      if (!entry) throw new OfficeError('targetMissing', 'Worksheet not found.');
      const safety = workbookSafety(archive);
      const hasExternalLinks = archive.names().some((name) => name.startsWith('xl/externalLinks/'));
      const hasCalcChain = archive.has('xl/calcChain.xml');
      const hasPivotParts = archive.names().some((name) => name.startsWith('xl/pivot'));
      // A pivot-only sheet (its own placeable pivots, no external links or
      // calculation chain) is editable outside its pivot output; the pivot cells
      // themselves stay read-only (checked per command below). A pivot part the
      // engine cannot place - or an external link or calc chain - keeps the lock.
      const sheetPivots = linkedSheetParts(archive, entry).pivots;
      const placeablePivots = sheetPivots.filter((pivot) => pivot.ref && rangeBounds(pivot.ref));
      const pivotOnly =
        editablePivotOutputs(archive, entry, sheetPivots) && !hasExternalLinks && !hasCalcChain;
      const tableOrChartOnly = safety.packageConstraint && !hasExternalLinks && !hasPivotParts;
      const tableEdit =
        command.type === 'setTableCell' ||
        command.type === 'setCellFormula' ||
        command.type === 'reorderRangeRows' ||
        command.type === 'setRangeValues' ||
        command.type === 'setCellStyle' ||
        command.type === 'setRangeStyle' ||
        command.type === 'setColumnWidth' ||
        command.type === 'setDefaultColumnWidth' ||
        command.type === 'setPageOrientation' ||
        command.type === 'setPaperSize' ||
        command.type === 'setPageMargins' ||
        command.type === 'setPageMarginsHeaderFooter' ||
        command.type === 'setPrintOptions' ||
        command.type === 'setPageScale' ||
        command.type === 'setPageBlackAndWhite' ||
        command.type === 'setPageCopies' ||
        command.type === 'setPageDraft' ||
        command.type === 'setPageCellComments' ||
        command.type === 'setPageErrors' ||
        command.type === 'setHeaderFooterOddEven' ||
        command.type === 'setSheetPageBreakZoom' ||
        command.type === 'setSheetPageLayoutZoom' ||
        command.type === 'setSheetNormalZoom' ||
        command.type === 'setSheetRuler' ||
        command.type === 'setSheetZoomToFit' ||
        command.type === 'setSheetWhitespace' ||
        command.type === 'setSheetViewMode' ||
        command.type === 'setSheetOutlineSymbols' ||
        command.type === 'setSheetRightToLeft' ||
        command.type === 'setShowFormulas' ||
        command.type === 'setColumnPageBreak' ||
        command.type === 'setRowPageBreak' ||
        command.type === 'setPrintHeaderFooter' ||
        command.type === 'setHeaderFooterFirstPage' ||
        command.type === 'setHeaderFooterScaleWithDoc' ||
        command.type === 'setHeaderFooterAlignWithMargins' ||
        command.type === 'setSheetAutoPageBreaks' ||
        command.type === 'setOutlineSummaryBelow' ||
        command.type === 'setOutlineSummaryRight' ||
        command.type === 'setColumnHidden' ||
        command.type === 'setRowHidden' ||
        command.type === 'setRowHeight' ||
        command.type === 'setDefaultRowHeight' ||
        command.type === 'setSheetZeroHeight' ||
        command.type === 'setRowOutline' ||
        command.type === 'setColumnOutline' ||
        command.type === 'setDataValidation' ||
        command.type === 'setConditionalFormat' ||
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
        (command.type === 'setAutoFilter' || command.type === 'setFilterColumn') &&
        tableOrChartOnly &&
        !archive.names().some((name) => name.startsWith('xl/tables/'));
      if (
        safety.protected ||
        hasCalcChain ||
        (safety.packageConstraint &&
          !(tableOrChartOnly && tableEdit) &&
          !pivotOnly &&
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
      if (pivotOnly) refusePivotWrite(placeablePivots, command);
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
        if (draft) recalculate = true;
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
      } else if (command.type === 'setFilterColumn') {
        const sheet = patchFilterColumn(archive.part(entry.part), command.colId, command.values);
        updated = archive.replaceParts({ [entry.part]: sheet });
        continue;
      } else if (command.type === 'setHyperlink') {
        updated = placeSheetHyperlink(archive, entry, command);
        continue;
      } else if (command.type === 'setPrintTitles') {
        updated = archive.replaceParts({
          'xl/workbook.xml': patchPrintTitles(
            archive.part('xl/workbook.xml'),
            catalog.findIndex((item) => item.id === entry.id),
            entry.name,
            {
              ...(command.rows !== undefined ? { rows: command.rows } : {}),
              ...(command.columns !== undefined ? { columns: command.columns } : {})
            }
          )
        });
        continue;
      } else if (command.type === 'setPrintArea') {
        const bounds = rangeBounds(command.range);
        updated = archive.replaceParts({
          'xl/workbook.xml': patchPrintArea(
            archive.part('xl/workbook.xml'),
            catalog.findIndex((item) => item.id === entry.id),
            entry.name,
            bounds
          )
        });
        continue;
      } else if (command.type === 'setDataValidation') {
        const bounds = rangeBounds(command.range)!;
        const rule =
          command.operator !== undefined
            ? {
                operator: command.operator,
                value1: command.value1!,
                ...(command.value2 !== undefined ? { value2: command.value2 } : {})
              }
            : undefined;
        updated = archive.replaceParts({
          [entry.part]: patchDataValidation(
            archive.part(entry.part),
            bounds,
            command.kind,
            command.values ?? [],
            rule,
            command.source ?? ''
          )
        });
        continue;
      } else if (command.type === 'setConditionalFormat') {
        const bounds = rangeBounds(command.range)!;
        const patched = patchConditionalFormat(
          archive.part(entry.part),
          archive.part('xl/styles.xml'),
          bounds,
          command.rule
        );
        updated = archive.replaceParts({
          [entry.part]: patched.sheet,
          'xl/styles.xml': patched.styles
        });
        continue;
      } else if (command.type === 'setRangeValues' || command.type === 'reorderRangeRows') {
        recalculate = true;
        const bounds = rangeBounds(command.range)!;
        const cells: Array<{ row: number; column: number }> = [];
        for (let row = bounds.top; row <= bounds.bottom; row += 1)
          for (let column = bounds.left; column <= bounds.right; column += 1)
            cells.push({ row, column });
        refuseOutsideInput(archive.part('xl/workbook.xml'), entry.name, cells);
        replacement = patchRangeValues(
          archive.part(entry.part),
          typedCommand(archive, parsed, command),
          parsed
        );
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
      } else if (command.type === 'setDefaultColumnWidth') {
        replacement = patchDefaultColumnWidth(archive.part(entry.part), command.width);
      } else if (command.type === 'setPageOrientation') {
        replacement = patchPageOrientation(archive.part(entry.part), command.orientation);
      } else if (command.type === 'setPaperSize') {
        replacement = patchPaperSize(archive.part(entry.part), command.paperSize);
      } else if (command.type === 'setPageMargins') {
        replacement = patchPageMargins(archive.part(entry.part), command.preset);
      } else if (command.type === 'setPageMarginsHeaderFooter') {
        replacement = patchPageMarginsHeaderFooter(
          archive.part(entry.part),
          command.header,
          command.footer
        );
      } else if (command.type === 'setPrintOptions') {
        replacement = patchPrintOptions(archive.part(entry.part), command);
      } else if (command.type === 'setPageScale') {
        replacement = patchPageScale(archive.part(entry.part), command.scale);
      } else if (command.type === 'setPageBlackAndWhite') {
        replacement = patchPageBlackAndWhite(archive.part(entry.part), command.blackAndWhite);
      } else if (command.type === 'setPageCopies') {
        replacement = patchPageCopies(archive.part(entry.part), command.copies);
      } else if (command.type === 'setPageDraft') {
        replacement = patchPageDraft(archive.part(entry.part), command.draft);
      } else if (command.type === 'setPageCellComments') {
        replacement = patchPageCellComments(archive.part(entry.part), command.cellComments);
      } else if (command.type === 'setPageErrors') {
        replacement = patchPageErrors(archive.part(entry.part), command.errors);
      } else if (command.type === 'setHeaderFooterOddEven') {
        replacement = patchHeaderFooterOddEven(archive.part(entry.part), command.differentOddEven);
      } else if (command.type === 'setSheetPageBreakZoom') {
        replacement = patchSheetPageBreakZoom(archive.part(entry.part), command.zoom);
      } else if (command.type === 'setSheetPageLayoutZoom') {
        replacement = patchSheetPageLayoutZoom(archive.part(entry.part), command.zoomScale);
      } else if (command.type === 'setSheetNormalZoom') {
        replacement = patchSheetNormalZoom(archive.part(entry.part), command.zoomScale);
      } else if (command.type === 'setSheetRuler') {
        replacement = patchSheetRuler(archive.part(entry.part), command.show);
      } else if (command.type === 'setSheetZoomToFit') {
        replacement = patchSheetZoomToFit(archive.part(entry.part), command.fit);
      } else if (command.type === 'setSheetWhitespace') {
        replacement = patchSheetWhitespace(archive.part(entry.part), command.hide);
      } else if (command.type === 'setSheetViewMode') {
        replacement = patchSheetViewMode(archive.part(entry.part), command.mode);
      } else if (command.type === 'setSheetOutlineSymbols') {
        replacement = patchSheetOutlineSymbols(archive.part(entry.part), command.show);
      } else if (command.type === 'setSheetRightToLeft') {
        replacement = patchSheetRightToLeft(archive.part(entry.part), command.rightToLeft);
      } else if (command.type === 'setShowFormulas') {
        replacement = patchShowFormulas(archive.part(entry.part), command.show);
      } else if (command.type === 'setSheetHeaders') {
        replacement = patchSheetHeaders(archive.part(entry.part), command.show);
      } else if (command.type === 'setShowZeros') {
        replacement = patchShowZeros(archive.part(entry.part), command.show);
      } else if (command.type === 'setSheetZoom') {
        replacement = patchSheetZoom(archive.part(entry.part), command.zoomScale);
      } else if (command.type === 'setSheetGridlines') {
        replacement = patchSheetGridlines(archive.part(entry.part), command.show);
      } else if (command.type === 'setFirstPageNumber') {
        replacement = patchFirstPageNumber(archive.part(entry.part), command.firstPageNumber);
      } else if (command.type === 'setPageOrder') {
        replacement = patchPageOrder(archive.part(entry.part), command.order);
      } else if (command.type === 'setPageFit') {
        replacement = patchPageFit(archive.part(entry.part), command.width, command.height);
      } else if (command.type === 'setColumnPageBreak') {
        replacement = patchColumnPageBreak(
          archive.part(entry.part),
          command.columns,
          command.enabled
        );
      } else if (command.type === 'setRowPageBreak') {
        replacement = patchRowPageBreak(archive.part(entry.part), command.rows, command.enabled);
      } else if (command.type === 'setPrintHeaderFooter') {
        replacement = patchPrintHeaderFooter(archive.part(entry.part), command);
      } else if (command.type === 'setHeaderFooterFirstPage') {
        replacement = patchHeaderFooterFirstPage(archive.part(entry.part), command.differentFirst);
      } else if (command.type === 'setHeaderFooterScaleWithDoc') {
        replacement = patchHeaderFooterScaleWithDoc(archive.part(entry.part), command.scaleWithDoc);
      } else if (command.type === 'setHeaderFooterAlignWithMargins') {
        replacement = patchHeaderFooterAlignWithMargins(
          archive.part(entry.part),
          command.alignWithMargins
        );
      } else if (command.type === 'setSheetAutoPageBreaks') {
        replacement = patchSheetAutoPageBreaks(archive.part(entry.part), command.autoPageBreaks);
      } else if (command.type === 'setOutlineSummaryBelow') {
        replacement = patchOutlineSummaryBelow(archive.part(entry.part), command.summaryBelow);
      } else if (command.type === 'setOutlineSummaryRight') {
        replacement = patchOutlineSummaryRight(archive.part(entry.part), command.summaryRight);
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
      } else if (command.type === 'setDefaultRowHeight') {
        replacement = patchDefaultRowHeight(archive.part(entry.part), command.height);
      } else if (command.type === 'setSheetZeroHeight') {
        replacement = patchSheetZeroHeight(archive.part(entry.part), command.zeroHeight);
      } else if (command.type === 'setRowOutline') {
        replacement = patchOutlineSummary(
          patchRowOutline(archive.part(entry.part), rowBounds(command.row)!, command.level),
          'row',
          command.level
        );
      } else if (command.type === 'setColumnOutline') {
        replacement = patchOutlineSummary(
          patchColumnOutline(
            archive.part(entry.part),
            columnBounds(command.column)!,
            command.level
          ),
          'column',
          command.level
        );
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
        replacement = patchSheetCell(
          archive.part(entry.part),
          typedCommand(archive, parsed, command)
        );
      } else if (command.type === 'insertRows') {
        const at = command.atRow;
        const count = command.count;
        if (at <= parsed.rowCount && parsed.rowCount + count > 1_048_576)
          throw new OfficeError('operationInvalid', '插入行超出工作表边界，原文件未修改。');
        refuseInsertFormulas(parsed, '行');
        if (safety.namedReferences)
          throw new OfficeError(
            'operationUnsupported',
            '工作簿含有命名区域或打印区域，插入行未改写这些引用，原文件未修改。'
          );
        assertDocumentResources((parsed.cells.length + parsed.rowCount + 1) * 128, 'Excel 插入行');
        const sheet = patchInsertRows(archive.part(entry.part), at, count);
        // Keep the auto filter's _FilterDatabase name in step with its shifted
        // range; a straddling filter grows its bottom edge just like the sheet.
        const filterBounds = parsed.autoFilter ? rangeBounds(parsed.autoFilter) : null;
        if (filterBounds) {
          const newTop = filterBounds.top >= at ? filterBounds.top + count : filterBounds.top;
          const newBottom =
            filterBounds.bottom >= at ? filterBounds.bottom + count : filterBounds.bottom;
          const workbook = patchFilterName(
            archive.part('xl/workbook.xml'),
            catalog.findIndex((item) => item.id === entry.id),
            entry.name,
            { ...filterBounds, top: newTop, bottom: newBottom },
            true
          );
          updated = archive.replaceParts({ [entry.part]: sheet, 'xl/workbook.xml': workbook });
        } else updated = archive.replace(entry.part, sheet);
        continue;
      } else if (command.type === 'insertColumns') {
        const at = command.atCol;
        const count = command.count;
        if (at <= parsed.columnCount && parsed.columnCount + count > 16_384)
          throw new OfficeError('operationInvalid', '插入列超出工作表边界，原文件未修改。');
        refuseInsertFormulas(parsed, '列');
        if (safety.namedReferences)
          throw new OfficeError(
            'operationUnsupported',
            '工作簿含有命名区域或打印区域，插入列未改写这些引用，原文件未修改。'
          );
        assertDocumentResources(
          (parsed.cells.length + parsed.columnCount + 1) * 128,
          'Excel 插入列'
        );
        const sheet = patchInsertColumns(archive.part(entry.part), at, count);
        // Keep the auto filter's _FilterDatabase name in step with its shifted
        // range; a straddling filter grows its right edge just like the sheet.
        const filterBounds = parsed.autoFilter ? rangeBounds(parsed.autoFilter) : null;
        if (filterBounds) {
          const newLeft = filterBounds.left >= at ? filterBounds.left + count : filterBounds.left;
          const newRight =
            filterBounds.right >= at ? filterBounds.right + count : filterBounds.right;
          const workbook = patchFilterName(
            archive.part('xl/workbook.xml'),
            catalog.findIndex((item) => item.id === entry.id),
            entry.name,
            { ...filterBounds, left: newLeft, right: newRight },
            true
          );
          updated = archive.replaceParts({ [entry.part]: sheet, 'xl/workbook.xml': workbook });
        } else updated = archive.replace(entry.part, sheet);
        continue;
      } else if (command.type === 'insertCells') {
        const bounds = rangeBounds(command.range)!;
        refuseInsertFormulas(parsed, '单元格');
        if (safety.namedReferences)
          throw new OfficeError(
            'operationUnsupported',
            '工作簿含有命名区域或打印区域，插入单元格未改写这些引用，原文件未修改。'
          );
        assertDocumentResources((parsed.cells.length + 1) * 128, 'Excel 插入单元格');
        const sheet = patchInsertCells(archive.part(entry.part), bounds, command.shift);
        // The auto filter's _FilterDatabase name follows its range; a filter that
        // sits wholly after the band moves, one before it stays. A straddler was
        // already refused inside patchInsertCells.
        const filterBounds = parsed.autoFilter ? rangeBounds(parsed.autoFilter) : null;
        if (filterBounds) {
          const count =
            command.shift === 'right'
              ? bounds.right - bounds.left + 1
              : bounds.bottom - bounds.top + 1;
          const at = command.shift === 'right' ? bounds.left : bounds.top;
          const moved = shiftBandBounds(
            filterBounds,
            at,
            count,
            command.shift === 'right' ? 'column' : 'row'
          );
          if (moved !== 'straddle') {
            const workbook = patchFilterName(
              archive.part('xl/workbook.xml'),
              catalog.findIndex((item) => item.id === entry.id),
              entry.name,
              moved,
              true
            );
            updated = archive.replaceParts({ [entry.part]: sheet, 'xl/workbook.xml': workbook });
            continue;
          }
        }
        updated = archive.replace(entry.part, sheet);
        continue;
      } else if (command.type === 'deleteRows' || command.type === 'deleteColumns') {
        const axis = command.type === 'deleteRows' ? 'row' : 'column';
        const at = command.type === 'deleteRows' ? command.atRow : command.atCol;
        const count = command.count;
        refuseInsertFormulas(parsed, axis === 'row' ? '行' : '列');
        if (safety.namedReferences)
          throw new OfficeError(
            'operationUnsupported',
            `工作簿含有命名区域或打印区域，删除${axis === 'row' ? '行' : '列'}未改写这些引用，原文件未修改。`
          );
        assertDocumentResources(
          (parsed.cells.length + parsed.rowCount + parsed.columnCount + 1) * 128,
          `Excel 删除${axis === 'row' ? '行' : '列'}`
        );
        const sheet =
          axis === 'row'
            ? patchDeleteRows(archive.part(entry.part), at, count)
            : patchDeleteColumns(archive.part(entry.part), at, count);
        // The auto filter's _FilterDatabase name follows its contracted range; a
        // filter swallowed by the deletion removes the name entirely.
        const filterRef = parsed.autoFilter;
        const shrunk = filterRef ? shrinkReference(filterRef, at, count, axis) : null;
        if (shrunk) {
          const bounds = shrunk.kind === 'keep' ? rangeBounds(shrunk.ref) : null;
          const workbook = patchFilterName(
            archive.part('xl/workbook.xml'),
            catalog.findIndex((item) => item.id === entry.id),
            entry.name,
            bounds ?? rangeBounds(filterRef!) ?? { left: 1, top: 1, right: 1, bottom: 1 },
            shrunk.kind === 'keep' && bounds !== null
          );
          updated = archive.replaceParts({ [entry.part]: sheet, 'xl/workbook.xml': workbook });
        } else updated = archive.replace(entry.part, sheet);
        continue;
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
        let refreshed = refreshFormulaCaches(source, calculated);
        if (draft) {
          const edits = commands.filter((cmd) => 'sheetId' in cmd && cmd.sheetId === sheet.id);
          if (
            edits.some((cmd) =>
              ['setRangeValues', 'setTableCell', 'setCellFormula', 'setTable'].includes(cmd.type)
            )
          )
            refreshed = layoutDraftSheet(
              refreshed,
              parsed,
              calculated,
              edits,
              worksheetTableRanges(archive, sheet.part)
                .map(rangeBounds)
                .filter((bounds) => bounds !== null)
            );
        }
        if (refreshed !== source) replacements[sheet.part] = refreshed;
        refreshedSheets.push({ name: sheet.name, parsed, calculated });
      }
      Object.assign(replacements, refreshExcelChartCaches(archive, refreshedSheets));
      updated = archive.replaceParts(replacements);
    }
    const result = this.inspect(updated);
    if (sheetDeletionCascade.length === 0) return result;
    return {
      ...result,
      metadata: {
        ...result.metadata,
        sheetDeletionCascade: sheetDeletionCascade.filter(
          (entry, index, all) =>
            all.findIndex(
              (other) =>
                other.sheet === entry.sheet &&
                other.kind === entry.kind &&
                other.name === entry.name
            ) === index
        )
      }
    };
  }

  compose(): never {
    throw new OfficeError('operationUnsupported', 'Spreadsheet composition is not mounted yet.');
  }
}

export {
  cellName,
  commandCellBounds,
  parseCellEdits,
  sharedStrings,
  sheetData,
  workbookSheets,
  workbookSafety
};
