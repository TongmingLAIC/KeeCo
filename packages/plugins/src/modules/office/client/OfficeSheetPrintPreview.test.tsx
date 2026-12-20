import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { XlsxCellFormat, XlsxSheet } from '@keeco/shared/api/types/office';
import { OfficeSheetPrintPreview } from './OfficeSheetPrintPreview';

const sheet = {
  sheetId: 's1',
  name: '销售',
  rowCount: 2,
  columnCount: 2,
  window: { rowStart: 1, columnStart: 1, rowCount: 2, columnCount: 2 },
  cells: []
} as unknown as XlsxSheet;
const cells = new Map([
  ['A1', { value: '产品' }],
  ['B1', { value: '销量' }],
  ['A2', { value: '铅笔' }],
  ['B2', { value: '120' }]
]);
const cellFormat = (): XlsxCellFormat => ({});

beforeEach(() => {
  window.print = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('renders the loaded cells with column letters and row numbers, and prints', () => {
  const onClose = vi.fn();
  render(
    <OfficeSheetPrintPreview
      sheet={sheet}
      cells={cells}
      cellFormat={cellFormat}
      onClose={onClose}
    />
  );
  const dialog = screen.getByRole('dialog', { name: '打印预览' });
  expect(within(dialog).getByText('产品')).toBeTruthy();
  expect(within(dialog).getByText('铅笔')).toBeTruthy();
  expect(within(dialog).getByText('2 行 × 2 列')).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button', { name: '打印' }));
  expect(window.print).toHaveBeenCalledTimes(1);
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭预览' }));
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('notes a cell whose text was only partially loaded', () => {
  const truncated = new Map([
    ['A1', { value: '产品', truncated: true }],
    ['B1', { value: '销量' }]
  ]);
  render(
    <OfficeSheetPrintPreview
      sheet={sheet}
      cells={truncated}
      cellFormat={cellFormat}
      onClose={() => {}}
    />
  );
  const dialog = screen.getByRole('dialog', { name: '打印预览' });
  // A cell the engine could not load fully is flagged, matching the readers.
  expect(within(dialog).getByText('内容未完整载入')).toBeTruthy();
});

it('drops the headings and gridlines when the sheet turns them off for printing', () => {
  const onClose = vi.fn();
  render(
    <OfficeSheetPrintPreview
      sheet={{ ...sheet, printOptions: { headings: false, gridLines: false } } as XlsxSheet}
      cells={cells}
      cellFormat={cellFormat}
      onClose={onClose}
    />
  );
  const dialog = screen.getByRole('dialog', { name: '打印预览' });
  const table = within(dialog).getByRole('table');
  expect(table.classList.contains('is-gridlines-hidden')).toBe(true);
  expect(within(dialog).queryByRole('columnheader')).toBeNull();
  expect(dialog.querySelector('th[scope="row"]')).toBeNull();
  expect(within(dialog).getByText('铅笔')).toBeTruthy();
});

it('collapses a merged area into one spanning printed cell', () => {
  const onClose = vi.fn();
  render(
    <OfficeSheetPrintPreview
      sheet={{ ...sheet, mergedCells: ['A1:B1'] } as XlsxSheet}
      cells={new Map([['A1', { value: '合并标题' }]])}
      cellFormat={cellFormat}
      onClose={onClose}
    />
  );
  const dialog = screen.getByRole('dialog', { name: '打印预览' });
  const title = within(dialog).getByText('合并标题').closest('td') as HTMLTableCellElement;
  expect(title.colSpan).toBe(2);
  const firstBodyRow = dialog.querySelector('tbody tr') as HTMLElement;
  // A1 spans both columns, so the row shows only the spanning cell.
  expect(firstBodyRow.querySelectorAll('td')).toHaveLength(1);
});

it('sizes printed columns and rows by their stored widths and heights', () => {
  const onClose = vi.fn();
  render(
    <OfficeSheetPrintPreview
      sheet={{ ...sheet, columnWidths: { A: 20 }, rowHeights: { 1: 30 } } as XlsxSheet}
      cells={cells}
      cellFormat={cellFormat}
      onClose={onClose}
    />
  );
  const dialog = screen.getByRole('dialog', { name: '打印预览' });
  const cols = dialog.querySelectorAll('colgroup col');
  // First col is the row-number gutter; A is the first data column.
  expect((cols[1] as HTMLElement).style.width).toBe('145px');
  const firstBodyRow = dialog.querySelector('tbody tr') as HTMLElement;
  expect(firstBodyRow.style.height).toBe('30pt');
  // A 0 height is sheetFormatPr@zeroHeight collapsing a row, not a missing one.
  cleanup();
  const zeroed = render(
    <OfficeSheetPrintPreview
      sheet={{ ...sheet, rowHeights: { 1: 0 } } as XlsxSheet}
      cells={cells}
      cellFormat={cellFormat}
      onClose={onClose}
    />
  );
  const zeroRow = zeroed.container.querySelector('tbody tr') as HTMLElement;
  expect(zeroRow.style.height).toBe('0pt');
});

it('sizes a column by sheetFormatPr@defaultColWidth when it has no stored width', () => {
  const onClose = vi.fn();
  render(
    <OfficeSheetPrintPreview
      sheet={{ ...sheet, defaultColumnWidth: 12 } as XlsxSheet}
      cells={cells}
      cellFormat={cellFormat}
      onClose={onClose}
    />
  );
  const dialog = screen.getByRole('dialog', { name: '打印预览' });
  const cols = dialog.querySelectorAll('colgroup col');
  // 12 * 7 + 5 = 89px; A is the first data column after the row-number gutter.
  expect((cols[1] as HTMLElement).style.width).toBe('89px');
});

it('prints a cell with its Excel table style banding and header emphasis', () => {
  const onClose = vi.fn();
  const tabled = {
    ...sheet,
    rowCount: 3,
    columnCount: 2,
    window: { rowStart: 1, columnStart: 1, rowCount: 3, columnCount: 2 },
    tables: [
      {
        name: 'Sales',
        ref: 'A1:B3',
        style: 'TableStyleMedium2',
        headerRows: 1,
        totalRows: 0,
        rowStripes: true,
        columnStripes: false,
        firstColumn: false,
        lastColumn: false,
        styleRules: [
          { type: 'headerRow', size: 1, format: { bold: true, fillColor: '#112233' } },
          { type: 'firstRowStripe', size: 1, format: { fillColor: '#DDEEFF' } },
          { type: 'secondRowStripe', size: 1, format: { fillColor: '#FFFFFF' } }
        ]
      }
    ]
  } as unknown as XlsxSheet;
  render(
    <OfficeSheetPrintPreview
      sheet={tabled}
      cells={
        new Map([
          ['A1', { value: '产品' }],
          ['A2', { value: '铅笔' }],
          ['B2', { value: '120' }]
        ])
      }
      cellFormat={(address) => (address === 'B2' ? { fillColor: '#000001' } : {})}
      onClose={onClose}
    />
  );
  const dialog = screen.getByRole('dialog', { name: '打印预览' });
  // The header row inherits the table's header fill and weight.
  const headerText = within(dialog).getByText('产品');
  expect((headerText as HTMLElement).style.fontWeight).toBe('700');
  expect((headerText.closest('td') as HTMLTableCellElement).style.backgroundColor).toBe(
    'rgb(17, 34, 51)'
  );
  // The first body row falls on the first stripe.
  const stripe = within(dialog).getByText('铅笔').closest('td') as HTMLTableCellElement;
  expect(stripe.style.backgroundColor).toBe('rgb(221, 238, 255)');
  // A cell's own format overrides the table stripe it sits on.
  const overridden = within(dialog).getByText('120').closest('td') as HTMLTableCellElement;
  expect(overridden.style.backgroundColor).toBe('rgb(0, 0, 1)');
});

it('prints a cell with its double underline, strike and wrap', () => {
  const onClose = vi.fn();
  render(
    <OfficeSheetPrintPreview
      sheet={sheet}
      cells={new Map([['A1', { value: '合计' }]])}
      cellFormat={() => ({ doubleUnderline: true, strike: true, wrapText: true })}
      onClose={onClose}
    />
  );
  const dialog = screen.getByRole('dialog', { name: '打印预览' });
  const cell = within(dialog).getByText('合计');
  expect(cell.style.textDecorationLine).toContain('underline');
  expect(cell.style.textDecorationLine).toContain('line-through');
  expect(cell.style.textDecorationStyle).toBe('double');
  expect(cell.style.whiteSpace).toBe('pre-wrap');
});

it('shrinks a shrinkToFit cell onto one line at a smaller size', () => {
  const onClose = vi.fn();
  render(
    <OfficeSheetPrintPreview
      sheet={sheet}
      cells={new Map([['A1', { value: '一段很长的文字' }]])}
      cellFormat={() => ({ shrinkToFit: true, fontSizePt: 20 })}
      onClose={onClose}
    />
  );
  const dialog = screen.getByRole('dialog', { name: '打印预览' });
  const cell = within(dialog).getByText('一段很长的文字');
  expect(cell.style.whiteSpace).toBe('nowrap');
  // The stored 20pt font scales a step down, matching the reader's fitText.
  expect(cell.style.fontSize).toBe('17pt');
});

it('prints a number-formatted cell with its display text, not the raw value', () => {
  const onClose = vi.fn();
  render(
    <OfficeSheetPrintPreview
      sheet={sheet}
      cells={
        new Map([
          ['A1', { value: '45000', displayValue: '2023-03-15' }],
          ['B1', { value: '0.25', displayValue: '25%' }]
        ])
      }
      cellFormat={cellFormat}
      onClose={onClose}
    />
  );
  const dialog = screen.getByRole('dialog', { name: '打印预览' });
  expect(within(dialog).getByText('2023-03-15')).toBeTruthy();
  expect(within(dialog).getByText('25%')).toBeTruthy();
  expect(within(dialog).queryByText('45000')).toBeNull();
});

it('closes on Escape and prints on Ctrl+P without editing the file', () => {
  const onClose = vi.fn();
  render(
    <OfficeSheetPrintPreview
      sheet={sheet}
      cells={cells}
      cellFormat={cellFormat}
      onClose={onClose}
    />
  );
  fireEvent.keyDown(document, { key: 'p', ctrlKey: true });
  expect(window.print).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('applies the sheet page size, orientation and margins to the print page', () => {
  const landscape = {
    ...sheet,
    paperSize: 'A4',
    pageOrientation: 'landscape',
    pageMargins: { left: 0.5, right: 0.5, top: 0.75, bottom: 0.75 }
  } as unknown as XlsxSheet;
  const { container } = render(
    <OfficeSheetPrintPreview
      sheet={landscape}
      cells={cells}
      cellFormat={cellFormat}
      onClose={() => {}}
    />
  );
  const rule = container.querySelector('style')?.textContent ?? '';
  expect(rule).toContain('size: A4 landscape');
  expect(rule).toContain('margin: 0.75in 0.5in 0.75in 0.5in');
});

it('leaves the print page untouched when the sheet has no page setup', () => {
  const { container } = render(
    <OfficeSheetPrintPreview
      sheet={sheet}
      cells={cells}
      cellFormat={cellFormat}
      onClose={() => {}}
    />
  );
  expect(container.querySelector('style')).toBeNull();
});

it('scales the printed table by the sheet page scale', () => {
  const scaled = { ...sheet, pageScale: 80 } as unknown as XlsxSheet;
  const { container } = render(
    <OfficeSheetPrintPreview
      sheet={scaled}
      cells={cells}
      cellFormat={cellFormat}
      onClose={() => {}}
    />
  );
  const table = container.querySelector<HTMLTableElement>('.office-sheet-print-table')!;
  expect(table.style.zoom).toBe('0.8');
});

it('desaturates the printed table when the sheet prints in black and white', () => {
  const mono = { ...sheet, printBlackAndWhite: true } as unknown as XlsxSheet;
  const { container } = render(
    <OfficeSheetPrintPreview
      sheet={mono}
      cells={cells}
      cellFormat={cellFormat}
      onClose={() => {}}
    />
  );
  const table = container.querySelector<HTMLTableElement>('.office-sheet-print-table')!;
  expect(table.style.filter).toBe('grayscale(1)');
});

it('drops cell fills when the sheet prints in draft quality', () => {
  const draft = { ...sheet, printDraft: true } as unknown as XlsxSheet;
  const fill = (address: string): XlsxCellFormat =>
    address === 'A1' ? { fillColor: '#ff0000' } : {};
  const { container } = render(
    <OfficeSheetPrintPreview sheet={draft} cells={cells} cellFormat={fill} onClose={() => {}} />
  );
  const cell = [...container.querySelectorAll<HTMLTableCellElement>('td')].find(
    (td) => td.textContent === '产品'
  )!;
  expect(cell.style.backgroundColor).toBe('');
  // Normal quality keeps the same fill, so the draft branch is what drops it.
  const normal = render(
    <OfficeSheetPrintPreview sheet={sheet} cells={cells} cellFormat={fill} onClose={() => {}} />
  );
  const filled = [...normal.container.querySelectorAll<HTMLTableCellElement>('td')].find(
    (td) => td.textContent === '产品'
  )!;
  expect(filled.style.backgroundColor).not.toBe('');
});

it('blanks or dashes a printed error value from pageSetup@errors', () => {
  const errorCells = new Map([
    ['A1', { value: '#DIV/0!' }],
    ['B1', { value: '#N/A' }]
  ]);
  const blank = render(
    <OfficeSheetPrintPreview
      sheet={{ ...sheet, printErrors: 'blank' } as unknown as XlsxSheet}
      cells={errorCells}
      cellFormat={cellFormat}
      onClose={() => {}}
    />
  );
  const blankTexts = [...blank.container.querySelectorAll('td')].map((td) => td.textContent);
  expect(blankTexts).not.toContain('#DIV/0!');
  expect(blankTexts).not.toContain('#N/A');
  cleanup();
  const dash = render(
    <OfficeSheetPrintPreview
      sheet={{ ...sheet, printErrors: 'dash' } as unknown as XlsxSheet}
      cells={errorCells}
      cellFormat={cellFormat}
      onClose={() => {}}
    />
  );
  const dashTexts = [...dash.container.querySelectorAll('td')].map((td) => td.textContent);
  expect(dashTexts).toContain('--');
  // The default (displayed) keeps the error literal as the grid shows it.
  cleanup();
  const shown = render(
    <OfficeSheetPrintPreview
      sheet={sheet}
      cells={errorCells}
      cellFormat={cellFormat}
      onClose={() => {}}
    />
  );
  const shownTexts = [...shown.container.querySelectorAll('td')].map((td) => td.textContent);
  expect(shownTexts).toContain('#DIV/0!');
});

it('prints a deferred formula as its placeholder instead of the stale value', () => {
  const { container } = render(
    <OfficeSheetPrintPreview
      sheet={sheet}
      cells={new Map([['A1', { value: '99', calculation: 'deferred' }]])}
      cellFormat={cellFormat}
      onClose={() => {}}
    />
  );
  const texts = [...container.querySelectorAll('td')].map((td) => td.textContent);
  expect(texts).toContain('待重算');
  expect(texts).not.toContain('99');
});

it('prints the formula itself when the sheet shows formulas', () => {
  const shown = { ...sheet, showFormulas: true } as XlsxSheet;
  const { container } = render(
    <OfficeSheetPrintPreview
      sheet={shown}
      cells={new Map([['A1', { value: '3', formula: '1+2' }]])}
      cellFormat={cellFormat}
      onClose={() => {}}
    />
  );
  expect([...container.querySelectorAll('td')].map((td) => td.textContent)).toContain('=1+2');
});

it('shows a formula cell its formula on hover', () => {
  const { container } = render(
    <OfficeSheetPrintPreview
      sheet={sheet}
      cells={new Map([['A1', { value: '3', formula: '1+2' }]])}
      cellFormat={cellFormat}
      onClose={() => {}}
    />
  );
  // A formula cell prints its result but reveals the formula on hover, matching
  // the snapshot and read-only sheet.
  const td = [...container.querySelectorAll('td')].find((cell) => cell.textContent === '3')!;
  expect(td.getAttribute('title')).toBe('=1+2');
});

it('blanks a numeric zero when the sheet hides zeros', () => {
  const hidden = { ...sheet, showZeros: false } as XlsxSheet;
  const { container } = render(
    <OfficeSheetPrintPreview
      sheet={hidden}
      cells={new Map([['A1', { value: '0', rawValue: '0' }]])}
      cellFormat={cellFormat}
      onClose={() => {}}
    />
  );
  const texts = [...container.querySelectorAll('td')].map((td) => td.textContent);
  expect(texts).not.toContain('0');
});

it('drops the row-number column from the colgroup when headings are off', () => {
  const { container } = render(
    <OfficeSheetPrintPreview
      sheet={{ ...sheet, printOptions: { headings: false } } as XlsxSheet}
      cells={cells}
      cellFormat={cellFormat}
      onClose={() => {}}
    />
  );
  // Two printed columns, no row-number gutter: the colgroup must not carry an
  // extra leading <col> or every column width shifts by one.
  const cols = container.querySelectorAll('colgroup col');
  expect(cols.length).toBe(2);
  // No headings means no column-letter band either.
  expect(container.querySelector('thead')).toBeNull();
});

it('prints a right-to-left sheet right-to-left unless leftToRight overrides it', () => {
  const rtl = { ...sheet, rightToLeft: true } as XlsxSheet;
  const { container } = render(
    <OfficeSheetPrintPreview sheet={rtl} cells={cells} cellFormat={cellFormat} onClose={() => {}} />
  );
  const table = container.querySelector<HTMLTableElement>('.office-sheet-print-table')!;
  expect(table.style.direction).toBe('rtl');

  const forced = {
    ...sheet,
    rightToLeft: true,
    printOptions: { leftToRight: true }
  } as unknown as XlsxSheet;
  const overridden = render(
    <OfficeSheetPrintPreview
      sheet={forced}
      cells={cells}
      cellFormat={cellFormat}
      onClose={() => {}}
    />
  );
  const leftTable = overridden.container.querySelector<HTMLTableElement>(
    '.office-sheet-print-table'
  )!;
  expect(leftTable.style.direction).toBe('');
});

it('prints a cell with its indent, reading order and superscript', () => {
  const { container } = render(
    <OfficeSheetPrintPreview
      sheet={sheet}
      cells={new Map([['A1', { value: '注' }]])}
      cellFormat={() => ({ indent: 2, readingOrder: 2, vertAlign: 'superscript' })}
      onClose={() => {}}
    />
  );
  const cell = [...container.querySelectorAll<HTMLTableCellElement>('td')].find(
    (td) => td.textContent === '注'
  )!;
  // Indent, reading order and super/subscript all ride on the text span; a
  // superscript raises the run, not the whole cell box.
  const text = cell.querySelector('span') as HTMLSpanElement;
  expect(text.style.paddingInlineStart).toBe('6ch');
  expect(text.style.direction).toBe('rtl');
  expect(text.style.verticalAlign).toBe('super');
  expect(cell.style.verticalAlign).toBe('bottom');
});

it('prints a cell fill pattern and diagonal rule', () => {
  const { container } = render(
    <OfficeSheetPrintPreview
      sheet={sheet}
      cells={new Map([['A1', { value: '斜线' }]])}
      cellFormat={() => ({ fillPattern: 'lightUp', diagonalBorder: 'down' })}
      onClose={() => {}}
    />
  );
  const cell = [...container.querySelectorAll<HTMLTableCellElement>('td')].find(
    (td) => td.textContent === '斜线'
  )!;
  // The diagonal stroke layers over the fill pattern.
  expect(cell.style.backgroundImage).toContain('linear-gradient(');
  expect(cell.style.backgroundImage).toContain('repeating-linear-gradient(45deg');
});

it('prints a rotated cell through the shared rotated reading view', () => {
  const { container } = render(
    <OfficeSheetPrintPreview
      sheet={sheet}
      cells={new Map([['A1', { value: '旋转' }]])}
      cellFormat={() => ({ textRotation: 45 })}
      onClose={() => {}}
    />
  );
  expect(container.querySelector('[data-cell-rotation="45"]')).not.toBeNull();
});

it('repeats the print title rows on every page as a header block', () => {
  const titled = {
    ...sheet,
    rowCount: 3,
    window: { rowStart: 1, columnStart: 1, rowCount: 3, columnCount: 2 },
    printTitles: { rows: '1:1' }
  } as unknown as XlsxSheet;
  const { container } = render(
    <OfficeSheetPrintPreview
      sheet={titled}
      cells={
        new Map([
          ['A1', { value: '标题' }],
          ['A2', { value: '铅笔' }],
          ['B2', { value: '120' }]
        ])
      }
      cellFormat={cellFormat}
      onClose={() => {}}
    />
  );
  // The title row moves into the repeating header; the body holds the rest.
  const headerRows = [...container.querySelectorAll<HTMLElement>('thead tr')];
  // The first thead row is the column-letter band; the title row follows it.
  const titleRow = headerRows.at(-1)!;
  expect(titleRow.textContent).toContain('标题');
  const bodyRows = [...container.querySelectorAll<HTMLElement>('tbody tr')];
  expect(bodyRows.map((row) => row.textContent).join('|')).not.toContain('标题');
  expect(bodyRows.map((row) => row.textContent).join('|')).toContain('铅笔');
});

it('spans a merged area only over the columns that actually print', () => {
  // Column B is hidden, so it never reaches the page; a merge across A:C must
  // span the two printed columns, not the three in the stored range.
  const hiddenB = {
    ...sheet,
    window: { rowStart: 1, columnStart: 1, rowCount: 2, columnCount: 3 },
    mergedCells: ['A1:C1'],
    hiddenColumns: ['B']
  } as unknown as XlsxSheet;
  const { container } = render(
    <OfficeSheetPrintPreview
      sheet={hiddenB}
      cells={new Map([['A1', { value: '合并' }]])}
      cellFormat={cellFormat}
      onClose={() => {}}
    />
  );
  const title = [...container.querySelectorAll<HTMLTableCellElement>('td')].find(
    (td) => td.textContent === '合并'
  )!;
  expect(title.colSpan).toBe(2);
});

it('spans a merged area only over the rows that actually print', () => {
  // Row 2 is hidden, so it never reaches the page; a merge down A1:A3 must span
  // the two printed rows, not the three in the stored range.
  const hidden2 = {
    ...sheet,
    rowCount: 3,
    window: { rowStart: 1, columnStart: 1, rowCount: 3, columnCount: 1 },
    mergedCells: ['A1:A3'],
    hiddenRows: [2]
  } as unknown as XlsxSheet;
  const { container } = render(
    <OfficeSheetPrintPreview
      sheet={hidden2}
      cells={new Map([['A1', { value: '合并' }]])}
      cellFormat={cellFormat}
      onClose={() => {}}
    />
  );
  const title = [...container.querySelectorAll<HTMLTableCellElement>('td')].find(
    (td) => td.textContent === '合并'
  )!;
  expect(title.rowSpan).toBe(2);
});

it('prints the part of a merge whose anchor sits outside the print area', () => {
  // The merge A1:B3 starts above the print area A2:B3; Excel prints its A2:B3
  // part, so the visible anchor is A2, not the stored A1.
  const merged = {
    ...sheet,
    rowCount: 3,
    window: { rowStart: 1, columnStart: 1, rowCount: 3, columnCount: 2 },
    printArea: 'A2:B3',
    mergedCells: ['A1:B3']
  } as unknown as XlsxSheet;
  const { container } = render(
    <OfficeSheetPrintPreview
      sheet={merged}
      cells={new Map([['A1', { value: '合并' }]])}
      cellFormat={cellFormat}
      onClose={() => {}}
    />
  );
  const cell = [...container.querySelectorAll<HTMLTableCellElement>('td')].find(
    (td) => td.textContent === '合并'
  );
  expect(cell).toBeTruthy();
  expect(cell!.rowSpan).toBe(2);
  expect(cell!.colSpan).toBe(2);
});

it('repeats a print title row that sits above the print area', () => {
  const titled = {
    ...sheet,
    rowCount: 3,
    window: { rowStart: 1, columnStart: 1, rowCount: 3, columnCount: 2 },
    // The print area starts at row 2; the title row 1 still repeats.
    printArea: 'A2:B3',
    printTitles: { rows: '1:1' }
  } as unknown as XlsxSheet;
  const { container } = render(
    <OfficeSheetPrintPreview
      sheet={titled}
      cells={
        new Map([
          ['A1', { value: '标题' }],
          ['A2', { value: '铅笔' }],
          ['B2', { value: '120' }]
        ])
      }
      cellFormat={cellFormat}
      onClose={() => {}}
    />
  );
  const headerRows = [...container.querySelectorAll<HTMLElement>('thead tr')];
  expect(headerRows.at(-1)!.textContent).toContain('标题');
  const bodyRows = [...container.querySelectorAll<HTMLElement>('tbody tr')];
  expect(bodyRows.map((row) => row.textContent).join('|')).not.toContain('标题');
  expect(bodyRows.map((row) => row.textContent).join('|')).toContain('铅笔');
});

it('repeats the print title columns at the left of the printed sheet', () => {
  const titled = {
    ...sheet,
    window: { rowStart: 1, columnStart: 1, rowCount: 2, columnCount: 3 },
    // The print area starts at B, so Excel still repeats the title column A.
    printArea: 'B1:C2',
    printTitles: { columns: 'A:A' }
  } as unknown as XlsxSheet;
  const { container } = render(
    <OfficeSheetPrintPreview
      sheet={titled}
      cells={
        new Map([
          ['A1', { value: '序号' }],
          ['A2', { value: '1' }],
          ['B1', { value: '产品' }],
          ['B2', { value: '铅笔' }],
          ['C1', { value: '销量' }],
          ['C2', { value: '120' }]
        ])
      }
      cellFormat={cellFormat}
      onClose={() => {}}
    />
  );
  // Column A sits left of the print area and repeats as the first column.
  const headerCells = [...container.querySelectorAll('thead tr')]
    .flatMap((row) => [...row.querySelectorAll('th')])
    .map((cell) => cell.textContent);
  expect(headerCells).toContain('A');
  const bodyRows = [...container.querySelectorAll<HTMLTableRowElement>('tbody tr')];
  // cells[0] is the row-number header; the repeated title column follows it.
  expect(bodyRows[0]!.cells[1]!.textContent).toContain('序号');
  expect(bodyRows[1]!.cells[1]!.textContent).toContain('1');
  // The print area's own columns still print after the repeated title column.
  expect(bodyRows[0]!.textContent).toContain('产品');
  expect(bodyRows[0]!.textContent).toContain('销量');
});

it('warns when the sheet is only partially loaded before printing', () => {
  render(
    <OfficeSheetPrintPreview
      sheet={{ ...sheet, truncated: true } as XlsxSheet}
      cells={cells}
      cellFormat={cellFormat}
      onClose={() => {}}
    />
  );
  const dialog = screen.getByRole('dialog', { name: '打印预览' });
  expect(within(dialog).getByText(/只包含已载入的区域/)).toBeTruthy();
  // A fully loaded sheet shows no such warning.
  cleanup();
  const second = render(
    <OfficeSheetPrintPreview
      sheet={sheet}
      cells={cells}
      cellFormat={cellFormat}
      onClose={() => {}}
    />
  );
  expect(second.container.textContent).not.toContain('只包含已载入的区域');
});

it('drops charts when the sheet prints in draft quality', () => {
  const charted = {
    ...sheet,
    printDraft: true,
    charts: [
      {
        chartId: 'rId1',
        name: 'Chart 1',
        title: '销量',
        row: 1,
        column: 1,
        offsetX: 0,
        offsetY: 0,
        svg: '<svg xmlns="http://www.w3.org/2000/svg"></svg>'
      }
    ]
  } as unknown as XlsxSheet;
  const { container } = render(
    <OfficeSheetPrintPreview
      sheet={charted}
      cells={cells}
      cellFormat={cellFormat}
      onClose={() => {}}
    />
  );
  // Draft quality skips graphics, so the chart gallery is omitted.
  expect(container.querySelector('.office-sheet-print-charts')).toBeNull();
});

it('prints a sheet chart below the value grid', () => {
  const charted = {
    ...sheet,
    charts: [
      {
        chartId: 'rId1',
        name: 'Chart 1',
        title: '销量',
        row: 1,
        column: 1,
        offsetX: 0,
        offsetY: 0,
        svg: '<svg xmlns="http://www.w3.org/2000/svg"></svg>'
      }
    ]
  } as unknown as XlsxSheet;
  const { container } = render(
    <OfficeSheetPrintPreview
      sheet={charted}
      cells={cells}
      cellFormat={cellFormat}
      onClose={() => {}}
    />
  );
  const gallery = container.querySelector('.office-sheet-print-charts') as HTMLElement;
  expect(gallery).toBeTruthy();
  const image = gallery.querySelector('img') as HTMLImageElement;
  expect(image.getAttribute('alt')).toBe('销量');
  expect(image.getAttribute('src')?.startsWith('data:image/svg+xml')).toBe(true);
  expect(gallery.textContent).toContain('销量');
});

it('names the deleted chart sources in the printed chart label', () => {
  const charted = {
    ...sheet,
    charts: [
      {
        chartId: 'rId1',
        name: 'Chart 1',
        title: '销量',
        row: 1,
        column: 1,
        offsetX: 0,
        offsetY: 0,
        svg: '<svg xmlns="http://www.w3.org/svg"></svg>',
        titleSourceDeleted: true,
        dataSourceDeleted: ['系列 1', '系列 2']
      }
    ]
  } as unknown as XlsxSheet;
  const { container } = render(
    <OfficeSheetPrintPreview
      sheet={charted}
      cells={cells}
      cellFormat={cellFormat}
      onClose={() => {}}
    />
  );
  const image = container.querySelector('.office-sheet-print-charts img') as HTMLImageElement;
  // The print label names the deleted sources, matching the grid's chart label.
  expect(image.getAttribute('alt')).toBe('销量（数据源已删除：标题、系列 1、系列 2）');
});

it('starts a new page after a manual row page break', () => {
  const broken = {
    ...sheet,
    rowCount: 3,
    window: { rowStart: 1, columnStart: 1, rowCount: 3, columnCount: 2 },
    rowPageBreaks: [2]
  } as unknown as XlsxSheet;
  const { container } = render(
    <OfficeSheetPrintPreview
      sheet={broken}
      cells={cells}
      cellFormat={cellFormat}
      onClose={() => {}}
    />
  );
  const bodyRows = [...container.querySelectorAll<HTMLElement>('tbody tr')];
  expect(bodyRows[1]!.style.breakAfter).toBe('page');
  expect(bodyRows[0]!.style.breakAfter).toBe('');
});

it('starts a new page before a manual column page break', () => {
  const broken = {
    ...sheet,
    rowCount: 2,
    columnCount: 3,
    window: { rowStart: 1, columnStart: 1, rowCount: 2, columnCount: 3 },
    columnPageBreaks: [2]
  } as unknown as XlsxSheet;
  const grid = new Map([
    ['A1', { value: 'A1' }],
    ['B1', { value: 'B1' }],
    ['C1', { value: 'C1' }],
    ['A2', { value: 'A2' }],
    ['B2', { value: 'B2' }],
    ['C2', { value: 'C2' }]
  ]);
  const { container } = render(
    <OfficeSheetPrintPreview
      sheet={broken}
      cells={grid}
      cellFormat={cellFormat}
      onClose={() => {}}
    />
  );
  const firstBodyRow = container.querySelector<HTMLElement>('tbody tr')!;
  const cellsInRow = [...firstBodyRow.querySelectorAll<HTMLElement>('td')];
  // Column B starts a new page; column A stays on the first page.
  expect(cellsInRow[0]!.style.breakBefore).toBe('');
  expect(cellsInRow[1]!.style.breakBefore).toBe('page');
  expect(cellsInRow[2]!.style.breakBefore).toBe('');
});

it('skips hidden rows and columns, including auto-filter-hidden rows', () => {
  const hidden = {
    ...sheet,
    rowCount: 3,
    columnCount: 3,
    window: { rowStart: 1, columnStart: 1, rowCount: 3, columnCount: 3 },
    hiddenRows: [2],
    hiddenColumns: ['B']
  } as unknown as XlsxSheet;
  const grid = new Map([
    ['A1', { value: 'A1' }],
    ['B1', { value: 'B1' }],
    ['C1', { value: 'C1' }],
    ['A2', { value: 'A2' }],
    ['A3', { value: 'A3' }]
  ]);
  const { container } = render(
    <OfficeSheetPrintPreview
      sheet={hidden}
      cells={grid}
      cellFormat={cellFormat}
      onClose={() => {}}
    />
  );
  const texts = [...container.querySelectorAll('td')].map((td) => td.textContent);
  // Hidden row 2 and column B never print.
  expect(texts).toContain('A1');
  expect(texts).toContain('C1');
  expect(texts).toContain('A3');
  expect(texts).not.toContain('B1');
  expect(texts).not.toContain('A2');
  // The visible-count label reflects what actually prints.
  expect(screen.getByText('2 行 × 2 列')).toBeTruthy();
});

it('prints only the saved print area, not the whole loaded window', () => {
  const windowed = {
    ...sheet,
    rowCount: 5,
    columnCount: 5,
    printArea: 'B2:C3',
    window: { rowStart: 1, columnStart: 1, rowCount: 5, columnCount: 5 }
  } as unknown as XlsxSheet;
  const wide = new Map([
    ['A1', { value: 'A1' }],
    ['B2', { value: 'B2' }],
    ['C3', { value: 'C3' }],
    ['E5', { value: 'E5' }]
  ]);
  const { container } = render(
    <OfficeSheetPrintPreview
      sheet={windowed}
      cells={wide}
      cellFormat={cellFormat}
      onClose={() => {}}
    />
  );
  const texts = [...container.querySelectorAll('td')].map((td) => td.textContent);
  expect(texts).toContain('B2');
  expect(texts).toContain('C3');
  // Cells outside B2:C3 never print.
  expect(texts).not.toContain('A1');
  expect(texts).not.toContain('E5');
});

it('prints a linked cell as a link with its target as the tooltip', () => {
  const onClose = vi.fn();
  render(
    <OfficeSheetPrintPreview
      sheet={sheet}
      cells={
        new Map([
          ['A1', { value: '官网', hyperlink: 'https://example.com' }],
          ['B1', { value: '销量' }]
        ])
      }
      cellFormat={cellFormat}
      onClose={onClose}
    />
  );
  const dialog = screen.getByRole('dialog', { name: '打印预览' });
  const link = within(dialog).getByText('官网') as HTMLSpanElement;
  // The link reads as a link in print, matching the grid/snapshot/reader.
  expect(link.style.textDecorationLine).toBe('underline');
  expect(link.title).toBe('https://example.com');
  // A plain cell keeps no link decoration.
  const plain = within(dialog).getByText('销量') as HTMLSpanElement;
  expect(plain.style.textDecorationLine).toBe('');
  expect(plain.title).toBe('');
});

it('aligns the printed area left by default and centers it when horizontalCentered is set', () => {
  const onClose = vi.fn();
  const { rerender } = render(
    <OfficeSheetPrintPreview
      sheet={sheet}
      cells={cells}
      cellFormat={cellFormat}
      onClose={onClose}
    />
  );
  const pages = () =>
    screen
      .getByRole('dialog', { name: '打印预览' })
      .querySelector<HTMLElement>('.office-sheet-print-pages')!;
  // Excel's default aligns the print area to the left margin, not the page center.
  expect(pages().classList.contains('is-horizontal-centered')).toBe(false);
  rerender(
    <OfficeSheetPrintPreview
      sheet={{ ...sheet, printOptions: { horizontalCentered: true } } as XlsxSheet}
      cells={cells}
      cellFormat={cellFormat}
      onClose={onClose}
    />
  );
  // printOptions@horizontalCentered centers the printed area on the page.
  expect(pages().classList.contains('is-horizontal-centered')).toBe(true);
});

it('centers the printed area vertically when verticalCentered is set', () => {
  const onClose = vi.fn();
  const { rerender } = render(
    <OfficeSheetPrintPreview
      sheet={sheet}
      cells={cells}
      cellFormat={cellFormat}
      onClose={onClose}
    />
  );
  const pages = () =>
    screen
      .getByRole('dialog', { name: '打印预览' })
      .querySelector<HTMLElement>('.office-sheet-print-pages')!;
  // Excel's default aligns the print area to the top margin.
  expect(pages().classList.contains('is-vertical-centered')).toBe(false);
  rerender(
    <OfficeSheetPrintPreview
      sheet={{ ...sheet, printOptions: { verticalCentered: true } } as XlsxSheet}
      cells={cells}
      cellFormat={cellFormat}
      onClose={onClose}
    />
  );
  // printOptions@verticalCentered centers the printed area on the page vertically.
  expect(pages().classList.contains('is-vertical-centered')).toBe(true);
});

it('prints the saved header and footer text above and below the sheet', () => {
  const onClose = vi.fn();
  render(
    <OfficeSheetPrintPreview
      sheet={
        {
          ...sheet,
          printHeaderFooter: { header: '&C季度报告 &A', footer: '内部资料' }
        } as XlsxSheet
      }
      cells={cells}
      cellFormat={cellFormat}
      onClose={onClose}
    />
  );
  const dialog = screen.getByRole('dialog', { name: '打印预览' });
  // The sheet-name code expands to the tab name; the remaining Excel header
  // codes are stripped because the browser paginates the preview itself.
  expect(within(dialog).getByText('季度报告 销售')).toBeTruthy();
  expect(within(dialog).getByText('内部资料')).toBeTruthy();
});

it('strips the Excel header font and style codes from the printed text', () => {
  const onClose = vi.fn();
  render(
    <OfficeSheetPrintPreview
      sheet={
        {
          ...sheet,
          printHeaderFooter: {
            header: '&"Arial,Bold"&14机密&B&C &A',
            footer: '&KFF0000&U内部&T'
          }
        } as XlsxSheet
      }
      cells={cells}
      cellFormat={cellFormat}
      onClose={onClose}
    />
  );
  const dialog = screen.getByRole('dialog', { name: '打印预览' });
  // Font name/style, size, bold, underline, colour and time codes drop; only
  // the sheet-name expansion and the literal text print.
  expect(within(dialog).getByText('机密 销售')).toBeTruthy();
  expect(within(dialog).getByText('内部')).toBeTruthy();
});

it('strips the double-underline and subscript header codes', () => {
  const onClose = vi.fn();
  render(
    <OfficeSheetPrintPreview
      sheet={
        {
          ...sheet,
          // &E is double underline and &Y is subscript; neither carries text.
          printHeaderFooter: { header: '&E双下划线&Y下标&C报表' }
        } as XlsxSheet
      }
      cells={cells}
      cellFormat={cellFormat}
      onClose={onClose}
    />
  );
  const dialog = screen.getByRole('dialog', { name: '打印预览' });
  expect(within(dialog).getByText('双下划线下标报表')).toBeTruthy();
  expect(dialog.textContent).not.toContain('&E');
  expect(dialog.textContent).not.toContain('&Y');
});

it('drops the header image placeholder code from the printed text', () => {
  const onClose = vi.fn();
  render(
    <OfficeSheetPrintPreview
      sheet={
        {
          ...sheet,
          // &G stands for an embedded header image, which a text preview cannot
          // draw; it must not leak as the literal &G.
          printHeaderFooter: { header: '&L&G&C报告' }
        } as XlsxSheet
      }
      cells={cells}
      cellFormat={cellFormat}
      onClose={onClose}
    />
  );
  const dialog = screen.getByRole('dialog', { name: '打印预览' });
  expect(within(dialog).getByText('报告')).toBeTruthy();
  expect(dialog.textContent).not.toContain('&G');
});

it('scales the header with the page unless the sheet turns scaling off', () => {
  const onClose = vi.fn();
  const { rerender } = render(
    <OfficeSheetPrintPreview
      sheet={
        {
          ...sheet,
          pageScale: 80,
          printHeaderFooter: { header: '报表' }
        } as XlsxSheet
      }
      cells={cells}
      cellFormat={cellFormat}
      onClose={onClose}
    />
  );
  const dialog = screen.getByRole('dialog', { name: '打印预览' });
  const header = within(dialog).getByText('报表');
  expect(header.style.zoom).toBe('0.8');
  rerender(
    <OfficeSheetPrintPreview
      sheet={
        {
          ...sheet,
          pageScale: 80,
          printHeaderScalesWithDoc: false,
          printHeaderAlignWithMargins: false,
          printHeaderFooter: { header: '报表' }
        } as XlsxSheet
      }
      cells={cells}
      cellFormat={cellFormat}
      onClose={onClose}
    />
  );
  const unscaled = within(dialog).getByText('报表');
  expect(unscaled.style.zoom).toBe('');
  expect(unscaled.style.padding).toBe('0px');
});

it('prefers fit-to-page over a manual scale when both are set', () => {
  const onClose = vi.fn();
  // Excel ignores pageSetup@scale while fitToPage is on; the engine only emits
  // pageFit when fitToPage is set, so the fit must win over a stale scale.
  const both = {
    ...sheet,
    columnCount: 20,
    window: { rowStart: 1, columnStart: 1, rowCount: 2, columnCount: 20 },
    pageFit: { width: 1, height: 0 },
    pageScale: 150
  } as XlsxSheet;
  render(
    <OfficeSheetPrintPreview sheet={both} cells={cells} cellFormat={cellFormat} onClose={onClose} />
  );
  const dialog = screen.getByRole('dialog', { name: '打印预览' });
  const table = within(dialog).getByRole('table');
  // A 150% scale would zoom to 1.5; the fit shrinks a wide sheet below 1.
  expect(Number(table.style.zoom)).toBeLessThan(1);
});

it('scales the header with the fit-to-page zoom', () => {
  const onClose = vi.fn();
  // fitToPage scales the whole print output; with scaleWithDoc on (default),
  // the header shrinks with the table rather than staying at its full size.
  const both = {
    ...sheet,
    columnCount: 20,
    window: { rowStart: 1, columnStart: 1, rowCount: 2, columnCount: 20 },
    pageFit: { width: 1, height: 0 },
    printHeaderFooter: { header: '报表' }
  } as XlsxSheet;
  render(
    <OfficeSheetPrintPreview sheet={both} cells={cells} cellFormat={cellFormat} onClose={onClose} />
  );
  const dialog = screen.getByRole('dialog', { name: '打印预览' });
  const header = within(dialog).getByText('报表');
  const table = within(dialog).getByRole('table');
  expect(header.style.zoom).toBe(table.style.zoom);
});

it('scales a fit-to-page sheet so it fits the requested page count', () => {
  const onClose = vi.fn();
  const wide = {
    ...sheet,
    columnCount: 20,
    window: { rowStart: 1, columnStart: 1, rowCount: 2, columnCount: 20 },
    pageFit: { width: 1, height: 0 }
  } as XlsxSheet;
  render(
    <OfficeSheetPrintPreview sheet={wide} cells={cells} cellFormat={cellFormat} onClose={onClose} />
  );
  const dialog = screen.getByRole('dialog', { name: '打印预览' });
  const table = within(dialog).getByRole('table');
  const zoom = Number(table.style.zoom);
  expect(zoom).toBeGreaterThan(0.1);
  expect(zoom).toBeLessThan(1);
});
