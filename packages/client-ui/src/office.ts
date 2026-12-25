export type DocumentFormat = 'pptx' | 'docx' | 'xlsx' | 'pdf' | 'markdown' | 'text' | 'code';

export interface OfficeElement {
  elementId: string;
  kind: string;
  name: string;
  capability: string;
  text: string;
  /** External hyperlink target (http(s):// or mailto:), when the element has one. */
  hyperlink?: string;
  /** Picture crop as percent insets, when the image is cropped. */
  crop?: { left: number; top: number; right: number; bottom: number };
  /** Text column count (a:bodyPr@numCol), when the body flows into >1 column. */
  textColumns?: number;
  /** Text body direction (a:bodyPr@vert), when it is not the default horizontal. */
  textDirection?: 'vert' | 'vert270' | 'eaVert';
  paragraphs: {
    paragraphId: string;
    text: string;
    align?: 'left' | 'center' | 'right' | 'justify' | 'distribute';
    lineSpacing?: number;
    spaceBeforePt?: number;
    spaceAfterPt?: number;
    indentLevel?: number;
    bullet?: 'none' | 'char' | 'number';
    bulletChar?: string;
    /** Bullet glyph colour (#rrggbb) when explicitly set. */
    bulletColor?: string;
    /** Number style for number bullets (arabicPeriod/alphaLcPeriod/…). */
    bulletNumberType?: string;
    runs?: {
      startScalar: number;
      endScalar: number;
      baseline?: number;
      fontSizePt?: number;
      bold?: boolean;
      italic?: boolean;
      underline?: boolean;
      strike?: boolean;
      characterSpacingPt?: number;
      highlightColor?: string;
      color?: string;
      latin?: string;
      ea?: string;
    }[];
  }[];
  xEmu?: number;
  yEmu?: number;
  cxEmu?: number;
  cyEmu?: number;
  parentId?: string;
  transformEditable?: boolean;
  /** Clockwise rotation in degrees; undefined when unrotated. */
  rotationDeg?: number;
  /** Mirrored horizontally. */
  flipH?: boolean;
  /** Mirrored vertically. */
  flipV?: boolean;
  /** Picture brightness/contrast adjustment (a:lum) as percent offsets in
   *  -100..100, when the image carries one. */
  lum?: { brightness: number; contrast: number };
  /** Picture transparency in percent (a:blip/a:alphaModFix), 0..100, when faded. */
  transparency?: number;
  /** True when the picture renders in grayscale (a:blip/a:grayscl). */
  grayscale?: boolean;
  fillColor?: string;
  /** Solid fill transparency in percent; undefined when opaque or absent. */
  fillTransparency?: number;
  /** Outline colour (#rrggbb), or 'none' when the shape has no line. */
  lineColor?: string;
  /** Outline width in points; undefined for the default hairline. */
  lineWidthPt?: number;
  /** Outline dash preset; undefined for a solid line. */
  lineDash?: string;
  /** Triangular arrowhead at the line's start. */
  lineStartArrow?: boolean;
  /** Triangular arrowhead at the line's end. */
  lineEndArrow?: boolean;
  /** Outline transparency in percent; undefined when opaque. */
  lineTransparency?: number;
  /** True when the shape carries an outer shadow effect. */
  shadow?: boolean;
  /** Whether the shape carries an explicit glow effect. */
  glow?: boolean;
  /** Soft-edge blur radius in points; undefined when the shape has no soft edge. */
  softEdgePt?: number;
  /** Preset geometry name (a:prstGeom@prst) the shape currently draws with. */
  shapePreset?: string;
  textColor?: string;
  fontSizePt?: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  characterSpacingPt?: number;
  highlightColor?: string;
  align?: 'left' | 'center' | 'right';
  fontLatin?: string;
  fontEa?: string;
  textInsetsEmu?: { left: number; right: number; top: number; bottom: number };
  textAnchor?: 'top' | 'center' | 'bottom';
  /** How the text body fits its frame: none overflows, shrinkText scales down,
   *  resizeShape grows the shape. Absent when the shape sets no fit node. */
  autoFit?: 'none' | 'shrinkText' | 'resizeShape';
  cells?: {
    row: number;
    column: number;
    text: string;
    editable: boolean;
    fillColor?: string;
    anchor?: 'top' | 'center' | 'bottom';
  }[];
  tableGeometry?: { headerRows: number; rowHeights: number[]; columnWidths: number[] };
  /** Native table style: the a:tableStyleId GUID plus which banding options are on. */
  tableStyle?: {
    styleId?: string;
    firstRow: boolean;
    lastRow: boolean;
    firstColumn: boolean;
    lastColumn: boolean;
    bandColumn: boolean;
    bandRow: boolean;
  };
  chart?: {
    kind: 'column' | 'bar' | 'line' | 'area' | 'pie' | 'doughnut';
    title?: string;
    /** True when the chart shows a legend. */
    showLegend?: boolean;
    categories: string[];
    series: { name: string; values: number[]; color: string }[];
  };
}

