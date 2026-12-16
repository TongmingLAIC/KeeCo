import { assertDocumentResources, documentByteBudget } from '@keeco/document/portable';
import { OfficeError, attr, directChildren, type XmlElement } from '@keeco/office-kernel';

const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const child = (parent: XmlElement, localName: string) => directChildren(parent, WORD, localName)[0];
const value = (element: XmlElement | undefined) =>
  element ? (attr(element, 'val', WORD) ?? '') : '';

export interface WordCellView {
  row: number;
  column: number;
  columnSpan: number;
  rowSpan: number;
  children: Array<{ type: 'paragraph' | 'table'; blockId: string }>;
  mergedInto?: { row: number; column: number };
  background?: string;
  verticalAlign?: 'top' | 'middle' | 'bottom';
  hideMark?: boolean;
  fitText?: boolean;
  /** Preferred cell width in points from tcPr/tcW (dxa); absent uses the grid. */
  widthPt?: number;
  /** True when the cell keeps its text on one line (tcPr noWrap). */
  noWrap?: boolean;
  cellMarginPt?: number;
  textDirection?: 'lrTb' | 'tbRl' | 'btLr';
  /** True when the cell has its own direct borders on every edge. */
  border?: 'box';
}
export interface WordTableView {
  blockId: string;
  type: 'table';
  rows: number;
  columns: number;
  cells: WordCellView[];
  gridWidthsPt?: number[];
  widthPt?: number;
  /** Table width as a percent of the text column when tblW@type=pct (1–100). */
  widthPercent?: number;
  /** Width sizing mode: auto (content) or full (100% of the text column). */
  widthMode?: 'auto' | 'full';
  parentTable?: string;
  layoutWarnings?: string[];
  /** Table-level fill from w:tblPr/w:shd, #RRGGBB without the hash. */
  background?: string;
  /** True when columns size to their content (tblLayout=autofit). */
  autofit?: boolean;
  /** Table alignment within the page margin (w:tblPr/w:jc). */
  align?: 'left' | 'center' | 'right';
  /** Table indent from the left margin in points (w:tblPr/w:tblInd). */
  indentPt?: number;
  /** Per-row page behaviour and height, only for rows that set one. */
  rowStyles?: Array<{
    row: number;
    repeatHeader?: boolean;
    cantSplit?: boolean;
    heightPt?: number;
    heightRule?: 'auto' | 'atLeast' | 'exact';
  }>;

  /** Applied table style id from w:tblPr/w:tblStyle; absent when none. */
  tableStyle?: string;
  /** Direct table borders from w:tblPr/w:tblBorders: box (all six edges),
   *  outer (perimeter only), or absent when no direct borders are set. */
  border?: 'box' | 'outer';
  /** Default cell inset in points from tblPr/tblCellMar, one entry per edge
   *  the table sets directly; absent edges fall back to the style default. */
  cellMarginsPt?: { top?: number; left?: number; bottom?: number; right?: number };
}

function integer(element: XmlElement | undefined, fallback: number, minimum = 0) {
  if (!element) return fallback;
  const parsed = Number(value(element));
  if (!Number.isSafeInteger(parsed) || parsed < minimum)
    throw new OfficeError('packageRejected', 'Word 表格网格坐标必须是有效的非负整数。');
  assertDocumentResources(parsed * 8, 'Word 表格网格读取');
  return parsed;
}

/** Native grid addresses are independent of the number of physical tc nodes.
 * Keep every source cell, including merge continuations, without rewriting XML.
 */
