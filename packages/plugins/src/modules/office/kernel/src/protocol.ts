import type { PicturePlacement } from './picture.js';
export const PROTOCOL_VERSION = 'office.commands.v1';
export const KERNEL_VERSION = 'keeco.pptx-kernel.0.2.0';

export const OFFICE_ERROR_CODES = [
  'packageInvalid',
  'packageRejected',
  'operationInvalid',
  'operationUnsupported',
  'versionConflict',
  'proposalStale',
  'targetMissing',
  'textPreconditionFailed',
  'unsupportedFeature',
  'missingFont',
  'fidelityViolation',
  'permissionDenied',
  'idempotencyConflict',
  'alreadyCommitted'
] as const;

export type OfficeErrorCode = (typeof OFFICE_ERROR_CODES)[number];

export class OfficeError extends Error {
  readonly code: OfficeErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: OfficeErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'OfficeError';
    this.code = code;
    this.details = details;
  }
}

export const CHECK_RESULTS = ['pass', 'fail', 'notRun', 'blocked', 'notApplicable'] as const;
export type CheckResult = (typeof CHECK_RESULTS)[number];

export const FIDELITY_STATUSES = ['certified', 'preserved', 'draft', 'blocked'] as const;
export type FidelityStatus = (typeof FIDELITY_STATUSES)[number];

export const FEATURE_STATES = ['editableVerified', 'preserveOnly', 'readOnly', 'rejected'] as const;
export type FeatureState = (typeof FEATURE_STATES)[number];

export type FeatureCapability = {
  read: FeatureState;
  edit: FeatureState;
  render: FeatureState;
  export: FeatureState;
};

export type StylePolicy = 'inheritRangeStart' | 'inheritTarget' | 'explicit';

/** Resolve one exact occurrence inside a named object; never guess an offset. */
export interface ReplaceTextCommand {
  type: 'replaceText';
  elementId: string;
  paragraphId?: string | undefined;
  expectedText: string;
  text: string;
  /** Interactive-editor opt-out of the overflow guard; agents leave this unset. */
  allowOverflow?: boolean;
}

/** Exact, non-overlapping replacements in one slide, one object or the deck.
 * Match count and source revision are checked before any saved mutation. */
export interface ReplaceAllTextCommand {
  type: 'replaceAllText';
  find: string;
  replacement: string;
  expectedMatches: number;
  slideId?: string;
  elementId?: string;
  /** Interactive-editor opt-out of the overflow guard; agents leave this unset. */
  allowOverflow?: boolean;
}

export interface ReplaceTextRangeCommand {
  type: 'replaceTextRange';
  elementId: string;
  paragraphId?: string | undefined;
  range: { startScalar: number; endScalar: number };
  expectedText: string;
  text: string;
  stylePolicy: StylePolicy;
  /** Interactive-editor opt-out of the overflow guard; agents leave this unset. */
  allowOverflow?: boolean;
}

export interface SetSoftBreakCommand {
  type: 'setSoftBreak';
  elementId: string;
  paragraphId: string;
  offset: number;
  expectedText: string;
  action: 'insert' | 'remove';
}

export interface SetTextBodyCommand {
  type: 'setTextBody';
  elementId: string;
  /** inheritFirstRun fills templates; preserveRuns retains inspected native styles. */
  stylePolicy?: 'inheritFirstRun' | 'preserveRuns' | undefined;
  /** Required for preserveRuns; matches the complete inspected text body. */
  expectedText?: string | undefined;
  paragraphs: Array<{
    runs: Array<{ text: string; lang?: string; fontSizeHundredths?: number }>;
  }>;
  /** Interactive-editor opt-out of the overflow guard; agents leave this unset. */
  allowOverflow?: boolean;
}

export interface SetNotesCommand {
  type: 'setNotes';
  slideId: string;
  text: string;
}

export interface SetSlideFooterCommand {
  type: 'setSlideFooter';
  slideId: string;
  /** Footer text; an empty string removes the footer from this slide. */
  text: string;
}

export interface SetSlideNumberCommand {
  type: 'setSlideNumber';
  slideId: string;
  /** true places the slide's own page number; false removes it from this slide. */
  show: boolean;
}

export interface InsertSlideCommand {
  type: 'insertSlide';
  afterSlideId?: string | undefined;
  clientRef: string;
  title?: string;
  theme?: import('./templates.js').DeckTheme | import('./theme-ids.js').OfficeThemeId;
  layout?: import('./templates.js').SlideLayout;
  headline?: import('./drawing.js').CanvasHeadline;
  bullets?: string[];
}

/** Duplicate a real slide instead of rebuilding it from a generic skeleton.
 * The slide XML, layout/master relationship and visual dependencies are kept,
 * so uploaded template geometry and styling remain the source of truth. */
export interface DuplicateSlideCommand {
  type: 'duplicateSlide';
  sourceSlideId: string;
  titleElementId?: string | undefined;
  bodyElementId?: string | undefined;
  afterSlideId?: string | undefined;
  clientRef: string;
}

export interface MoveSlideCommand {
  type: 'moveSlide';
  slideId: string;
  afterSlideId?: string | undefined;
}

export interface DeleteSlideCommand {
  type: 'deleteSlide';
  slideId: string;
}