export interface OfficeSlide {
  slideId: string;
  elements: OfficeElement[];
  notes?: string;
  /** This slide's own footer text (a type="ftr" placeholder), when set. */
  footer?: string;
  /** True when the slide owns a page-number placeholder (type "sldNum"). */
  slideNumber?: boolean;
  /** Layout name stored on this slide. */
  layout?: string;
  /** Hidden during a slide show (`p:sld@show="0"`); the slide stays in the deck. */
  hidden?: boolean;
  /** Effective background (#rrggbb) from this slide's override, layout or master. */
  backgroundColor?: string;
  /** Show transition (`p:transition`); absent when the slide advances instantly. */
  transition?: { effect: OfficeSlideTransition; durationMs?: number };
}

/** Built-in slide-show transitions the engine can write. */
export type OfficeSlideTransition =
  'none' | 'fade' | 'push' | 'wipe' | 'cover' | 'zoom' | 'flip' | 'cut';

/** Word underline line styles, matching the OOXML `w:u w:val` values Word
 *  writes. `false` means no underline and `undefined` means inherited, so
 *  `'none'` is deliberately absent: every member is a real underline, keeping
 *  existing truthiness checks working. */
export type UnderlineStyle =
  'single' | 'double' | 'thick' | 'dotted' | 'dashed' | 'dotDash' | 'dotDotDash' | 'wave';

/** Format-specific inspect views returned by the document engines. */
export interface DocxBlock {
  sectionIndex?: number;
  /** Native text regions before/between/after immutable pictures. */
  textSegments?: string[];
  blockId: string;
  list?: { label: string; level: number; format: string };
  type: 'paragraph' | 'table' | 'cell';
  style?: string;
  outlineLevel?: number;
  text?: string;
  table?: string;
  row?: number;
  column?: number;
  rows?: number;
  columns?: number;
  parentTable?: string;
  gridWidthsPt?: number[];
  widthPt?: number;
  /** Table width as a percent of the text column when tblW@type=pct (1–100). */
  widthPercent?: number;
  /** Width sizing mode: auto (content) or full (100% of the text column). */
  widthMode?: 'auto' | 'full';
  layoutWarnings?: string[];
  background?: string;
  autofit?: boolean;
  align?: 'left' | 'center' | 'right';
  indentPt?: number;
  rowStyles?: Array<{
    row: number;
    repeatHeader?: boolean;
    cantSplit?: boolean;
    heightPt?: number;
    heightRule?: 'auto' | 'atLeast' | 'exact';
  }>;

