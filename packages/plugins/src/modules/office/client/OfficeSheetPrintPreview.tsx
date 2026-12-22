import { Button, DialogSurface, StatusNotice } from '@keeco/components/basic';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEffect, type CSSProperties } from 'react';
import type { XlsxCellFormat, XlsxSheet } from '@keeco/shared/api/types/office';
import {
  sheetCellTextAlign,
  sheetColumnName,
  sheetDiagonalBorderImage,
  sheetFillPatternImage,
  sheetFormulaTitle,
  sheetReferenceRange,
  sheetShrinkStyle
} from './officeSheetEditing';
import { OfficeSheetCellText } from './OfficeSheetCellText';
import { sheetTableCellFormat } from './officeSheetTableStyle';
import './OfficeSheetPrintPreview.css';

type PrintCell = {
  value: string;
  displayValue?: string;
  rawValue?: string;
  formula?: string;
  calculation?: '' | 'calculated' | 'deferred';
  hyperlink?: string;
  /** The engine could not load the full cell text; the preview flags it. */
  truncated?: boolean;
  format?: XlsxCellFormat;
};

/** Usable paper dimensions in points, keyed by the engine's paper name. */
const PAPER_SIZES_PT: Record<string, { width: number; height: number }> = {
  A4: { width: 595.3, height: 841.9 },
  A3: { width: 841.9, height: 1190.6 },
  A5: { width: 419.5, height: 595.3 },
  Letter: { width: 612, height: 792 },
  Legal: { width: 612, height: 1008 }
};

/** Excel error literals an error cell holds; pageSetup@errors replaces these
 *  on the printed page rather than any text that happens to start with `#`. */
const ERROR_VALUES = new Set([
  '#NULL!',
  '#DIV/0!',
  '#VALUE!',
  '#REF!',
  '#NAME?',
  '#NUM!',
  '#N/A',
  '#GETTING_DATA'
]);

/**
 * A worksheet header/footer string as printable text. Excel codes select an
 * alignment (`&L`/`&C`/`&R`), the sheet name (`&A`), the page number (`&P`),
 * the page count (`&N`) and the file name (`&F`). The preview is one continuous
 * browser page, so the page-number codes have no value and are dropped; the
 * sheet name expands and the rest of the text prints. The remaining formatting
 * codes (font name/style, size, bold/italic/underline/strike, colour, date and
 * time) carry no printable text and are stripped so they never leak as `&…`.
 */
function printedHeaderFooter(text: string | undefined, sheetName: string): string {
  if (!text) return '';
  return (
    text
      // `&&` is an escaped ampersand; guard it first so the other codes below
      // never match it.
      .replace(/&&/g, '\u0000')
      // `&"Font,Style"` names the header font; the quoted name carries no text.
      .replace(/&"[^"]*"/g, '')
      // `&nn` sets the size (Excel limits it to 8–72); `&nn` may also be the
      // 8–72 form, so consume a two-digit run after the ampersand.
      .replace(/&\d{1,2}/g, '')
      .replace(/&[LCR]/g, '')
      .replace(/&A/g, sheetName)
      .replace(/&[PNF]/g, '')
      // Bold, italic, underline (single/double), strike, superscript and
      // subscript toggle styles only; &D stays for the date strip below.
      .replace(/&[BIUSEXY]/g, '')
      // `&KRRGGBB` is the text colour.
      .replace(/&K[0-9A-Fa-f]{6}/g, '')
      // `&G` inserts an embedded image, which a text preview cannot draw.
      .replace(/&G/g, '')
      // Date and time fields have no value in a single-page preview.
      .replace(/&[DTZ]/g, '')
      .replace(/\u0000/g, '&')
      .trim()
  );
}

/**
 * The text a cell prints, matching what the grid shows: a deferred formula
 * prints its "待重算" placeholder, sheetView@showFormulas prints the formula
 * instead of its result, and sheetView@showZeros=false blanks a numeric zero.
 * pageSetup@errors then blanks or dashes a printed error value.
 */