export interface InsertImageCommand {
  type: 'insertImage';
  slideId: string;
  clientRef: string;
  /** Owner-authorized platform asset id; image bytes never travel in commands. */
  assetId: string;
  name?: string;
  picture?: PicturePlacement;
  /** When the box is omitted, refuse a free placement if this slide has no picture placeholder. */
  requirePlaceholder?: boolean;
  xEmu?: number;
  yEmu?: number;
  cxEmu?: number;
  cyEmu?: number;
}

export const OFFICE_CHART_KINDS = ['column', 'bar', 'line', 'area', 'pie', 'doughnut'] as const;
export type OfficeChartKind = (typeof OFFICE_CHART_KINDS)[number];
export interface OfficeChartSeries {
  name: string;
  values: number[];
}

export interface InsertChartCommand {
  type: 'insertChart';
  sharePlaceholder?: boolean;
  slideId: string;
  clientRef: string;
  chartType: OfficeChartKind;
  title?: string;
  highlightCategory?: string;
  /** Show a legend; omitted keeps the default (multi-series or pie/doughnut). */
  showLegend?: boolean;
  categories: string[];
  series: OfficeChartSeries[];
  xEmu?: number;
  yEmu?: number;
  cxEmu?: number;
  cyEmu?: number;
}

export interface SetChartDataCommand {
  type: 'setChartData';
  elementId: string;
  chartType: OfficeChartKind;
  title?: string;
  highlightCategory?: string;
  /** Show a legend; omitted keeps the default (multi-series or pie/doughnut). */
  showLegend?: boolean;
  categories: string[];
  series: OfficeChartSeries[];
}

export interface SetTransformCommand {
  type: 'setTransform';
  elementId: string;
  xEmu: number;
  yEmu: number;
  cxEmu: number;
  cyEmu: number;
  /** Clockwise rotation in degrees; 0 clears the rotation. */
  rotationDeg?: number;
  /** Mirror the element horizontally. */
  flipH?: boolean;
  /** Mirror the element vertically. */
  flipV?: boolean;
}

/** Adjust a picture's brightness and contrast through a:blip/a:lum. Both are
 *  percent offsets in -100..100; 0/0 removes the adjustment node. */
export interface SetPictureLumCommand {
  type: 'setPictureLum';
  elementId: string;
  /** Additive brightness percent; positive lightens, negative darkens. */
  brightness: number;
  /** Multiplicative contrast percent; positive increases, negative flattens. */
  contrast: number;
}

/** Fade a picture through a:blip/a:alphaModFix@amt. Transparency is a percent
 *  in 0..100 (0 opaque, 100 invisible); 0 removes the node. */
export interface SetPictureTransparencyCommand {
  type: 'setPictureTransparency';
  elementId: string;
  /** Percent opacity to remove: 0 keeps the image opaque, 100 hides it. */
  transparency: number;
}

/** Convert a picture to grayscale through a:blip/a:grayscl; false removes it. */
export interface SetPictureGrayscaleCommand {
  type: 'setPictureGrayscale';
  elementId: string;
  /** True renders the image in grayscale; false restores colour. */
  grayscale: boolean;
}

export interface DuplicateElementCommand {
  type: 'duplicateElement';
  elementId: string;
  clientRef: string;
  name?: string;
  xEmu?: number;
  yEmu?: number;
  cxEmu?: number;
  cyEmu?: number;
}

/** Swap a shape's geometry preset (a:prstGeom@prst). The shape keeps its
 *  position, size, fill, line and text; only the outline changes. */
export interface SetShapePresetCommand {
  type: 'setShapePreset';
  elementId: string;
  /** An OOXML preset geometry name the editor can draw, e.g. "ellipse". */
  preset: string;
}

export type TableRowCommand = {
  elementId: string;
  /** Zero-based row after which to insert, or which to remove. */
  row: number;
} & ({ type: 'insertTableRow'; sourceRow?: number } | { type: 'deleteTableRow' });

export type TableColumnCommand = {
  elementId: string;
  /** Zero-based column after which to insert, or which to remove. */
  column: number;
} & ({ type: 'insertTableColumn'; sourceColumn?: number } | { type: 'deleteTableColumn' });

export interface SetTableCellCommand {
  type: 'setTableCell';
  elementId: string;
  row: number;
  column: number;
  text: string;
}

export interface SetTableCellAnchorCommand {
  type: 'setTableCellAnchor';
  elementId: string;
  /** Zero-based cell coordinates. */
  row: number;
  column: number;
  /** Vertical alignment of the cell text: top, center or bottom. */
  anchor: 'top' | 'center' | 'bottom';
}

export interface SetTableColumnWidthCommand {
  type: 'setTableColumnWidth';
  elementId: string;
  /** Zero-based index of the grid column to resize. */
  column: number;
  /** New column width in EMU; positive integer. */
  widthEmu: number;
}

export interface SetTableRowHeightCommand {
  type: 'setTableRowHeight';
  elementId: string;
  /** Zero-based row index to resize. */
  row: number;
  /** New row height in EMU; positive integer. */
  heightEmu: number;
}

/** Preset line dash values shared with a:prstDash in DrawingML. */
export type OfficeLineDash =
  | 'solid'
  | 'dash'
  | 'dot'
  | 'sysDash'
  | 'sysDot'
  | 'sysDashDot'
  | 'sysDashDotDot'
  | 'lgDash'
  | 'lgDashDot'
  | 'lgDashDotDot';