  /** Applied table style id from w:tblPr/w:tblStyle; absent when none. */
  tableStyle?: string;
  /** Direct table borders from w:tblPr/w:tblBorders: box (all six edges) or
   *  outer (perimeter only); absent when no direct borders are set. */
  border?: 'box' | 'outer';
  /** Default cell inset in points from tblPr/tblCellMar; absent edges fall back
   *  to the table style default. */
  cellMarginsPt?: { top?: number; left?: number; bottom?: number; right?: number };
  cells?: {
    row: number;
    column: number;
    rowSpan: number;
    columnSpan: number;
    children: { type: 'paragraph' | 'table'; blockId: string }[];
    mergedInto?: { row: number; column: number };
    background?: string;
    verticalAlign?: 'top' | 'middle' | 'bottom';
    /** The cell's end-of-cell mark is hidden (hideMark). */
    hideMark?: boolean;
    /** Shrink the cell text to fit the column width (tcFitText). */
    fitText?: boolean;
    /** Preferred cell width in points from tcPr/tcW; absent uses the table grid. */
    widthPt?: number;
    /** True when the cell keeps its text on one line. */
    noWrap?: boolean;
    cellMarginPt?: number;
    textDirection?: 'lrTb' | 'tbRl' | 'btLr';
    /** The cell has its own border on every edge. */
    border?: 'box';
  }[];
  truncated?: boolean;
  editable?: boolean;
  hasHyperlinks?: boolean;
  /** Bookmark anchors in this paragraph, in document order. */
  bookmarks?: { name: string; start: number; end: number }[];
  /** An inline checkbox content control (待办事项) on this paragraph; its state
   *  lives in the native control, not in the paragraph text or runs. */
  checkbox?: { checked: boolean };
  pageBreakBefore?: boolean;
  /** This paragraph is a dedicated column break (`w:br w:type="column"`). */
  columnBreak?: boolean;
  /** Preset shapes this paragraph carries as inline objects; rendered read-only. */
  shapes?: { preset: string; widthPt: number; heightPt: number }[];
  /** Text boxes this paragraph carries as inline objects. Their text is a nested
   *  story and never part of `text`; rendered read-only. */
  textBoxes?: { text: string; widthPt: number; heightPt: number }[];
  /** Phonetic guides (ruby) in this paragraph. `start` is the base text's body
   *  offset; the base stays in `text`, the annotation is `rubyText`. A paragraph
   *  with a guide is read-only. */
  ruby?: Array<{ text: string; rubyText: string; start: number }>;
  /** Inherited paragraph character defaults, excluding the first run's direct style. */
  textBaseFormat?: NonNullable<DocxBlock['format']>;
  runs?: {
    text: string;
    link?: string;
    format?: NonNullable<DocxBlock['format']>;
    /** A footnote/endnote reference at this run; renders as a superscript
     *  marker pointing at the matching entry in the page footnotes. */
    note?: { kind: 'footnote' | 'endnote'; id: number };
  }[];
  images?: {
    imageId: string;
    imageIndex?: number;
    editable?: boolean;
    textOffset: number;
    alt: string;
    widthPt?: number;
    heightPt?: number;
    placement: 'inline' | 'floating';
    previewable: boolean;
    reason?: 'external' | 'unsupported' | 'missing';
  }[];
  format?: {
    align?: 'left' | 'center' | 'right' | 'justify' | 'distribute';
    bold?: boolean;
    italic?: boolean;
    /** A style name underlines with that line style; `true` is single and
     *  `false` clears it. Absent when the run inherits the paragraph default. */
    underline?: boolean | UnderlineStyle;
    /** Underline colour as #RRGGBB; absent when it uses the automatic colour. */
    underlineColor?: string;
    strike?: boolean;
    /** Double strikethrough (`w:dstrike`); mutually exclusive with strike. */
    doubleStrike?: boolean;
    highlight?: string;
    /** Character background fill as #RRGGBB; absent when the run has none. */
    shading?: string;
    /** A single-line box around the run (Word 字符边框). */
    characterBorder?: boolean;
    /** 着重号 emphasis mark (w:em) on the run. */
    emphasisMark?: boolean;
    /** Hidden text (w:vanish): kept in the document but not displayed. */
    hidden?: boolean;
    /** Skip spell/grammar proofing for this run. */
    noProof?: boolean;
    /** Lay out this run right-to-left (Arabic/Hebrew). */
    rtl?: boolean;
    /** Hide this run when the document is viewed on the web. */
    webHidden?: boolean;
    /** Display all letters as capitals without changing the underlying text. */
    caps?: boolean;
    /** Display lowercase letters as small capitals without changing the text. */
    smallCaps?: boolean;
    /** Hide this run in specialized views without removing the text. */
    specVanish?: boolean;
    /** Treat this run as complex-script text so complex-script fonts apply. */
    complexScript?: boolean;
    verticalAlign?: 'baseline' | 'superscript' | 'subscript';
    fontSizePt?: number;
    textColor?: string;
    /** Character scale in percent; 100 is the implicit default. */
    characterScale?: number;
    fontLatin?: string;
    fontEa?: string;
    lineSpacingPercent?: number;
    /** Fixed line spacing in points with its rule (exact/atLeast). */
    lineSpacingPt?: number;
    lineSpacingRule?: 'exact' | 'atLeast';
    firstLineChars?: number;
    leftChars?: number;
    /** Hanging indent in characters; the first line sits left of the body. */
    hangingChars?: number;
    /** Right indent in characters; absent when the paragraph uses its default. */
    rightChars?: number;
    tabs?: { positionPt: number; align: string; leader?: string }[];
    charSpacingPt?: number;
    /** Raised (positive) or lowered (negative) baseline offset in points. */
    positionPt?: number;
    /** Kerning threshold in points; 0 or absent disables pair kerning. */
    kerningPt?: number;
    spaceBeforePt?: number;
    spaceAfterPt?: number;
    /** Paragraph spacing measured in lines (beforeLines/afterLines). */
    spaceBeforeLines?: number;
    spaceAfterLines?: number;
    /** A paragraph border: 'horizontal' is the Word "horizontal line" (bottom
     *  only), 'box' frames all four edges. */
    border?: 'horizontal' | 'box';
    /** Paragraph border colour as #RRGGBB; absent when it uses the auto colour. */
    borderColor?: string;
    /** Word character effects: hollow, shadowed, raised and engraved. */
    outline?: boolean;
    shadow?: boolean;
    emboss?: boolean;
    imprint?: boolean;
    /** Pagination: keep with the next paragraph, keep lines together, and
     *  orphan control. */
    keepNext?: boolean;
    keepLines?: boolean;
    widowControl?: boolean;
    /** Start this paragraph on a new page (pageBreakBefore). */
    pageBreakBefore?: boolean;
    /** Suppress spacing between paragraphs of the same style. */
    contextualSpacing?: boolean;
    /** Align the paragraph to the document grid. */
    snapToGrid?: boolean;
    /** Auto-adjust spacing between East Asian and Latin text (autoSpaceDE) and
     *  between East Asian text and numbers (autoSpaceDN). */
    autoSpaceDE?: boolean;
    autoSpaceDN?: boolean;
    /** Allow CJK punctuation to hang past the right margin (overflowPunct). */
    overflowPunct?: boolean;
    /** Allow Latin words to break mid-word when no better line break exists
     *  (wordWrap). */
    wordWrap?: boolean;
    /** Lay out the paragraph right-to-left, as for Arabic or Hebrew text. */
    rightToLeft?: boolean;
    /** Suppress automatic hyphenation for this paragraph. */
    suppressAutoHyphens?: boolean;
    /** Exclude this paragraph from document line numbering. */
    suppressLineNumbers?: boolean;
    /** Use East Asian line-breaking rules (kinsoku) for this paragraph. */
    kinsoku?: boolean;
    /** Allow leading punctuation to hang into the top line. */
    topLinePunct?: boolean;
    /** Auto-adjust the right indent to fit the page grid. */
    adjustRightInd?: boolean;
    /** Vertical alignment of characters within a line. */
    textAlignment?: 'auto' | 'top' | 'center' | 'baseline' | 'bottom';
    /** Outline level (outlineLvl) 0–9; 9 is body text. */
    outlineLevel?: number;
    /** Paragraph background fill as #RRGGBB; absent when the paragraph has none. */
    paragraphShading?: string;
    /** Mirror left/right indents for facing pages. */
    mirrorIndents?: boolean;
    /** Paragraph tab stops, in document order. */
    tabStops?: Array<{
      posPt: number;
      align: 'left' | 'right' | 'center' | 'decimal' | 'bar';
      leader?: 'dot' | 'hyphen' | 'underscore';
    }>;
    /** Depth of a direct bullet/number list, 0–8; absent when the paragraph has
     *  no direct numbering. */
    listLevel?: number;
    /** The numbering definition id a direct list points at. */
    numberingId?: string;
  };
}