function printedText(
  cell: PrintCell | undefined,
  showFormulas: boolean | undefined,
  showZeros: boolean | undefined,
  printErrors: 'displayed' | 'blank' | 'dash' | undefined
): string {
  if (!cell) return '';
  if (cell.calculation === 'deferred') return interfaceCopy('待重算');
  if (showFormulas && cell.formula) return `=${cell.formula}`;
  if (
    showZeros === false &&
    cell.rawValue !== undefined &&
    cell.rawValue.trim() !== '' &&
    Number(cell.rawValue) === 0
  )
    return '';
  const text = cell.displayValue ?? cell.value ?? '';
  if (ERROR_VALUES.has(text)) {
    // Excel prints error values as two dashes ("--") or blanks them.
    if (printErrors === 'blank') return '';
    if (printErrors === 'dash') return '--';
  }
  return text;
}

/**
 * A print-ready reading of the sheet's loaded cells. The value grid keeps the
 * sheet's column letters and row numbers and reproduces each cell's font,
 * fill, alignment and thin border; the browser's print dialog paginates the
 * table and the surrounding chrome is hidden through the print media query. It
 * never edits the file.
 */
export function OfficeSheetPrintPreview({
  sheet,
  cells,
  cellFormat,
  onClose
}: {
  sheet: XlsxSheet;
  cells: Map<string, PrintCell>;
  cellFormat: (cell: string) => XlsxCellFormat;
  onClose: () => void;
}) {
  useInterfaceLanguage();

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'p') {
        event.preventDefault();
        window.print();
      }
    };
    globalThis.document.addEventListener('keydown', onKeyDown);
    return () => globalThis.document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const view = sheet.window;
  const rowStart = view?.rowStart ?? 1;
  const columnStart = view?.columnStart ?? 1;
  const rowCount = view?.rowCount ?? sheet.rowCount;
  const columnCount = view?.columnCount ?? sheet.columnCount ?? 0;
  // A saved print area restricts the printed cells to that rectangle; clamp it
  // to the loaded window so the preview never reaches outside the read cells.
  const printArea = sheet.printArea ? sheetReferenceRange(sheet.printArea) : undefined;
  const clamp = (first: number, count: number, low?: number, high?: number) => {
    const start = Math.max(first, low ?? first);
    const end = Math.min(first + count - 1, high ?? first + count - 1);
    return { start, count: Math.max(0, end - start + 1) };
  };
  const printedRows = clamp(rowStart, rowCount, printArea?.top, printArea?.bottom);
  const printedColumns = clamp(columnStart, columnCount, printArea?.left, printArea?.right);
  // Hidden rows and columns never reach the printed page; the engine also folds
  // auto-filter-hidden rows into hiddenRows, so a filtered sheet prints only its
  // visible rows, matching Excel.
  const hiddenRows = new Set(sheet.hiddenRows ?? []);
  const hiddenColumns = new Set(sheet.hiddenColumns ?? []);
  const rows = Array.from(
    { length: printedRows.count },
    (_, index) => printedRows.start + index
  ).filter((row) => !hiddenRows.has(row));
  // The loaded window's visible rows, before the print area narrows them: a
  // print title row may sit above the print area and still repeats.
  const windowRows = Array.from({ length: rowCount }, (_, index) => rowStart + index).filter(
    (row) => !hiddenRows.has(row)
  );
  const areaColumns = Array.from(
    { length: printedColumns.count },
    (_, index) => printedColumns.start + index
  ).filter((column) => !hiddenColumns.has(sheetColumnName(column)));
  // Print titles repeat their columns at the left of every printed page. The
  // preview is one continuous table, so a title column sits left of the print
  // area's own columns rather than repeating per browser page; a title column
  // already inside the print area prints once, matching Excel.
  const titleColumnBounds = (() => {
    const match = /^([A-Za-z]{1,3}):([A-Za-z]{1,3})$/.exec(sheet.printTitles?.columns ?? '');
    if (!match) return undefined;
    const index = (letters: string) =>
      [...letters.toUpperCase()].reduce(
        (value, letter) => value * 26 + letter.charCodeAt(0) - 64,
        0
      );
    const left = index(match[1]!);
    const right = index(match[2]!);
    return left <= right ? { left, right } : undefined;
  })();
  const titleColumns = titleColumnBounds
    ? Array.from(
        { length: titleColumnBounds.right - titleColumnBounds.left + 1 },
        (_, offset) => titleColumnBounds.left + offset
      ).filter(
        (column) => !areaColumns.includes(column) && !hiddenColumns.has(sheetColumnName(column))
      )
    : [];
  const columns = [...titleColumns, ...areaColumns];
  // A manual row page break at id=N starts a new page after row N, and a manual
  // column page break at id=N starts a new page before column N.
  const rowBreakAfter = new Set(sheet.rowPageBreaks ?? []);
  const columnBreakBefore = new Set(sheet.columnPageBreaks ?? []);
  // printOptions@headings defaults on; false omits the row/column headers from
  // the printed sheet, matching Excel.
  const showHeadings = sheet.printOptions?.headings !== false;
  // Print titles repeat their rows on every printed page. A browser repeats the
  // rows of a <thead> at each page break, so the title rows print as a header
  // block rather than once in the body.
  const titleRowBounds = (() => {
    const match = /^([0-9]+):([0-9]+)$/.exec(sheet.printTitles?.rows ?? '');
    if (!match) return undefined;
    const top = Number(match[1]);
    const bottom = Number(match[2]);
    return top <= bottom ? { top, bottom } : undefined;
  })();
  const titleRows = titleRowBounds
    ? windowRows.filter((row) => row >= titleRowBounds.top && row <= titleRowBounds.bottom)
    : [];
  // The body keeps the print area's rows; a title row inside it moves to the
  // repeating header instead of printing twice.
  const bodyRows = titleRows.length ? rows.filter((row) => !titleRows.includes(row)) : rows;
  // Every row the page prints, in order: the repeating title rows then the
  // body. Sizing the fit-to-page zoom needs this union, not the print area
  // alone, because a title row can sit above it.
  const printedRowsAll = [...titleRows, ...bodyRows];
  // Merged areas collapse into one spanning cell; the covered cells are skipped
  // so the printed table keeps the same spans as the sheet.
  const merges = (sheet.mergedCells ?? [])
    .map((ref) => sheetReferenceRange(ref))
    .filter((area): area is NonNullable<typeof area> => Boolean(area));
  const mergeAt = (column: number, row: number) =>
    merges.find(
      (area) => column >= area.left && column <= area.right && row >= area.top && row <= area.bottom
    );
  // A merged area spans only the printed columns inside it: a hidden column or
  // one outside the print area never renders, so the span must skip it or the
  // row misaligns against the columns that do print.
  const printedColumnSet = new Set(columns);
  const mergeColumnSpan = (area: NonNullable<ReturnType<typeof mergeAt>>) => {
    let count = 0;
    for (let column = area.left; column <= area.right; column++)
      if (printedColumnSet.has(column)) count++;
    return Math.max(1, count);
  };
  // The row span likewise counts only the printed rows: a hidden row or one
  // outside the print area leaves the page, so a merge across it must shrink.
  const printedRowSet = new Set(printedRowsAll);
  const mergeRowSpan = (area: NonNullable<ReturnType<typeof mergeAt>>) => {
    let count = 0;
    for (let row = area.top; row <= area.bottom; row++) if (printedRowSet.has(row)) count++;
    return Math.max(1, count);
  };
  // A merge's anchor can fall outside the print area or on a hidden row/column;
  // its value lives at the stored top-left, but the printed anchor is the first
  // printed cell inside the merge, or the whole merge disappears.
  const mergeAnchor = (area: NonNullable<ReturnType<typeof mergeAt>>) => {
    let column = area.left;
    while (column <= area.right && !printedColumnSet.has(column)) column++;
    let row = area.top;
    while (row <= area.bottom && !printedRowSet.has(row)) row++;
    return { column, row };
  };
  // Page setup drives the browser's print page: paper size and orientation from
  // pageSetup, margins from pageMargins (inches). Absent keeps the browser
  // default, so a sheet without page setup prints exactly as before.
  const pageSize = [sheet.paperSize, sheet.pageOrientation].filter(Boolean).join(' ').trim();
  const margins = sheet.pageMargins;
  const pageMargin = margins
    ? `${margins.top}in ${margins.right}in ${margins.bottom}in ${margins.left}in`
    : undefined;
  const pageRule =
    pageSize || pageMargin
      ? `@page {${pageSize ? ` size: ${pageSize};` : ''}${pageMargin ? ` margin: ${pageMargin};` : ''} }`
      : undefined;
  // printOptions@horizontalCentered centers the printed area on the page;
  // absent keeps Excel's default of aligning it to the left margin.
  const horizontalCentered = sheet.printOptions?.horizontalCentered === true;
  // printOptions@verticalCentered centers it between the top and bottom margins;
  // absent keeps Excel's default of aligning it to the top margin.
  const verticalCentered = sheet.printOptions?.verticalCentered === true;
  // headerFooter@scaleWithDoc scales the header/footer with pageSetup@scale
  // (absent follows Excel's default of scaling); headerFooter@alignWithMargins
  // aligns it to the page margins (absent follows the default of aligning).
  // Without margin alignment the text sits at the page edge, so the preview
  // drops the margin padding to match.
  // pageFit (调整为 N 页宽 × M 页高) shrinks the sheet to fit the requested
  // page count. The browser paginates the preview itself, so the fit is applied
  // as a zoom computed from the printed content size and the paper's usable
  // area; a 0 dimension means automatic and is left to the browser. Excel turns
  // fitToPage on instead of a manual scale, and the engine emits pageFit only
  // then, so the fit wins even if a stale pageSetup@scale is present.
  const fitZoom = (() => {
    const fit = sheet.pageFit;
    if (!fit) return undefined;
    const paper = PAPER_SIZES_PT[sheet.paperSize ?? 'A4'] ?? PAPER_SIZES_PT.A4!;
    const landscape = sheet.pageOrientation === 'landscape';
    const pageWidth = (landscape ? paper.height : paper.width) * (96 / 72);
    const pageHeight = (landscape ? paper.width : paper.height) * (96 / 72);
    const margins = sheet.pageMargins;
    const usableWidth = pageWidth - ((margins?.left ?? 0.7) + (margins?.right ?? 0.7)) * 96;
    const usableHeight = pageHeight - ((margins?.top ?? 0.75) + (margins?.bottom ?? 0.75)) * 96;
    const contentWidth =
      columns.reduce(
        (sum, column) =>
          sum +
          (sheet.columnWidths?.[sheetColumnName(column)] ?? sheet.defaultColumnWidth ?? 8.43) * 7 +
          5,
        0
      ) + (showHeadings ? 44 : 0);
    const contentHeight =
      printedRowsAll.reduce(
        (sum, row) => sum + (sheet.rowHeights?.[row] ?? sheet.defaultRowHeight ?? 15) * (4 / 3),
        0
      ) + (showHeadings ? 24 : 0);
    const widthZoom =
      fit.width > 0 && contentWidth > 0 ? (usableWidth * fit.width) / contentWidth : Infinity;
    const heightZoom =
      fit.height > 0 && contentHeight > 0 ? (usableHeight * fit.height) / contentHeight : Infinity;
    const zoom = Math.min(widthZoom, heightZoom);
    // Excel's scale range is 10–400%; clamp so a huge sheet never disappears.
    return Number.isFinite(zoom) ? Math.min(4, Math.max(0.1, zoom)) : undefined;
  })();
  // headerFooter@scaleWithDoc scales the header/footer with the document zoom:
  // the fit-to-page zoom when the sheet fits to pages, else pageSetup@scale.
  const documentZoom =
    fitZoom !== undefined && fitZoom !== 1
      ? fitZoom
      : sheet.pageScale && sheet.pageScale !== 100
        ? sheet.pageScale / 100
        : undefined;
  const headerFooterStyle: CSSProperties = {
    ...(documentZoom !== undefined && sheet.printHeaderScalesWithDoc !== false
      ? { zoom: documentZoom }
      : {}),
    ...(sheet.printHeaderAlignWithMargins === false ? { padding: 0 } : {})
  };

  const renderRow = (row: number) => (
    <tr
      key={row}
      style={{
        // A 0 height is sheetFormatPr@zeroHeight collapsing a default-height
        // row, so test for presence, not truthiness.
        ...(sheet.rowHeights?.[row] !== undefined ? { height: `${sheet.rowHeights[row]}pt` } : {}),
        ...(rowBreakAfter.has(row) ? { breakAfter: 'page' as const } : {})
      }}
    >
      {showHeadings ? <th scope="row">{row}</th> : null}
      {columns.map((column) => {
        const address = `${sheetColumnName(column)}${row}`;
        const merge = mergeAt(column, row);
        const anchor = merge ? mergeAnchor(merge) : undefined;
        // Only the printed anchor renders the merge; the rest of its cells are
        // skipped so the table keeps the span.
        if (merge && (column !== anchor!.column || row !== anchor!.row)) return null;
        // The merge's value and format live at its stored top-left cell, which
        // may sit outside the print area or on a hidden row/column.
        const source = merge ? `${sheetColumnName(merge.left)}${merge.top}` : address;
        const cell = cells.get(source);
        // A table style paints banding, header and first/last column
        // emphasis as inherited display; the cell's own format
        // overrides it, matching the grid.
        const format: XlsxCellFormat = {
          ...sheetTableCellFormat(sheet.tables, source),
          ...cellFormat(source)
        };
        // Draft quality skips fills and graphics; text, borders and
        // gridlines still print.
        const fillPattern = sheet.printDraft
          ? undefined
          : sheetFillPatternImage(format.fillPattern);
        // The cell text keeps its font, colour and inline layout; a
        // rotated cell hands this to the shared rotated reading view.
        const textStyle: CSSProperties = {
          fontWeight: format.bold ? 700 : undefined,
          fontStyle: format.italic ? 'italic' : undefined,
          textDecorationLine:
            [
              format.underline || format.doubleUnderline ? 'underline' : '',
              format.strike ? 'line-through' : ''
            ]
              .filter(Boolean)
              .join(' ') || undefined,
          textDecorationStyle: format.doubleUnderline ? 'double' : undefined,
          fontFamily: format.fontName,
          fontSize: format.fontSizePt ? `${format.fontSizePt}pt` : undefined,
          color: format.textColor,
          whiteSpace: format.wrapText ? 'pre-wrap' : undefined,
          // shrinkToFit scales the text down and keeps it on one line.
          ...sheetShrinkStyle(format),
          // Each alignment@indent level steps the text in ~3
          // characters, matching the grid.
          paddingInlineStart:
            format.indent && format.indent > 0 ? `${format.indent * 3}ch` : undefined,
          // readingOrder 2 lays the cell text out right-to-left;
          // 1 is the explicit left-to-right default.
          direction:
            format.readingOrder === 2 ? 'rtl' : format.readingOrder === 1 ? 'ltr' : undefined,
          // A superscript/subscript raises the run itself; on the cell it would
          // align the whole box, so it rides the text span.
          verticalAlign:
            format.vertAlign === 'superscript'
              ? 'super'
              : format.vertAlign === 'subscript'
                ? 'sub'
                : undefined
        };
        // A linked cell prints as a link, matching the grid, snapshot and reader;
        // a stored text colour still wins.
        const linkStyle: CSSProperties | undefined = cell?.hyperlink
          ? {
              color: textStyle.color ?? 'var(--color-primary)',
              textDecorationLine: textStyle.textDecorationLine ?? 'underline'
            }
          : undefined;
        const text = printedText(cell, sheet.showFormulas, sheet.showZeros, sheet.printErrors);
        return (
          <td
            key={address}
            rowSpan={merge ? mergeRowSpan(merge) : undefined}
            colSpan={merge ? mergeColumnSpan(merge) : undefined}
            title={sheetFormulaTitle(cell)}
            style={{
              // A manual column page break at column N starts the following
              // content on a new page before column N.
              ...(columnBreakBefore.has(column) ? { breakBefore: 'page' as const } : {}),
              // Draft quality skips cell fills and graphics; text,
              // borders and gridlines still print.
              backgroundColor: sheet.printDraft ? undefined : format.fillColor,
              backgroundImage:
                [sheetDiagonalBorderImage(format.diagonalBorder), fillPattern?.image ?? '']
                  .filter(Boolean)
                  .join(', ') || undefined,
              backgroundSize: fillPattern?.size,
              textAlign: sheetCellTextAlign(format.align),
              // The cell's own vertical alignment; the run's super/subscript
              // rides the text span instead of aligning the whole box.
              verticalAlign:
                format.vertical === 'center'
                  ? 'middle'
                  : format.vertical === 'top'
                    ? 'top'
                    : 'bottom',
              border:
                format.border === 'thin'
                  ? '1px solid #000'
                  : format.border === 'medium'
                    ? '2px solid #000'
                    : format.border === 'thick'
                      ? '3px solid #000'
                      : format.border === 'double'
                        ? '3px double #000'
                        : format.border === 'dashed'
                          ? '1px dashed #000'
                          : format.border === 'dotted'
                            ? '1px dotted #000'
                            : undefined
            }}
          >
            {format.textRotation ? (
              <OfficeSheetCellText
                text={text}
                rotation={format.textRotation}
                style={linkStyle ? { ...textStyle, ...linkStyle } : textStyle}
              />
            ) : linkStyle ? (
              <span style={{ ...textStyle, ...linkStyle }} title={cell!.hyperlink}>
                {text}
              </span>
            ) : (
              <span style={textStyle}>{text}</span>
            )}
            {cell?.truncated ? (
              <StatusNotice
                as="span"
                tone="info"
                role="status"
                className="office-sheet-print-truncated"
              >
                {interfaceCopy('内容未完整载入')}
              </StatusNotice>
            ) : null}
          </td>
        );
      })}
    </tr>
  );

  return (
    <DialogSurface
      className="office-sheet-print"
      aria-modal={true}
      aria-label={interfaceCopy('打印预览')}
    >
      {pageRule ? <style>{pageRule}</style> : null}
      <div
        className={`office-sheet-print-pages${horizontalCentered ? ' is-horizontal-centered' : ''}${verticalCentered ? ' is-vertical-centered' : ''}`}
      >
        {/* headerFooter@oddHeader/oddFooter print above and below the sheet;
            the alignment codes are already stripped by printedHeaderFooter. */}
        {printedHeaderFooter(sheet.printHeaderFooter?.header, sheet.name) ? (
          <div className="office-sheet-print-header" style={headerFooterStyle}>
            {printedHeaderFooter(sheet.printHeaderFooter?.header, sheet.name)}
          </div>
        ) : null}
        <table
          className={`office-sheet-print-table${sheet.printOptions?.gridLines === false ? ' is-gridlines-hidden' : ''}`}
          aria-label={interfaceCopy('{{v0}} 打印区域', { v0: sheet.name })}
          // pageFit shrinks the sheet to its page count; absent falls back to
          // pageSetup@scale, which shrinks or enlarges the printed sheet (absent
          // keeps 100%). Zoom scales the whole table, columns and rows together.
          // pageSetup@blackAndWhite desaturates the print without changing the
          // saved colours. A right-to-left sheet prints right-to-left unless
          // printOptions@leftToRight overrides it, matching the grid.
          style={{
            ...(fitZoom !== undefined && fitZoom !== 1
              ? { zoom: fitZoom }
              : sheet.pageScale && sheet.pageScale !== 100
                ? { zoom: sheet.pageScale / 100 }
                : {}),
            ...(sheet.printBlackAndWhite ? { filter: 'grayscale(1)' } : {}),
            ...(sheet.rightToLeft && sheet.printOptions?.leftToRight !== true
              ? { direction: 'rtl' as const }
              : {})
          }}
        >
          <colgroup>
            {showHeadings ? <col /> : null}
            {columns.map((column) => {
              // A custom column width prints at its native size; absent falls
              // back to sheetFormatPr@defaultColWidth before the CSS min-width.
              const width =
                sheet.columnWidths?.[sheetColumnName(column)] ?? sheet.defaultColumnWidth;
              return (
                <col key={column} style={width ? { width: `${width * 7 + 5}px` } : undefined} />
              );
            })}
          </colgroup>
          {showHeadings || titleRows.length ? (
            <thead>
              {showHeadings ? (
                <tr>
                  <th />
                  {columns.map((column) => (
                    <th key={column} scope="col">
                      {sheetColumnName(column)}
                    </th>
                  ))}
                </tr>
              ) : null}
              {titleRows.map(renderRow)}
            </thead>
          ) : null}
          <tbody>{bodyRows.map(renderRow)}</tbody>
        </table>
        {/* Draft quality skips graphics, so a draft sheet prints no charts. */}
        {printedHeaderFooter(sheet.printHeaderFooter?.footer, sheet.name) ? (
          <div className="office-sheet-print-footer" style={headerFooterStyle}>
            {printedHeaderFooter(sheet.printHeaderFooter?.footer, sheet.name)}
          </div>
        ) : null}
        {!sheet.printDraft && sheet.charts?.length ? (
          <div className="office-sheet-print-charts" aria-label={interfaceCopy('图表')}>
            {sheet.charts.map((chart) =>
              chart.svg ? (
                <figure key={chart.chartId} className="office-sheet-print-chart">
                  <img
                    alt={
                      chart.dataSourceDeleted?.length || chart.titleSourceDeleted
                        ? `${chart.title || chart.name}（${interfaceCopy('数据源已删除')}：${[...(chart.titleSourceDeleted ? [interfaceCopy('标题')] : []), ...(chart.dataSourceDeleted ?? [])].join('、')}）`
                        : chart.title || chart.name
                    }
                    src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(chart.svg)}`}
                  />
                  {chart.title || chart.name ? (
                    <figcaption>{chart.title || chart.name}</figcaption>
                  ) : null}
                </figure>
              ) : null
            )}
          </div>
        ) : null}
      </div>
      <nav className="office-sheet-print-nav" aria-label={interfaceCopy('打印操作')}>
        <span>
          {interfaceCopy('{{v0}} 行 × {{v1}} 列', { v0: rows.length, v1: columns.length })}
        </span>
        {sheet.truncated ? (
          <StatusNotice as="span" tone="warning" role="status">
            {interfaceCopy('此处只包含已载入的区域，打印前请先载入完整表格。')}
          </StatusNotice>
        ) : null}
        <Button type="text" onClick={() => window.print()}>
          {interfaceCopy('打印')}
        </Button>
        <Button type="text" onClick={onClose}>
          {interfaceCopy('关闭预览')}
        </Button>
      </nav>
    </DialogSurface>
  );
}