export interface SetTableCellFillCommand {
  type: 'setTableCellFill';
  elementId: string;
  /** Zero-based cell coordinates. */
  row: number;
  column: number;
  /** #rrggbb fill for this cell, or 'none' to clear the explicit cell fill and
   * inherit the table style. */
  fillColor: string;
}

/** Table style flags that control which bands of a DrawingML table a style
 *  accents. All are optional so one command can flip a single option while
 *  leaving the rest of the table's style untouched. */
export interface SetTableStyleCommand {
  type: 'setTableStyle';
  elementId: string;
  /** Table-style GUID written into a:tableStyleId. Omit to keep the current
   *  style and only change the banding flags. */
  styleId?: string;
  /** Bold/filled header row. */
  firstRow?: boolean;
  /** Accent the last row. */
  lastRow?: boolean;
  /** Accent the first column. */
  firstColumn?: boolean;
  /** Accent the last column. */
  lastColumn?: boolean;
  /** Alternating column shading. */
  bandColumn?: boolean;
  /** Alternating row shading. */
  bandRow?: boolean;
}

export interface SetElementStyleCommand {
  type: 'setElementStyle';
  elementId: string;
  fillColor?: string;
  /** Solid fill transparency in percent; 0 is opaque, 100 fully transparent.
   * Needs an explicit fill colour (this command's fillColor or the shape's
   * existing solid fill) to have an effect. */
  fillTransparency?: number;
  /** Outline colour #rrggbb, or 'none' to remove the line. */
  lineColor?: string;
  /** Outline width in points; 0.25 to 20. Zero omits the width (default hairline). */
  lineWidthPt?: number;
  /** Outline dash preset (a:prstDash); "solid" or absent draws a continuous line. */
  lineDash?: OfficeLineDash;
  /** Add a triangular arrowhead at the line's start; false removes it. Needs a
   * visible line. */
  lineStartArrow?: boolean;
  /** Add a triangular arrowhead at the line's end; false removes it. Needs a
   * visible line. */
  lineEndArrow?: boolean;
  /** Outline transparency in percent; 0 opaque, 100 fully transparent. Needs a
   * visible line. */
  lineTransparency?: number;
  /** Add a default glow effect; false removes it. Other effects on the shape are
   * preserved. */
  glow?: boolean;
  /** #rrggbb, or transparent to clear explicit and inherited text highlighting. */
  highlightColor?: string;
  /** #rrggbb, or '' to remove the explicit fill and inherit the placeholder/master colour. */
  textColor?: string;
  /** Extra character advance in points; -20 to 100, rounded to 1/100 pt. Zero is standard. */
  characterSpacingPt?: number;
  /** OOXML baseline shift in 1/1000 percent; 30000 is superscript, -25000 subscript, 0 baseline. */
  baseline?: number;
  /** Points, not CSS pixels. */
  fontSizePt?: number | undefined;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  align?: 'left' | 'center' | 'right';
  /** Latin typeface for ASCII runs, e.g. "Arial"; ≤64 chars. */
  fontLatin?: string;
  /** East-Asian typeface for CJK runs, e.g. "微软雅黑"; ≤64 chars. */
  fontEa?: string;
  /** Vertical anchor of the text body inside the shape: top, center or bottom. */
  textAnchor?: 'top' | 'center' | 'bottom';
  /** true adds a default outer shadow (45°, 4pt blur, 35% black); false removes
   *  it. Other effect children (glow, soft edge) are left intact. */
  shadow?: boolean;
  /** Soft-edge blur radius in points; 0 removes the effect (a:softEdge@rad). */
  softEdgePt?: number;
  /** Text body inner margins in EMU; each side is optional and 0..914400. */
  textInsets?: { left?: number; right?: number; top?: number; bottom?: number };
  /** How the text body resizes to fit: none keeps the box and overflows,
   * shrinkText scales the text down, resizeShape grows the shape. */
  autoFit?: 'none' | 'shrinkText' | 'resizeShape';
}

/** Attach or clear an external hyperlink on one slide element. The link lives on
 *  the element's a:cNvPr as an a:hlinkClick pointing at an External relationship. */
export interface SetElementHyperlinkCommand {
  type: 'setElementHyperlink';
  elementId: string;
  /** http(s):// or mailto: target; an empty string removes the hyperlink. */
  url: string;
}

/** Crop a picture to a sub-rectangle of its source, expressed as edge insets in
 *  percent (a:srcRect). The visible frame keeps the shape's geometry; the image
 *  inside is scaled so the remaining rectangle fills it. */
export interface SetPictureCropCommand {
  type: 'setPictureCrop';
  elementId: string;
  /** Percent of the source image trimmed from each edge, 0..99. The four insets
   *  together must leave at least one percent of the source visible. */
  crop: { left: number; top: number; right: number; bottom: number };
}

/** Flow a shape's text body into N equal columns (a:bodyPr@numCol). Count 1
 *  restores a single column. */
export interface SetTextColumnsCommand {
  type: 'setTextColumns';
  elementId: string;
  /** Number of text columns, 1..16. */
  count: number;
  /** Gap between columns in EMU, 0..914400; absent keeps the stored spacing. */
  spacingEmu?: number;
}

/** Set the text body direction (a:bodyPr@vert): horizontal, rotated vertical, or
 *  East-Asian vertical. 'horz' removes the attribute (the OOXML default). */
export interface SetTextDirectionCommand {
  type: 'setTextDirection';
  elementId: string;
  direction: 'horz' | 'vert' | 'vert270' | 'eaVert';
}