export interface XlsxSheet {
  charts?: Array<{
    chartId: string;
    name: string;
    title: string;
    row: number;
    column: number;
    offsetX: number;
    offsetY: number;
    svg: string;
    /** Present when the chart's source range is gone (usually the worksheet it
     * read was deleted): the affected series names, so the client reports the
     * deleted data source instead of trusting the historical snapshot. */
    dataSourceDeleted?: string[];
    /** The chart title referenced a source range that no longer exists. */
    titleSourceDeleted?: boolean;
  }>;
  /** Pivot tables placed on this sheet. Their presence makes the sheet
   *  read-only until the engine models pivot lifecycle. */
  pivots?: Array<{
    name: string;
    /** The pivot's output range on this sheet. */
    ref: string;
    /** The cache definition part the pivot reads its records from. */
    cacheId: string;
    /** Row/column/value fields and the source range, when the cache is readable. */
    summary?: {
      /** The source worksheet and range the cache pivots from, e.g. `Data!A1:C20`. */
      source?: string;
      rows: { name: string; field?: number }[];
      columns: { name: string; field?: number }[];
      values: { name: string; field?: number }[];
    };
  }>;
  /** Pivot output ranges (`A3:B6`, …) that stay read-only while the rest of a
   *  pivot-only sheet is editable. */
  pivotRanges?: string[];
  /** True when the sheet carries a pivot-only structure: editable outside the
   *  pivot outputs, read-only inside them. */
  pivotReadOnly?: boolean;