export function wordTableGeometry(
  table: XmlElement,
  blockId: string,
  parentTable?: string,
  style?: XmlElement
) {
  const rows = directChildren(table, WORD, 'tr');
  const budget = documentByteBudget();
  assertDocumentResources(rows.length * 128, 'Word 表格行读取');
  const grid = child(table, 'tblGrid');
  const gridColumns = grid ? directChildren(grid, WORD, 'gridCol') : [];
  const widths = gridColumns.map((node) => Number(attr(node, 'w', WORD)) / 20);
  const view: WordTableView = {
    blockId,
    type: 'table',
    rows: rows.length,
    columns: gridColumns.length,
    cells: [],
    ...(parentTable ? { parentTable } : {}),
    ...(widths.length &&
    widths.every((width) => Number.isFinite(width) && width > 0 && width < 10000)
      ? { gridWidthsPt: widths }
      : {})
  };
  const props = child(table, 'tblPr');
  const inherited =
    style && value(props && child(props, 'tblStyle')) === attr(style, 'styleId', WORD)
      ? style
      : undefined;
  const styleProps = inherited && child(inherited, 'tblPr');
  const defaultMargins =
    inherited &&
    ((props && child(props, 'tblCellMar')) ?? (styleProps && child(styleProps, 'tblCellMar')));
  const look = props && child(props, 'tblLook');
  const firstRow =
    inherited && look && attr(look, 'firstRow', WORD) === '1'
      ? directChildren(inherited, WORD, 'tblStylePr').find(
          (row) => attr(row, 'type', WORD) === 'firstRow'
        )
      : undefined;
  const headerStyle = firstRow && child(firstRow, 'tcPr');
  const headerFill = headerStyle && child(headerStyle, 'shd');
  const width = props && child(props, 'tblW');
  const widthType = width ? attr(width, 'type', WORD) : '';
  const widthPt = width ? Number(attr(width, 'w', WORD)) / 20 : 0;
  if (width && widthType === 'dxa' && widthPt > 0 && widthPt < 10000) view.widthPt = widthPt;
  if (width && widthType === 'pct') {
    // OOXML stores a percentage in fiftieths of a percent (5000 = 100%).
    const fiftieths = Number(attr(width, 'w', WORD));
    const percent = fiftieths / 50;
    if (Number.isFinite(percent) && percent > 0 && percent <= 100)
      view.widthPercent = Math.round(percent);
  }
  if (width && widthType === 'auto') view.widthMode = 'auto';
  else if (width && widthType === 'pct' && Number(attr(width, 'w', WORD)) >= 5000)
    view.widthMode = 'full';
  const tableFill = props && child(props, 'shd');
  const tableFillColor = tableFill && attr(tableFill, 'fill', WORD);
  if (tableFillColor && /^[a-f0-9]{6}$/i.test(tableFillColor)) view.background = tableFillColor;
  const layout = props && child(props, 'tblLayout');
  if (layout) view.autofit = attr(layout, 'type', WORD) === 'autofit';
  const align = value(props && child(props, 'jc'));
  if (['left', 'center', 'right'].includes(align))
    view.align = align as 'left' | 'center' | 'right';
  const indent = props && child(props, 'tblInd');
  const indentTwips = indent ? Number(attr(indent, 'w', WORD)) : NaN;
  if (Number.isFinite(indentTwips) && indentTwips > 0) view.indentPt = indentTwips / 20;
  const tableStyle = props && child(props, 'tblStyle');
  const tableStyleId = tableStyle ? attr(tableStyle, 'val', WORD) : undefined;
  if (tableStyleId) view.tableStyle = tableStyleId;
  // Direct table borders: every perimeter edge plus both inside rules is a box;
  // perimeter only is an outer frame; anything partial is not reported.
  const tableBorders = props && child(props, 'tblBorders');
  if (tableBorders) {
    const on = (name: string) => {
      const node = child(tableBorders, name);
      return node !== undefined && !['nil', 'none'].includes(value(node));
    };
    const perimeter = ['top', 'left', 'bottom', 'right'].every(on);
    const inside = on('insideH') || on('insideV');
    if (perimeter && inside) view.border = 'box';
    else if (perimeter) view.border = 'outer';
  }
  const cellMargins = props && child(props, 'tblCellMar');
  if (cellMargins) {
    const margins: { top?: number; left?: number; bottom?: number; right?: number } = {};
    for (const edge of ['top', 'left', 'bottom', 'right'] as const) {
      const node = child(cellMargins, edge);
      const twips = node ? Number(attr(node, 'w', WORD)) : NaN;
      if (Number.isFinite(twips) && twips >= 0) margins[edge] = twips / 20;
    }
    if (Object.keys(margins).length) view.cellMarginsPt = margins;
  }
  const sources: Array<{ source: XmlElement; cell: WordCellView }> = [];
  let active = new Map<string, WordCellView>();
  const warnings = new Set<string>();
  for (const [rowIndex, row] of rows.entries()) {
    const rowProps = child(row, 'trPr');
    if (rowProps) {
      const header = child(rowProps, 'tblHeader');
      const split = child(rowProps, 'cantSplit');
      const repeatHeader = header
        ? !['0', 'false', 'off'].includes(attr(header, 'val', WORD) ?? '')
        : undefined;
      const cantSplit = split
        ? !['0', 'false', 'off'].includes(attr(split, 'val', WORD) ?? '')
        : undefined;
      // w:trHeight@w:val is in twips; @hRule defaults to atLeast when omitted.
      const height = child(rowProps, 'trHeight');
      const heightTwips = height ? Number(attr(height, 'val', WORD)) : NaN;
      const heightPt =
        Number.isFinite(heightTwips) && heightTwips > 0 ? heightTwips / 20 : undefined;
      const ruleValue = height ? attr(height, 'hRule', WORD) : undefined;
      const heightRule =
        ruleValue === 'auto' || ruleValue === 'atLeast' || ruleValue === 'exact'
          ? ruleValue
          : heightPt !== undefined
            ? 'atLeast'
            : undefined;
      if (repeatHeader !== undefined || cantSplit !== undefined || heightPt !== undefined)
        (view.rowStyles ??= []).push({
          row: rowIndex,
          ...(repeatHeader !== undefined ? { repeatHeader } : {}),
          ...(cantSplit !== undefined ? { cantSplit } : {}),
          ...(heightPt !== undefined ? { heightPt } : {}),
          ...(heightRule !== undefined ? { heightRule } : {})
        });
    }
    let column = integer(rowProps && child(rowProps, 'gridBefore'), 0);
    const groups: Array<{ cell: WordCellView; vertical: string | undefined }> = [];
    let horizontal: WordCellView | undefined;
    for (const source of directChildren(row, WORD, 'tc')) {
      if ((sources.length + 1) * 256 + rows.length * 128 > budget)
        throw new OfficeError(
          'packageRejected',
          `Word 表格单元格读取超过本次可用内存预算 ${budget} 字节；原文件未修改。`
        );
      const props = child(source, 'tcPr');
      const span = integer(props && child(props, 'gridSpan'), 1, 1);
      const cell: WordCellView = {
        row: rowIndex,
        column,
        columnSpan: span,
        rowSpan: 1,
        children: []
      };
      const fill =
        (props && child(props, 'shd')) ?? (rowIndex === 0 && !tableFill ? headerFill : undefined);
      const background = fill && attr(fill, 'fill', WORD);
      if (background && /^[a-f0-9]{6}$/i.test(background)) cell.background = background;
      const align = value(props && child(props, 'vAlign'));
      if (['top', 'center', 'bottom'].includes(align))
        cell.verticalAlign = align === 'center' ? 'middle' : (align as 'top' | 'bottom');
      const hideMark = props && child(props, 'hideMark');
      if (hideMark && !['0', 'false', 'off', 'none'].includes(value(hideMark)))
        cell.hideMark = true;
      const fitText = props && child(props, 'tcFitText');
      if (fitText && !['0', 'false', 'off', 'none'].includes(value(fitText))) cell.fitText = true;
      const cellWidth = props && child(props, 'tcW');
      if (cellWidth && attr(cellWidth, 'type', WORD) === 'dxa') {
        const widthPt = Number(attr(cellWidth, 'w', WORD)) / 20;
        if (Number.isFinite(widthPt) && widthPt > 0 && widthPt < 10000) cell.widthPt = widthPt;
      }
      const noWrap = props && child(props, 'noWrap');
      if (noWrap && !['0', 'false', 'off', 'none'].includes(value(noWrap))) cell.noWrap = true;
      const margins = (props && child(props, 'tcMar')) ?? defaultMargins;
      const topMargin = margins ? child(margins, 'top') : undefined;
      const marginTwips = topMargin ? Number(attr(topMargin, 'w', WORD)) : NaN;
      if (Number.isFinite(marginTwips) && marginTwips >= 0) cell.cellMarginPt = marginTwips / 20;
      const direction = value(props && child(props, 'textDirection'));
      if (['lrTb', 'tbRl', 'btLr'].includes(direction))
        cell.textDirection = direction as 'lrTb' | 'tbRl' | 'btLr';
      const borders = props && child(props, 'tcBorders');
      if (
        borders &&
        ['top', 'left', 'bottom', 'right'].every((edge) => {
          const node = child(borders, edge);
          return node && !['nil', 'none'].includes(value(node));
        })
      )
        cell.border = 'box';
      sources.push({ source, cell });
      view.cells.push(cell);
      const vertical = props && child(props, 'vMerge');
      const horizontalMerge = props && child(props, 'hMerge');
      const horizontalValue = horizontalMerge ? value(horizontalMerge) || 'continue' : undefined;
      if (
        horizontalValue === 'continue' &&
        horizontal &&
        horizontal.column + horizontal.columnSpan === column
      ) {
        horizontal.columnSpan += span;
        cell.mergedInto = { row: horizontal.row, column: horizontal.column };
      } else {
        if (horizontalValue === 'continue')
          warnings.add('An orphaned horizontal merge is displayed as an independent cell.');
        groups.push({ cell, vertical: vertical ? value(vertical) || 'continue' : undefined });
        horizontal = horizontalValue === 'restart' ? cell : undefined;
      }
      column += span;
      if (!Number.isSafeInteger(column) || column * 8 > budget)
        throw new OfficeError(
          'packageRejected',
          `Word 表格网格读取超过本次可用内存预算 ${budget} 字节；原文件未修改。`
        );
    }
    const next = new Map<string, WordCellView>();
    for (const { cell, vertical } of groups) {
      const key = `${cell.column}:${cell.columnSpan}`;
      if (vertical === 'continue') {
        const origin = active.get(key);
        if (origin) {
          origin.rowSpan += 1;
          cell.mergedInto = { row: origin.row, column: origin.column };
          next.set(key, origin);
        } else warnings.add('An orphaned vertical merge is displayed as an independent cell.');
      } else if (vertical === 'restart') next.set(key, cell);
    }
    active = next;
    view.columns = Math.max(
      view.columns,
      column + integer(rowProps && child(rowProps, 'gridAfter'), 0)
    );
  }
  assertDocumentResources(view.columns * 8, 'Word 表格网格读取');
  if (warnings.size) view.layoutWarnings = [...warnings];
  return { view, sources };
}