/** Set the OOXML baseline shift on an exact Unicode-scalar range of shape text. */
export interface SetTextRangeStyleCommand {
  type: 'setTextRangeStyle';
  elementId: string;
  range: { startScalar: number; endScalar: number };
  expectedText: string;
  /** OOXML baseline shift in 1/1000 percent; 30000 is superscript, -25000 subscript, 0 baseline. */
  baseline?: number;
  fontSizePt?: number;
  /** #rrggbb, or '' to remove the explicit fill and inherit the placeholder/master colour. */
  textColor?: string;
  /** #rrggbb, or transparent to clear highlighting only in this range. */
  highlightColor?: string;
  /** Extra character advance in points; -20 to 100, rounded to 1/100 pt. Zero is standard. */
  characterSpacingPt?: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  fontLatin?: string;
  fontEa?: string;
}

export interface SetParagraphPropsCommand {
  type: 'setParagraphProps';
  elementId: string;
  paragraphId?: string | undefined;
  /** justify stretches all but the last line; distribute stretches every line. */
  align?: 'left' | 'center' | 'right' | 'justify' | 'distribute';
  /** 10–1000 percent of a normal line. */
  lineSpacingPercent?: number;
  spaceBeforePt?: number;
  spaceAfterPt?: number;
  /** Outline level 0–8; drives list indent depth. */
  indentLevel?: number;
  bullet?: 'none' | 'char' | 'number';
  /** Required single character when bullet === "char". */
  bulletChar?: string;
  /** Bullet glyph colour #rrggbb, or '' to inherit the text colour. */
  bulletColor?: string;
  /** Number style for bullet === "number"; defaults to arabicPeriod. */
  bulletNumberType?:
    'arabicPeriod' | 'alphaLcPeriod' | 'alphaUcPeriod' | 'romanLcPeriod' | 'romanUcPeriod';
}

export interface InsertTableCommand {
  type: 'insertTable';
  sharePlaceholder?: boolean;
  slideId: string;
  clientRef: string;
  rows: number;
  columns: number;
  cells?: string[][];
  xEmu?: number;
  yEmu?: number;
  cxEmu?: number;
  cyEmu?: number;
}

export function validateTableCells(cells: unknown, rows: number, columns: number): void {
  if (cells === undefined) return;
  if (
    !Array.isArray(cells) ||
    cells.length !== rows ||
    cells.some(
      (row) =>
        !Array.isArray(row) ||
        row.length !== columns ||
        row.some((value) => typeof value !== 'string')
    )
  )
    throw new OfficeError(
      'operationInvalid',
      'Slide table cells must match its row and column counts.'
    );
}

export interface ApplyThemeCommand {
  type: 'applyTheme';
  theme: import('./templates.js').DeckTheme;
}

export interface SetThemeColorsCommand {
  type: 'setThemeColors';
  /** Semantic slots plus extended accents; omitted slots keep the current value. */
  colors: {
    ink?: string;
    accent?: string;
    paper?: string;
    soft?: string;
    muted?: string;
    accent3?: string;
    accent4?: string;
    accent5?: string;
    accent6?: string;
  };
}

export interface SetThemeFontsCommand {
  type: 'setThemeFonts';
  majorLatin?: string;
  majorEa?: string;
  minorLatin?: string;
  minorEa?: string;
}

export interface SetMasterBackgroundCommand {
  type: 'setMasterBackground';
  /** "#rrggbb", "transparent", or "inherit" to restore the theme default. */
  color: string;
}

export interface SetSlideSizeCommand {
  type: 'setSlideSize';
  /** "standard" is 4:3 (9144000×6858000 EMU); "widescreen" is 16:9 (12192000×6858000). */
  size: 'standard' | 'widescreen';
}

export interface SetSlideHiddenCommand {
  type: 'setSlideHidden';
  slideId: string;
  /** true marks the slide hidden in a show but keeps it in the deck; false shows it. */
  hidden: boolean;
}

export interface SetSlideBackgroundCommand {
  type: 'setSlideBackground';
  slideId: string;
  /** "#rrggbb", "transparent", or "inherit" to drop this slide's override and
   * follow the layout/master background again. */
  color: string;
}

/** Built-in slide-show transition effects. "none" removes the transition so
 *  the slide advances instantly. */
export type SlideTransitionEffect =
  'none' | 'fade' | 'push' | 'wipe' | 'cover' | 'zoom' | 'flip' | 'cut';

export interface SetSlideTransitionCommand {
  type: 'setSlideTransition';
  slideId: string;
  effect: SlideTransitionEffect;
  /** Transition duration in milliseconds (0..60000); omitted uses the deck default. */
  durationMs?: number;
}

export interface SetBrandMarkCommand {
  type: 'setBrandMark';
  /** Owner-authorized PNG or JPEG. Bytes never travel in the command. */
  assetId: string;
}

export interface SetSlideLayoutCommand {
  type: 'setSlideLayout';
  slideId: string;
  layout: string;
}

export interface RearrangeThemeCommand {
  type: 'rearrangeTheme';
  theme: string;
  variant?: string;
}

export interface ConvertLegacyCommand {
  type: 'convertLegacy';
}

export interface InsertDrawingCommand {
  type: 'insertDrawing';
  slideId: string;
  layers: import('./drawing.js').DrawingLayer[];
}