  sheetId: string;
  name: string;
  visibility?: 'hidden' | 'veryHidden';
  rowCount: number;
  columnCount?: number;
  cells: {
    cell: string;
    value: string;
    displayValue?: string;
    rawValue?: string;
    formula?: string;
    calculation?: '' | 'calculated' | 'deferred';
    /** Present when `calculation` is `deferred`: why the engine could not yet
     * produce a trustworthy result, shown instead of the stale cached value. */
    calculationReason?: string;
    format?: XlsxCellFormat;
    /** External URL or internal `#Sheet!A1` target when the cell carries a
     *  hyperlink; absent otherwise. */
    hyperlink?: string;
    truncated?: boolean;
  }[];
  truncated?: boolean;
  editable?: boolean;
  readOnlyReason?: string;
  readOnlyCode?: string;
  mergedCells?: string[];
  frozenRows?: number;
  frozenColumns?: number;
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
  /** Print flags from printOptions; each is absent when the file does not set it. */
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
  /** Page-layout-view on-screen zoom percent (sheetView@zoomScalePageLayoutView, 10–400). */
  zoomScalePageLayoutView?: number;
  /** Normal-view on-screen zoom percent (sheetView@zoomScaleNormalView, 10–400). */
  zoomScaleNormalView?: number;
  /** Whether the ruler is shown in page-layout view; absent hides it. */
  showRuler?: boolean;
  /** Whether the sheet sizes itself to the window on open; absent keeps saved zoom. */
  zoomToFit?: boolean;
  /** Whether page whitespace is hidden in page-break preview; absent shows it. */
  hideWhitespace?: boolean;
  /** On-screen view mode; absent keeps the normal grid view. */
  viewMode?: 'normal' | 'pageLayout' | 'pageBreakPreview';
  /** Whether outline (grouping) level symbols are shown; absent shows them. */
  outlineSymbols?: boolean;
  /** Whether the sheet lays out right-to-left; absent keeps left-to-right. */
  rightToLeft?: boolean;
  /** Whether the sheet shows formulas instead of their results; absent shows results. */
  showFormulas?: boolean;
  /** Whether the row/column headers show on screen; absent shows them. */
  showRowColHeaders?: boolean;
  /** Whether cells that evaluate to zero are shown; absent shows them. */
  showZeros?: boolean;
  /** On-screen zoom percent from sheetView@zoomScale (10–400); absent keeps 100%. */
  zoomScale?: number;
  /** On-screen gridline visibility from sheetView@showGridLines; absent shows them. */
  showGridLines?: boolean;
  /** First printed page number; absent numbers pages from 1. */
  firstPageNumber?: number;
  /** Print page order; absent keeps Excel's default of down-then-over. */
  pageOrder?: 'downThenOver' | 'overThenDown';
  /** Fit-to-page dimensions in pages; absent when the sheet keeps its manual
   * scale. width/height are page counts, 0 meaning automatic. */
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
  /** True when sheetPr/outlinePr@summaryBelow places row summary rows below
   *  their detail; absent follows Excel's default of below. */
  outlineSummaryBelow?: boolean;
  /** True when sheetPr/outlinePr@summaryRight places column summary columns to
   *  the right of their detail; absent follows Excel's default of right. */
  outlineSummaryRight?: boolean;
  /** Rows/columns repeated on each printed page (workbook _xlnm.Print_Titles);
   *  absent means no repeated titles. */
  printTitles?: { rows?: string; columns?: string };
  /** Print area range, e.g. A1:D20, from the workbook _xlnm.Print_Area; absent
   *  means the sheet prints in full. */
  printArea?: string;
  /** Auto-filter range, e.g. A1:D20; absent when the sheet has no filter. */
  autoFilter?: string;
  /** Value-list criteria on the auto-filter, one entry per filtered column. */
  filterColumns?: { colId: number; values: string[] }[];
  /** Tab color as #RRGGBB; absent when the tab is uncolored, or when it is
   * colored through a theme or indexed color that carries no rgb value. */
  tabColor?: string;
  /** True when the tab has any tabColor, including theme or indexed colors
   * that expose no rgb value; use it to offer clearing such a color. */
  tabColored?: boolean;
  /** True when this tab cannot be renamed (protection); the reason explains
   * why, so the sheet menu can state it instead of failing silently. */
  renameBlocked?: boolean;
  renameReason?: string;
  /** True when this tab cannot be deleted (it owns objects another part
   * depends on, another tab's chart or pivot cache names it, or protection
   * applies); the reason explains the exact blocker. */
  deleteBlocked?: boolean;
  deleteReason?: string;
  columnWidths?: Record<string, number>;
  rowHeights?: Record<number, number>;
  defaultColumnWidth?: number;
  defaultRowHeight?: number;
  /** True when sheetFormatPr@zeroHeight hides every row that has no custom
   *  height; absent shows default-height rows. */
  zeroHeight?: boolean;
  hiddenColumns?: string[];
  /** One-based row numbers hidden within the loaded window — rows the workbook
   *  marks hidden plus rows an auto-filter value list rejects. */
  hiddenRows?: number[];
  /** Excel table objects on this sheet, each with its range and style name. */
  tables?: {
    name: string;
    ref: string;
    style: string;
    headerRows?: number;
    totalRows?: number;
    rowStripes?: boolean;
    columnStripes?: boolean;
    firstColumn?: boolean;
    lastColumn?: boolean;
    styleRules?: { type: string; size: number; format: XlsxCellFormat }[];
  }[];
  /** Workbook tab visibility; a hidden sheet stays in the file but has no tab. */
  hidden?: boolean;
  window?: { rowStart: number; columnStart: number; rowCount: number; columnCount: number };
}

export interface XlsxCellFormat {
  wrapText?: boolean;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  /** Double underline; mutually exclusive with underline. */
  doubleUnderline?: boolean;
  strike?: boolean;
  /** `baseline` clears a super/subscript and is never read back. */
  vertAlign?: 'superscript' | 'subscript' | 'baseline';
  fontSizePt?: number;
  fontName?: string;
  textColor?: string;
  fillColor?: string;
  fillPattern?: string;
  align?: string;
  vertical?: string;
  textRotation?: number;
  /** Horizontal indent level (alignment@indent), 0–250. */
  indent?: number;
  /** Shrink text to fit the column width instead of wrapping (shrinkToFit). */
  shrinkToFit?: boolean;
  /** Text reading order: 0 context, 1 left-to-right, 2 right-to-left. */
  readingOrder?: number;
  /** Cell protection: locked (default true) and hidden formula. */
  locked?: boolean;
  formulaHidden?: boolean;
  border?: string;
  /** Each drawn edge as `style #color`; absent when `border` frames all four sides in the text colour. */
  borderEdges?: Partial<Record<'top' | 'right' | 'bottom' | 'left', string>>;
  /** Diagonal cell rule: 'up', 'down' or 'both'; absent when the cell has none. */
  diagonalBorder?: 'up' | 'down' | 'both';
  numberFormat?: string;
  numberFormatId?: number;
  /** Named cell style already stored in the workbook, such as Header or Total. */
  styleName?: string;
}

