import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { XlsxSheet } from '@keeco/shared/api/types/office';
import { MobileWorkbook } from './MobileWorkbook';
import { sheetColumnName } from './officeSheetEditing';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const sheet: XlsxSheet = {
  sheetId: 'report',
  name: '周报',
  rowCount: 50,
  columnCount: 11,
  cells: [
    { cell: 'A1', value: '周一' },
    { cell: 'K50', value: '周末' }
  ]
};
const rect = (top: number, height: number, left = 0, width = 320) =>
  ({ top, bottom: top + height, height, left, right: left + width, width }) as DOMRect;

it('reads complete worksheets in order, using a title only for multiple sheets', () => {
  const read = vi.fn();
  const view = render(<MobileWorkbook sheets={[sheet]} readWindow={read} />);
  expect(screen.getByText('周末')).toBeTruthy();
  expect(screen.queryByRole('heading')).toBeNull();
  const other = { ...sheet, name: '汇总', sheetId: 'summary' };
  view.rerender(<MobileWorkbook sheets={[sheet, other]} readWindow={read} />);
  expect(screen.getAllByRole('heading').map((h) => h.textContent)).toEqual(['周报', '汇总']);
  expect(read).not.toHaveBeenCalled();
  expect(screen.queryByRole('button')).toBeNull();
});

it('loads only adjacent sheet windows on scroll and keeps their formatting and hidden axes', async () => {
  const catalog = { ...sheet, rowCount: 1048576, columnCount: 16384, cells: [] };
  const read = vi.fn(async (current: XlsxSheet, row: number, column: number) => ({
    ...current,
    window: { rowStart: row, columnStart: column, rowCount: 40, columnCount: 10 },
    hiddenRows: [row + 1],
    hiddenColumns: [sheetColumnName(column + 1)],
    cells: [
      {
        cell: sheetColumnName(column) + row,
        value: '数据' + row + '-' + column,
        format: { bold: true }
      },
      { cell: sheetColumnName(column) + (row + 1), value: '隐藏行' },
      { cell: sheetColumnName(column + 1) + row, value: '隐藏列' }
    ]
  }));
  const { container } = render(<MobileWorkbook sheets={[catalog]} readWindow={read} partial />);
  const table = await screen.findByRole('table', { name: sheet.name });
  const pane = container.querySelector<HTMLElement>('.office-mobile-sheet')!;
  const book = pane.closest<HTMLElement>('.office-mobile-workbook')!;
  expect(read).toHaveBeenCalledTimes(1);
  expect(table.querySelectorAll('td').length).toBeLessThanOrEqual(400);
  book.getBoundingClientRect = () => rect(0, 600);
  pane.getBoundingClientRect = () =>
    rect(-book.scrollTop, table.querySelectorAll('tbody tr').length * 40);
  Object.defineProperty(book, 'clientHeight', { value: 600 });
  Object.defineProperties(pane, {
    clientWidth: { value: 320 },
    scrollWidth: { get: () => table.querySelectorAll('col').length * 70 }
  });
  fireEvent.scroll(book, { target: { scrollTop: 930 } });
  expect((await screen.findByText('数据41-1')).style.fontWeight).toBe('700');
  fireEvent.scroll(pane, { target: { scrollLeft: 380 } });
  await screen.findByText('数据41-11');
  expect(read.mock.calls.map(([, r, c]) => [r, c])).toEqual([
    [1, 1],
    [41, 1],
    [1, 11],
    [41, 11]
  ]);
  expect(within(table).getByText('数据1-1')).toBeTruthy();
  expect(screen.queryByText('隐藏行')).toBeNull();
  expect(screen.queryByText('隐藏列')).toBeNull();
});

it.each(['vertical', 'horizontal'])(
  'restores evicted cells and preserves the %s scroll anchor',
  async (axis) => {
    const vertical = axis === 'vertical';
    const catalog = {
      ...sheet,
      rowCount: vertical ? 160 : 1,
      columnCount: vertical ? 1 : 40,
      cells: []
    };
    const read = async (current: XlsxSheet, row: number, column: number) => ({
      ...current,
      window: { rowStart: row, columnStart: column, rowCount: 40, columnCount: 10 },
      cells: [{ cell: sheetColumnName(column) + row, value: '数据' + (vertical ? row : column) }]
    });
    render(<MobileWorkbook sheets={[catalog]} readWindow={read} partial />);
    const table = await screen.findByRole('table');
    const pane = table.closest<HTMLElement>('.office-mobile-sheet')!;
    const book = pane.closest<HTMLElement>('.office-mobile-workbook')!;
    book.getBoundingClientRect = () => rect(0, 600);
    pane.getBoundingClientRect = () =>
      rect(-book.scrollTop, table.querySelectorAll('tbody tr').length * 40);
    Object.defineProperty(book, 'clientHeight', { value: 600 });
    Object.defineProperties(pane, {
      clientWidth: { value: 320 },
      scrollWidth: { get: () => table.querySelectorAll('col').length * 70 }
    });
    vi.spyOn(HTMLTableRowElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLTableRowElement
    ) {
      return rect(this.sectionRowIndex * 40 - book.scrollTop, 40);
    });
    vi.spyOn(HTMLTableCellElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLTableCellElement
    ) {
      return rect(
        0,
        40,
        Array.from(this.parentElement!.children).indexOf(this) * 70 - pane.scrollLeft,
        70
      );
    });
    const node = vertical ? book : pane;
    const offset = vertical ? 'scrollTop' : 'scrollLeft';
    const size = vertical ? 1600 : 700;
    for (let i = 1; i <= 3; i++) {
      fireEvent.scroll(node, { target: { [offset]: size * i - (vertical ? 600 : 250) } });
      await screen.findByText('数据' + (i * (vertical ? 40 : 10) + 1));
    }
    expect(screen.queryByText('数据1')).toBeNull();
    expect(node[offset]).toBe(size * 2 - (vertical ? 600 : 250));
    fireEvent.scroll(node, { target: { [offset]: 10 } });
    await screen.findByText('数据1');
    expect(node[offset]).toBe(size + 10);
  }
);

it('offers retry when a returned window misses required cells', async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce({
      ...sheet,
      window: { rowStart: 41, columnStart: 1, rowCount: 10, columnCount: 10 }
    })
    .mockResolvedValueOnce({
      ...sheet,
      window: { rowStart: 1, columnStart: 1, rowCount: 40, columnCount: 10 }
    });
  render(<MobileWorkbook sheets={[{ ...sheet, cells: [] }]} readWindow={read} partial />);
  await screen.findByRole('alert');
  expect(screen.queryByRole('table')).toBeNull();
  fireEvent.click(screen.getByRole('button'));
  await screen.findByText('周一');
});