export interface InsertTextBoxCommand {
  type: 'insertTextBox';
  slideId: string;
  clientRef: string;
  text: string;
  xEmu: number;
  yEmu: number;
  cxEmu: number;
  cyEmu: number;
  /** Vertical text flow (a:bodyPr@vert) for a 竖排文本框; omitted keeps horizontal. */
  direction?: 'vert' | 'vert270' | 'eaVert';
}

export interface DeleteElementCommand {
  type: 'deleteElement';
  elementId: string;
}

/** Restack one ungrouped shape, picture, table or chart inside its slide's
 * shape tree. "forward"/"backward" move one z-order step; "front"/"back" jump
 * to the top or bottom. */
export interface SetElementOrderCommand {
  type: 'setElementOrder';
  elementId: string;
  order: 'forward' | 'backward' | 'front' | 'back';
}

/** Wrap two or more sibling shapes/pictures/tables/charts on one slide into a
 * new group. Children keep their absolute positions: the group frame is their
 * bounding box and its child coordinate space equals that box. */
export interface GroupElementsCommand {
  type: 'groupElements';
  slideId: string;
  elementIds: string[];
  /** Optional name for the new group. */
  name?: string;
}

/** Dissolve one group, lifting its direct children to the group's parent with
 * absolute positions preserved. A group holding a nested group is rejected so
 * every lifted child is a plain shape. */
export interface UngroupElementCommand {
  type: 'ungroupElement';
  elementId: string;
}

export type DocumentCommand =
  | ReplaceTextCommand
  | ReplaceAllTextCommand
  | ReplaceTextRangeCommand
  | SetSoftBreakCommand
  | SetTextBodyCommand
  | SetNotesCommand
  | InsertSlideCommand
  | DuplicateSlideCommand
  | MoveSlideCommand
  | DeleteSlideCommand
  | InsertImageCommand
  | InsertChartCommand
  | SetChartDataCommand
  | SetTransformCommand
  | SetPictureLumCommand
  | SetShapePresetCommand
  | SetPictureTransparencyCommand
  | SetPictureGrayscaleCommand
  | DuplicateElementCommand
  | TableRowCommand
  | TableColumnCommand
  | SetTableCellCommand
  | SetTableCellAnchorCommand
  | SetTableColumnWidthCommand
  | SetTableRowHeightCommand
  | SetTableCellFillCommand
  | SetTableStyleCommand
  | SetElementStyleCommand
  | SetElementHyperlinkCommand
  | SetPictureCropCommand
  | SetTextColumnsCommand
  | SetTextDirectionCommand
  | SetTextRangeStyleCommand
  | SetParagraphPropsCommand
  | InsertTableCommand
  | ApplyThemeCommand
  | SetThemeColorsCommand
  | SetThemeFontsCommand
  | SetMasterBackgroundCommand
  | SetSlideSizeCommand
  | SetSlideHiddenCommand
  | SetSlideBackgroundCommand
  | SetSlideFooterCommand
  | SetSlideNumberCommand
  | SetSlideTransitionCommand
  | SetBrandMarkCommand
  | SetSlideLayoutCommand
  | RearrangeThemeCommand
  | ConvertLegacyCommand
  | InsertDrawingCommand
  | InsertTextBoxCommand
  | DeleteElementCommand
  | SetElementOrderCommand
  | GroupElementsCommand
  | UngroupElementCommand;

export const COMMAND_REGISTRY: Record<
  DocumentCommand['type'],
  { edit: boolean; description: string }