export interface WordPageStoryParagraph {
  align?: 'left' | 'center' | 'right';
  rule?: boolean;
  runs: Array<{ text: string } | { field: 'page' }>;
}

export interface PdfOutlineNode {
  title: string;
  /** One-based page the entry points to; 0 when its destination is unknown. */
  page: number;
  /** Nesting depth, 0 for a top-level entry. */
  level: number;
}

export interface OfficeInspectResult {
  /** Table styles declared in a Word document's styles.xml, so the editor can
   *  offer a style picker; absent when the document declares none. */
  tableStyles?: { styleId: string; name: string; note?: string }[];
  /** Default header/footer content for each Word section, in document order.
   *  `firstHeader`/`firstFooter` carry the first-page variant a titlePg section
   *  sets; `evenHeader`/`evenFooter` carry the even-page variant a document
   *  enables through settings.xml evenAndOddHeaders. Both override the default
   *  on their pages. */
  pageStories?: Array<{
    header?: WordPageStoryParagraph[];
    footer?: WordPageStoryParagraph[];
    firstHeader?: WordPageStoryParagraph[];
    firstFooter?: WordPageStoryParagraph[];
    evenHeader?: WordPageStoryParagraph[];
    evenFooter?: WordPageStoryParagraph[];
  }>;
  /** Flat, depth-first PDF table of contents; empty when the file has none. */
  outline?: PdfOutlineNode[];
  /** Footnote and endnote text by id, matching the note reference runs. */
  notes?: { id: number; kind: 'footnote' | 'endnote'; text: string }[];
  styles?: { id: string; name: string; default?: boolean; format?: DocxBlock['format'] }[];
  /** Declared list definitions, each with the marker format at every level, so
   *  the editor can map a paragraph's numId back to a list format. */
  numbering?: Array<{
    numId: string;
    levels: Array<{ level: number; format: string; text: string }>;
  }>;
  pageLayout?: {
    pageSize: string;
    orientation: 'portrait' | 'landscape';
    widthPt: number;
    heightPt: number;
    marginTopPt: number;
    marginBottomPt: number;
    marginLeftPt: number;
    marginRightPt: number;
    /** Distance from the page edge to the header/footer in points. */
    headerDistancePt?: number;
    footerDistancePt?: number;
    /** Binding allowance added to the inner margin in points; absent when none. */
    gutterPt?: number;
    /** Text columns across the section; 1 is a single column. */
    columns?: number;
    /** True when facing pages swap the left and right margins (mirror margins). */
    mirrorMargins?: boolean;
    /** True when the first page uses a different header and footer (titlePg). */
    differentFirstPage?: boolean;
    /** Document line grid pitch in points (docGrid@linePitch); absent when none. */
    lineGridPt?: number;
    /** Gap between text columns in points (w:cols/@w:space). */
    columnSpacePt?: number;
    /** PAGE field number format for the section. */
    pageNumberFormat?: 'decimal' | 'upperRoman' | 'lowerRoman' | 'upperLetter' | 'lowerLetter';
    /** First page number for the section. */
    pageNumberStart?: number;
    /** True when the section numbers every line. */
    lineNumbers?: boolean;
    /** Where line numbering restarts when lineNumbers is on. */
    lineNumberRestart?: 'newPage' | 'newSection' | 'continuous';
    /** 'box' when the section frames every page edge; absent otherwise. */
    pageBorder?: 'box';
    /** Vertical placement of the section's body text on the page. */
    pageVerticalAlign?: 'top' | 'center' | 'both' | 'bottom';
  };
  /** Whole-document page background fill as #RRGGBB; absent when none. */
  documentBackground?: string;

  kind?: DocumentFormat;
  title?: string;
  summary?: string;
  slides?: OfficeSlide[];
  /** Slide layout names stored in this presentation, in file order. */
  layouts?: string[];
  blocks?: DocxBlock[];
  sheets?: XlsxSheet[];
  /** Named cell styles stored in the workbook (Header, Total, …). */
  cellStyles?: { name: string; note?: string }[];
  /** Workbook defined names (名称管理器): each name and what it points at. The
   *  filter database is omitted; built-in `_xlnm.*` print names remain for the
   *  print commands and template manifest. */
  definedNames?: { name: string; refersTo: string }[];
  /** Workbook calculation mode from calcPr@calcMode; absent means automatic. */
  calcMode?: 'auto' | 'manual';
  pageCount?: number;
  text?: string;
  statistics?: Record<string, number>;
  pageWidthEmu?: number;
  pageHeightEmu?: number;
  theme?: OfficeThemeInfo;
  masterBackground?: string;
  editable?: boolean;
  readOnlyReason?: string;
  readOnlyCode?: string;
  /** Whether any sheet can be duplicated (the objects' lifecycle locks it);
   * sheet deletion is per sheet — blockers live on each sheet. */
  sheetStructureEditable?: boolean;
  sheetStructureReason?: string;
  sheetStructureConstraint?: 'protected_workbook' | 'external_or_structured_references';
  /** Whether any sheet can be renamed; per-sheet blockers live on each sheet. */
  sheetRenameEditable?: boolean;
  annotationEditable?: boolean;
  pageRotationEditable?: boolean;
  pageStructureEditable?: boolean;
  createdPdfNotes?: { clientRef: string; annotationId: string }[];
  pages?: PdfPage[];
  partial?: boolean;
  encoding?: 'utf-8' | 'utf-8-bom' | 'utf-16le' | 'utf-16be';
  characterCount?: number;
  lineCount?: number;
  startCharacter?: number;
  nextCharacter?: number;
  commands?: OfficeCommand[];
  partialCommandGroups?: Record<string, number[]>;
  comparisonBase?: OfficeInspectResult;
  upgraded?: boolean;
  sourceFormat?: string;
}