> = {
  replaceText: {
    edit: true,
    description:
      'Replace exactly one occurrence of expectedText inside elementId and optional paragraphId, preserving rich formatting. expectedText must be the current non-empty text. An empty text box is written with setTextBody. Missing or ambiguous text is rejected without writing.'
  },
  replaceAllText: {
    edit: true,
    description:
      'Replace exact non-overlapping occurrences across editable slide text, optionally within slideId or elementId. Requires the observed source version/digest and expectedMatches; preserves unaffected runs and rejects unsafe matches atomically.'
  },
  replaceTextRange: {
    edit: true,
    description: 'Replace a Unicode-scalar text range.'
  },
  setSoftBreak: {
    edit: true,
    description: 'Insert or remove a native PowerPoint soft line break at a paragraph text offset.'
  },
  setTextBody: {
    edit: true,
    description:
      'Replace every paragraph in a text body. Fields: elementId, paragraphs:[{runs:[{text}]}], optional stylePolicy. Use inheritFirstRun to fill a template or empty text box; do not include expectedText in that mode. To edit paragraph breaks while preserving existing rich text, use preserveRuns and supply expectedText matching the complete current text body; runs then accept text only.'
  },
  setNotes: { edit: true, description: 'Set native slide notes.' },
  insertSlide: {
    edit: true,
    description:
      'Insert a themed slide after an optional slideId. Fields: clientRef (required), title, afterSlideId, theme, layout, bullets. layout must name a layout in the current document. Content that does not fit is refused and must not be dropped. generatepage does not paginate.'
  },
  duplicateSlide: {
    edit: true,
    description:
      'Duplicate an existing slide with its uploaded-template design intact. Fields: sourceSlideId, clientRef, optional afterSlideId/titleElementId/bodyElementId. The returned aliases clientRef:title and clientRef:body target the chosen source text objects (or safe heuristics when omitted).'
  },
  moveSlide: { edit: true, description: 'Reorder a slide.' },
  deleteSlide: {
    edit: true,
    description: 'Delete a slide and keep referenced media.'
  },
  insertImage: {
    edit: true,
    description:
      'Insert a PNG/JPEG from an owner-authorized platform assetId. Fields: slideId, clientRef, assetId, optional name and xEmu/yEmu/cxEmu/cyEmu. Omit the box to fill the slide layout picture placeholder, including its mask and crop. With an explicit frame, picture.fit accepts cover or contain with optional cover focusX/focusY and behindText. Set requirePlaceholder when a missing picture placeholder must be refused instead of a free placement. Never send image bytes in tool JSON.'
  },
  insertChart: {
    edit: true,
    description:
      'Insert a native editable chart. Fields: slideId, clientRef, chartType (column/bar/line/area/pie/doughnut), optional title, showLegend (defaults to true for multi-series or pie/doughnut), categories (1-12), series (1-6), and EMU geometry. Omit the box to fill the slide layout chart placeholder.'
  },
  setChartData: {
    edit: true,
    description:
      'Update the selected native chart type, title, showLegend, categories and series while preserving its slide geometry.'
  },
  setTransform: {
    edit: true,
    description:
      'Set element geometry in EMU. Optional rotationDeg (clockwise degrees; 0 clears), flipH and flipV mirror the element; omitted flags keep the current orientation.'
  },
  duplicateElement: {
    edit: true,
    description:
      'Clone one ungrouped shape, table or picture immediately above its source in z-order. Supply elementId, clientRef, optional name and optional complete EMU frame. Use clientRef for subsequent commands in the same batch.'
  },
  setPictureLum: {
    edit: true,
    description:
      'Adjust one picture’s brightness and contrast (a:blip/a:lum). Fields: elementId, brightness and contrast, each a percent in -100..100. Positive brightness lightens, positive contrast deepens; 0 and 0 removes the adjustment. Only pictures are accepted.'
  },
  setShapePreset: {
    edit: true,
    description:
      'Swap one shape’s geometry preset (a:prstGeom@prst) while keeping its frame, fill, line and text. Fields: elementId, preset as an OOXML preset geometry name the editor can draw (e.g. "ellipse", "roundRect", "star5"). Only ungrouped shapes are accepted.'
  },
  setPictureTransparency: {
    edit: true,
    description:
      'Fade one picture through a:blip/a:alphaModFix@amt. Fields: elementId, transparency as a percent in 0..100 (0 opaque, 100 invisible); 0 removes the fade. Only pictures are accepted.'
  },
  setPictureGrayscale: {
    edit: true,
    description:
      'Convert one picture to grayscale through a:blip/a:grayscl. Fields: elementId, grayscale (true renders in gray, false restores colour). Only pictures are accepted.'
  },
  insertTableRow: {
    edit: true,
    description:
      'Insert an empty row after zero-based row on a native table, inheriting cell styles and height from sourceRow (defaults to row).'
  },
  deleteTableRow: {
    edit: true,
    description: 'Delete zero-based row from a native table that has at least two rows.'
  },
  insertTableColumn: {
    edit: true,
    description:
      'Insert an empty column after zero-based column on a native table, inheriting cell styles and width from sourceColumn (defaults to column). The table frame grows by the new width.'
  },
  deleteTableColumn: {
    edit: true,
    description:
      'Delete zero-based column from a native table that has at least two columns. The table frame shrinks by the removed width.'
  },
  setTableCell: { edit: true, description: 'Set one native table cell.' },
  setTableCellAnchor: {
    edit: true,
    description:
      'Vertically align one native table cell’s text: fields elementId, row, column (zero-based), anchor (top/center/bottom).'
  },
  setTableColumnWidth: {
    edit: true,
    description:
      'Resize zero-based column of a native table to widthEmu (positive integer EMU); all rows in that column reflow.'
  },
  setTableRowHeight: {
    edit: true,
    description:
      'Resize zero-based row of a native table to heightEmu (positive integer EMU); the table frame height grows or shrinks to match.'
  },
  setTableCellFill: {
    edit: true,
    description:
      "Fill one native table cell: fields elementId, row, column (zero-based), and fillColor ('#rrggbb', or 'none' to clear the explicit cell fill and inherit the table style)."
  },
  setTableStyle: {
    edit: true,
    description:
      'Restyle a native table without touching its text or geometry. Optional styleId (table-style GUID written into a:tableStyleId) plus optional boolean banding flags firstRow (bold header), lastRow, firstColumn, lastColumn, bandColumn, bandRow (alternating shading). Only the provided fields change; the rest keep their current value.'
  },
  setElementStyle: {
    edit: true,
    description:
      'Change explicit shape fill and text style without replacing its text or geometry. Fields: fillColor, fillTransparency (0..100 percent; 0 opaque, 100 fully transparent; needs an explicit solid fill), lineColor (#rrggbb, or "none" to remove the outline), lineWidthPt (0.25..20), lineDash (solid/dash/dot/sysDash/sysDot/sysDashDot/sysDashDotDot/lgDash/lgDashDot/lgDashDotDot), lineStartArrow, lineEndArrow (triangular line arrowheads; need a visible line), lineTransparency (0..100 percent outline opacity; needs a visible line), glow (true adds a default glow, false removes it), textColor (#rrggbb, or "" to remove the explicit fill and inherit), highlightColor (#rrggbb or transparent to reset), fontSizePt, bold, italic, underline, strike, characterSpacingPt (-20 to 100 pt; 0 standard), baseline (-100000..100000; 0 standard), align, fontLatin, fontEa, textAnchor (top/center/bottom vertical anchor of the text body), textInsets ({left,right,top,bottom} inner margins in EMU; each 0..914400), autoFit (none/shrinkText/resizeShape: how the text body fits its frame), shadow (true adds a default outer shadow, false removes it), softEdgePt (soft-edge blur radius in points; 0 removes it).'
  },
  setElementHyperlink: {
    edit: true,
    description:
      'Attach or clear an external hyperlink on one slide element. Fields: elementId, url (http(s):// or mailto:; an empty string removes the link). The link is written to the element a:cNvPr as a:hlinkClick plus an External relationship on the slide part.'
  },
  setPictureCrop: {
    edit: true,
    description:
      'Crop a picture to a sub-rectangle of its source. Fields: elementId, crop {left,top,right,bottom} as percent insets (0..99 each; the four must leave at least 1 percent visible). The visible frame keeps the picture geometry; the source is trimmed with a:srcRect. All-zero insets remove the crop.'
  },
  setTextColumns: {
    edit: true,
    description:
      'Flow a shape text body into equal columns. Fields: elementId, count (1..16; 1 restores a single column), optional spacingEmu (gap between columns, 0..914400). Writes a:bodyPr@numCol/@spcCol on an editable text shape.'
  },
  setTextDirection: {
    edit: true,
    description:
      'Set the text body direction of one editable PPT shape. Fields: elementId, direction (horz, vert, vert270 or eaVert). Writes a:bodyPr@vert; horz removes the attribute.'
  },
  setTextRangeStyle: {
    edit: true,
    description:
      'Set character formatting on an exact Unicode-scalar text range in one editable PPT shape. Fields: elementId, range:{startScalar,endScalar}, expectedText and one or more of baseline, fontSizePt, textColor (#rrggbb, or "" to remove the explicit fill and inherit), highlightColor (#rrggbb or transparent), bold, italic, underline, strike, fontLatin, fontEa. Offsets address the shape text with paragraphs joined by LF; expectedText must match that range.'
  },
  setParagraphProps: {
    edit: true,
    description:
      'Format one paragraph: align (left/center/right/justify/distribute; justify stretches all but the last line, distribute every line), lineSpacingPercent, spaceBeforePt/spaceAfterPt, indentLevel, bullet (none/char/number, bulletChar for char bullets, bulletColor #rrggbb or "" to inherit, bulletNumberType for number bullets: arabicPeriod/alphaLcPeriod/alphaUcPeriod/romanLcPeriod/romanUcPeriod). Text content is unchanged.'
  },
  insertTable: {
    edit: true,
    description:
      'Insert a native editable table. Fields: slideId, clientRef, rows and columns (positive integers; capacity depends on cell geometry and XML resources), xEmu/yEmu/cxEmu/cyEmu. Omit the box to fill the slide layout table placeholder. Supply cells as a rectangular text matrix or edit individual cells afterwards with setTableCell.'
  },
  applyTheme: {
    edit: true,
    description:
      'Apply a full enterprise theme (12-slot color scheme, major/minor font pair, gradient/shadow effects) while preserving slide content, object identities and geometry. Slides reference theme slots, so colors re-skin semantically; explicit custom colors and fonts are retained.'
  },
  setThemeColors: {
    edit: true,
    description:
      'Override theme brand colors deck-wide: semantic slots ink/accent/paper/soft/muted plus accent3-accent6 as #rrggbb. Omitted slots keep the current theme. Slides reference theme slots, so every themed shape, table and background follows; explicit custom colors are retained.'
  },
  setThemeFonts: {
    edit: true,
    description:
      'Override the theme font pair deck-wide: majorLatin/majorEa (headings) and minorLatin/minorEa (body). Omitted typefaces keep the current theme. Explicit per-run fonts are retained.'
  },
  setMasterBackground: {
    edit: true,
    description:
      "Set the slide master background: '#rrggbb', 'transparent', or 'inherit' to restore the theme default. Slides without their own background follow the master."
  },
  setSlideSize: {
    edit: true,
    description:
      "Set the deck's slide size: 'standard' is 4:3, 'widescreen' is 16:9. Element geometry is not rescaled, so re-check slides after a size change."
  },
  setSlideHidden: {
    edit: true,
    description:
      'Hide or show one slide during a slide show (p:sld@show). A hidden slide stays in the deck and keeps its order; fields: slideId, hidden (boolean).'
  },
  setSlideBackground: {
    edit: true,
    description:
      "Set one slide's background override: '#rrggbb', 'transparent', or 'inherit' to drop the override and follow the layout/master. Fields: slideId, color. Unlike setMasterBackground this affects only the chosen slide."
  },
  setSlideFooter: {
    edit: true,
    description:
      'Set or clear one slide’s footer text: a bottom-centred text box marked as the footer placeholder. Fields: slideId, text (an empty string removes the footer from this slide). Unlike speaker notes, the footer is visible on the slide.'
  },
  setSlideNumber: {
    edit: true,
    description:
      'Show or hide one slide’s own page number: a bottom-right text box holding a slide-number field (a:fld type="slidenum") that renders the slide’s position in the deck, so it stays correct when slides are reordered. Fields: slideId, show (false removes the number from this slide).'
  },
  setSlideTransition: {
    edit: true,
    description:
      "Set one slide's show transition (p:transition). Fields: slideId, effect (none/fade/push/wipe/cover/zoom/flip/cut), and optional durationMs (0..60000). 'none' removes the transition so the slide advances instantly; the duration lands on p:transition@spd and p:sldTransition@dur."
  },
  setBrandMark: {
    edit: true,
    description:
      'Place a PNG/JPEG brand mark on every slide master, replacing a previous mark with the same name. Field: assetId.'
  },
  setSlideLayout: {
    edit: true,
    description:
      'Move one slide onto another named layout of the current theme. Fields: slideId, layout. Placeholder text stays; geometry follows the new layout. A filled picture, chart or table placeholder moves onto the new layout box, mask and crop. Shapes the new layout cannot host stay on the slide; their names are returned in allocatedIds.unmatched.'
  },
  rearrangeTheme: {
    edit: true,
    description:
      'Replace the deck master, layouts and theme with one Office theme (briefing, launch, defense, civic, studio, plain). Fields: theme, optional variant from that theme. Placeholder text stays and inherits the new layout. Filled picture, chart and table placeholders move onto the new layout box, mask and crop. Free shapes stay on the slide; their names are returned in allocatedIds.unmatched. A brand mark on the previous master is not copied; apply the brand again after this command.'
  },
  convertLegacy: {
    edit: true,
    description:
      'Map absolute Title and Body N shapes onto layout placeholders so a later rearrangeTheme can restack them. No fields. Text stays. Other shapes stay on the slide; mapped and kept names are returned in allocatedIds. Preview with render before transact.'
  },
  insertDrawing: {
    edit: true,
    description:
      'Append ordered, editable native vector layers to slideId. layers share the drawing schema of a slide plan: named text, preset shapes or custom paths, positioned in whole-slide percentages. The first layer paints behind later layers.'
  },
  insertTextBox: {
    edit: true,
    description: 'Insert an editable native text box at EMU coordinates.'
  },
  deleteElement: {
    edit: true,
    description:
      'Remove one ungrouped shape, picture, table or chart; reject linked/animated targets.'
  },
  setElementOrder: {
    edit: true,
    description:
      'Restack one ungrouped shape, picture, table or chart in its slide z-order: forward/backward move one step, front/back jump to the top or bottom.'
  },
  groupElements: {
    edit: true,
    description:
      'Wrap two or more sibling shapes, pictures, tables or charts on one slide into a new group. Every elementId must be a top-level element of slideId; children keep their absolute positions and the group frame is their bounding box.'
  },
  ungroupElement: {
    edit: true,
    description:
      'Dissolve one group, lifting its direct children to the group parent with absolute positions preserved. A group that contains a nested group is rejected.'
  }
};