export interface PdfPage {
  page: number;
  widthPt: number;
  heightPt: number;
  /** Dimensions of the visible crop page after /Rotate; region coordinates use this frame. */
  displayWidthPt?: number;
  displayHeightPt?: number;
  rotation: number;
  viewBox: [number, number, number, number];
  text?: string;
  truncated?: boolean;
  textPositionStatus?: 'available' | 'partial' | 'unavailable';
  textLayer?: {
    source: 'pdftotext-bbox-layout';
    coordinateSpace: 'displayedCropPageTopLeftPt';
    widthPt: number;
    heightPt: number;
    words: {
      index: number;
      flow: number;
      line: number;
      text: string;
      rect: [number, number, number, number];
    }[];
    truncated: boolean;
    omittedWords: number;
  };
  annotations: {
    annotationId: string;
    objectNumber: number;
    type: string;
    text: string;
    rect: [number, number, number, number];
    editable: boolean;
  }[];
}

export interface PdfRegion {
  coordinateSpace: 'displayedCropPageTopLeftPt';
  xMinPt: number;
  yMinPt: number;
  xMaxPt: number;
  yMaxPt: number;
}

export interface OfficeDocument {
  sourceName?: string;
  generation?: OfficeGeneration;
  nextPageIndex?: number;
  documentId: string;
  version: number;
  digest: string;
  format?: DocumentFormat;
  result?: {
    replaySafeAfter?: number;
    collaborationVersions?: { first: number; last: number; author: 'human' | 'agent' }[];
    inspect?: OfficeInspectResult;
    svg?: string;
    themePreview?: { theme?: string; commands?: OfficeCommand[]; sourceVersion: number };
    themePreflight?: {
      theme?: string;
      commands?: OfficeCommand[];
      sourceVersion: number;
      sourceDigest: string;
      totalSlides: number;
      checkedSlides: number;
      safeToApply: boolean;
      issues: {
        slideId: string;
        missingCount: number;
        missingElementIds: string[];
        overflowCount: number;
        overflowElementIds: string[];
        baselineMissingCount: number;
        baselineOverflowCount: number;
        introducedMissingCount: number;
        introducedMissingElementIds: string[];
        introducedOverflowCount: number;
        introducedOverflowElementIds: string[];
        worsenedOverflowCount: number;
        worsenedOverflowElementIds: string[];
        unsupportedVisualCount: number;
        unsupportedVisuals: string[];
      }[];
    };
    preview?: {
      attachmentId: string;
      mediaType: 'image/svg+xml' | 'application/pdf' | 'image/png' | 'image/jpeg';
      sizeBytes: number;
      digest: string;
    };
    pdfBase64?: string;
    pdfBytes?: Uint8Array;
    imageBytes?: Uint8Array;
    imageMediaType?: 'image/png' | 'image/jpeg';
    certificate?: { f1: string; f2: string; f3: string };
    allocatedIds?: Record<string, string>;
    /** Slicer/timeline shapes a deleteSheet cascaded off surviving worksheets
     *  (#1482); shown as a one-time notice after the sheet is gone. */
    sheetDeletionCascade?: Array<{
      sheet: string;
      kind: 'slicer' | 'timeline';
      name: string;
    }>;
  };
  attachmentId?: string;
  name?: string;
  proposalId?: string;
  proposalDigest?: string;
}

export interface OfficeProposalSummary {
  proposalId: string;
  baseVersion: number;
  proposalDigest: string;
  status: 'pending' | 'committed' | 'partially_committed' | 'rejected';
  candidate?: OfficeInspectResult | undefined;
  reviewScopes?: OfficeReviewScope[];
}

/** Visual standard advertised by the native kernel's capabilities view:
 * semantic palette slots, a 12-slot scheme, font pair and effects. It does not
 * represent a presentation template, layout system or shape language. */