export interface CommandBatch {
  protocolVersion: typeof PROTOCOL_VERSION;
  documentId: string;
  branchId: string;
  baseVersion: string;
  commandId: string;
  commands: DocumentCommand[];
}

export interface ResourceSet {
  objects: string[];
  parts: string[];
}

export interface ImpactReport {
  readSet: ResourceSet;
  writeSet: ResourceSet;
  impactSet: ResourceSet;
}

export interface CommandReceipt {
  commandId: string;
  requestDigest: string;
  version: string;
  parentVersion: string;
  outputDigest: string;
  inverse: DocumentCommand[];
  impact: ImpactReport;
  allocatedIds: Record<string, string>;
}

export interface FidelityCertificate {
  protocolVersion: 'office.fidelity.v1';
  status: FidelityStatus;
  documentId: string;
  branchId: string;
  version: string;
  sourceDigest: string;
  outputDigest: string;
  kernelVersion: string;
  f0: CheckResult;
  f1: CheckResult;
  f2: CheckResult;
  f3: CheckResult;
  unsupportedFeatures: string[];
  notes: string[];
}

export function fidelityStatus(
  f0: CheckResult,
  f1: CheckResult,
  f2: CheckResult,
  f3: CheckResult
): FidelityStatus {
  if ([f0, f1, f2].some((item) => item === 'fail' || item === 'blocked')) {
    return 'blocked';
  }
  if (f0 === 'pass' && f1 === 'pass' && f2 === 'pass' && f3 === 'pass') {
    return 'certified';
  }
  if (f0 === 'pass' || f1 === 'pass' || f2 === 'pass') {
    return 'preserved';
  }
  return 'draft';
}

export const G0_CAPABILITIES: Record<string, FeatureCapability> = {
  richText: {
    read: 'editableVerified',
    edit: 'editableVerified',
    render: 'editableVerified',
    export: 'editableVerified'
  },
  image: {
    read: 'preserveOnly',
    edit: 'editableVerified',
    render: 'editableVerified',
    export: 'editableVerified'
  },
  table: {
    read: 'editableVerified',
    edit: 'editableVerified',
    render: 'editableVerified',
    export: 'editableVerified'
  },
  chart: {
    read: 'editableVerified',
    edit: 'editableVerified',
    render: 'editableVerified',
    export: 'editableVerified'
  },
  master: {
    read: 'preserveOnly',
    edit: 'rejected',
    render: 'editableVerified',
    export: 'preserveOnly'
  },
  unknown: {
    read: 'preserveOnly',
    edit: 'rejected',
    render: 'readOnly',
    export: 'preserveOnly'
  }
};