export interface OfficeThemeInfo {
  label: string;
  ink: string;
  accent: string;
  paper: string;
  soft: string;
  muted: string;
  fonts?: { majorLatin: string; majorEa: string; minorLatin: string; minorEa: string };
  effects?: { coverGradient?: [string, string]; shadow?: boolean };
}

/** One color variant of a structural theme; rearrangeTheme recolors only. */
export interface OfficeRearrangeThemeVariant {
  id: string;
  name: string;
  ink: string;
  paper: string;
  accent: string;
}

/** A structural deck theme the rearrangeTheme command swaps in: master,
 *  layouts and theme. Placeholder text stays; free shapes are listed back. */
export interface OfficeRearrangeTheme {
  name: string;
  ink: string;
  paper: string;
  accent: string;
  variants: OfficeRearrangeThemeVariant[];
}

export interface OfficeCapabilities {
  themes?: Record<string, OfficeThemeInfo>;
  layouts?: string[];
  guides?: Record<string, string[]>;
  formatCapabilities?: {
    format: string;
    mediaType?: string;
    editable: boolean;
    composable?: boolean;
    creatable?: boolean;
    commands?: string[];
    /** Structural themes for rearrangeTheme, keyed by theme id. */
    rearrangeThemes?: Record<string, OfficeRearrangeTheme>;
    summary?: string;
  }[];
}

export type OfficeOperation =
  | 'capabilities'
  | 'create'
  | 'open'
  | 'inspect'
  | 'render'
  | 'transact'
  | 'compose'
  | 'startgeneration'
  | 'updateoutline'
  | 'generatepage'
  | 'propose'
  | 'confirm'
  | 'reject'
  | 'undo'
  | 'redo'
  | 'export'
  | 'listproposals'
  | 'listtemplates'
  | 'listthemes'
  | 'savetemplate'
  | 'confirmtemplate'
  | 'revoketemplate'
  | 'previewtemplate'
  | 'getdefaults'
  | 'setdefaults'
  | 'listbrands'
  | 'savebrand'
  | 'revokebrand'
  | 'confirmbrand';

export type OfficeCommand = { type: string; [key: string]: unknown };

export interface OfficeSelection {
  documentId: string;
  version: number;
  digest: string;
  format: DocumentFormat;
  name: string;
  attachmentId?: string;
  slideId?: string;
  elementId?: string;
  blockId?: string;
  sheetId?: string;
  cell?: string;
  range?: string;
  startCharacter?: number;
  endCharacter?: number;
  page?: number;
  region?: PdfRegion;
  annotationId?: string;
  label: string;
}

export type OfficeReviewScope = Pick<
  OfficeSelection,
  | 'documentId'
  | 'version'
  | 'digest'
  | 'format'
  | 'slideId'
  | 'elementId'
  | 'blockId'
  | 'sheetId'
  | 'cell'
  | 'range'
  | 'startCharacter'
  | 'endCharacter'
  | 'page'
  | 'region'
  | 'annotationId'
> & { reviewAnnotations?: { id: string; updatedAt: string }[] };

/** A user-authored collaboration instruction bound to one immutable Office
 * selection or a contiguous group of Word selections. It is review metadata, never document content or authorization. */
export interface OfficeModificationAnnotation {
  id: string;
  selection: OfficeSelection;
  selections?: OfficeSelection[];
  text: string;
  status: 'open' | 'resolved';
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string;
}

export type OfficeAnnotationSaveResult =
  OfficeModificationAnnotation | undefined | Promise<OfficeModificationAnnotation | undefined>;

export type OfficeSnapshotTarget = {
  slideId?: string;
  target?:
    | {
        sheetId: string;
        rowStart: number;
        columnStart: number;
        rowCount: number;
        columnCount: number;
      }
    | { blockId: string; imageId: string };
};
export type ReadOfficeSnapshot = (
  operation: 'inspect' | 'render',
  target?: OfficeSnapshotTarget,
  signal?: AbortSignal
) => Promise<OfficeDocument>;

export interface OfficeGenerationStep {
  key: string;
  label: string;
  detail: string;
  completed: boolean;
  durationMs?: number | undefined;
}
export interface OfficeGenerationPage {
  title: string;
  purpose: string;
  layout?: string | undefined;
  templateSlideId?: string | undefined;
  templateSheetId?: string | undefined;
  templateSheetName?: string | undefined;
  templatePage?: number | undefined;
  status: 'pending' | 'completed';
  version?: number | undefined;
  slideId?: string | undefined;
  blockId?: string | undefined;
  sheetId?: string | undefined;
  steps?: OfficeGenerationStep[] | undefined;
}
export interface OfficeGeneration {
  baseVersion?: number | undefined;
  id: string;
  title: string;
  format: DocumentFormat;
  status: 'planned' | 'generating' | 'completed';
  completedPages: number;
  designMode?: 'preserveTemplate' | 'newTheme' | undefined;
  theme?: string | undefined;
  templateName?: string | undefined;
  replaceExisting?: boolean;
  sourceSlideIds?: string[] | undefined;
  pages: OfficeGenerationPage[];
}
