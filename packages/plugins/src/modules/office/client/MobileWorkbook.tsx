import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button, ContentState, StatusNotice } from '@keeco/components/basic';
import type { XlsxSheet } from '@keeco/shared/api/types/office';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { SheetReader } from './OfficeReadOnlyPreview';
import { sheetColumnName } from './officeSheetEditing';
import { sheetCellPosition, sheetWindowCovers } from './officeSheetWindow';
import './MobileWorkbook.css';

type ReadWindow = (
  sheet: XlsxSheet,
  row: number,
  column: number,
  signal: AbortSignal
) => Promise<XlsxSheet>;
type Bounds = { firstRow: number; lastRow: number; firstColumn: number; lastColumn: number };
type Page = { row: number; column: number; data: XlsxSheet };
const rows = 40;
const columns = 10;
const start: Bounds = { firstRow: 1, lastRow: 1, firstColumn: 1, lastColumn: 1 };

function needsWindowing(sheet: XlsxSheet) {
  // The reader builds a cell at every intersection, even for sparse inputs.
  const limit = 9 * rows * columns;
  if (sheet.rowCount * (sheet.columnCount ?? columns) <= limit) return false;
  const usedRows = new Set<number>();
  const usedColumns = new Set<number>();
  for (const cell of sheet.cells) {
    const position = sheetCellPosition(cell.cell);
    if (!position) continue;
    usedRows.add(position.row);
    usedColumns.add(position.column);
    if (usedRows.size * usedColumns.size > limit) return true;
  }
  return false;
}

function joinPages(sheet: XlsxSheet, pages: Page[], bounds: Bounds) {
  const { firstRow, firstColumn } = bounds;
  const endRow = Math.min(sheet.rowCount + 1, bounds.lastRow + rows);
  const endColumn = Math.min((sheet.columnCount ?? columns) + 1, bounds.lastColumn + columns);
  const cells = new Map<string, XlsxSheet['cells'][number]>();
  // SheetReader derives its axes from the cell addresses. Keep gaps in sparse
  // windows without allocating every possible row × column in the workbook.
  for (let row = firstRow; row < endRow; row++) {
    const cell = sheetColumnName(firstColumn) + row;
    cells.set(cell, { cell, value: '' });
  }
  for (let column = firstColumn; column < endColumn; column++) {
    const cell = sheetColumnName(column) + firstRow;
    cells.set(cell, { cell, value: '' });
  }
  const sources = [...new Set(pages.map((page) => page.data))];
  const hiddenRows = new Set(sheet.hiddenRows);
  const hiddenColumns = new Set(sheet.hiddenColumns);
  const columnWidths = { ...sheet.columnWidths };
  const rowHeights = { ...sheet.rowHeights };
  for (const data of sources) {
    Object.assign(columnWidths, data.columnWidths);
    Object.assign(rowHeights, data.rowHeights);
    for (const row of data.hiddenRows ?? []) hiddenRows.add(row);
    for (const column of data.hiddenColumns ?? []) hiddenColumns.add(column);
    for (const cell of data.cells) {
      const p = sheetCellPosition(cell.cell);
      if (
        p &&
        p.row >= firstRow &&
        p.row < endRow &&
        p.column >= firstColumn &&
        p.column < endColumn
      )
        cells.set(cell.cell, cell);
    }
  }
  return {
    ...sheet,
    ...sources[0],
    cells: [...cells.values()],
    rowHeights,
    columnWidths,
    hiddenRows: [...hiddenRows],
    hiddenColumns: [...hiddenColumns]
  };
}

function WindowedSheet({
  sheet,
  partial,
  readWindow
}: {
  sheet: XlsxSheet;
  partial: boolean;
  readWindow: ReadWindow;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const [bounds, setBounds] = useState<Bounds>();
  const [loaded, setLoaded] = useState<{ bounds: Bounds; pages: Page[] }>();
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const shown = useMemo(
    () => loaded && joinPages(sheet, loaded.pages, loaded.bounds),
    [loaded, sheet]
  );
  const table = useMemo(() => shown && <SheetReader sheet={shown} />, [shown]);
  const anchor = useRef<{ row?: DOMRect; column?: DOMRect; tr?: Element; col?: Element }>({});
  const pending = bounds !== loaded?.bounds;

  useEffect(() => {
    if (!bounds || !pending) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function load(next: Bounds) {
      const pages: Page[] = [];
      for (let row = next.firstRow; row <= next.lastRow; row += rows) {
        for (let column = next.firstColumn; column <= next.lastColumn; column += columns) {
          const cached = loaded?.pages.find((page) => page.row === row && page.column === column);
          const rowCount = Math.min(rows, sheet.rowCount - row + 1);
          const columnCount = Math.min(columns, (sheet.columnCount ?? columns) - column + 1);
          const covers = (data: XlsxSheet) =>
            sheetWindowCovers(data, true, row, column, rowCount, columnCount);
          const covered = !partial || covers(sheet);
          const data =
            cached?.data ?? (covered ? sheet : await readWindow(sheet, row, column, signal));
          if (signal.aborted) return;
          if (data.sheetId !== sheet.sheetId || (!covered && !covers(data))) throw new Error();
          pages.push({ row, column, data });
        }
      }
      const node = scroller.current;
      if (!node) return;
      if (loaded) {
        // Retained rows and columns keep their DOM identities as the oldest
        // windows leave the table. Anchor the viewport to their actual sizes.
        const top = node.closest('.office-mobile-workbook')!.getBoundingClientRect().top;
        const { left, right } = node.getBoundingClientRect();
        const tr = [...node.querySelectorAll('tbody tr')].find(
          (row) => row.getBoundingClientRect().bottom > top
        );
        // WebKit reports an empty rect for <col>. Measure a retained cell instead.
        const line = node.querySelector('thead tr') ?? tr;
        const col = Array.from(line?.querySelectorAll('th[scope="col"], td') ?? []).find(
          (column) => {
            const rect = column.getBoundingClientRect();
            return rect.right > left && rect.left < right;
          }
        );
        if (tr) anchor.current = { tr, row: tr.getBoundingClientRect() };
        if (col) Object.assign(anchor.current, { col, column: col.getBoundingClientRect() });
      }
      setError(false);
      setLoaded({ bounds: next, pages });
    }
    void load(bounds).catch(() => {
      if (!signal.aborted) setError(true);
    });
    return () => controller.abort();
  }, [bounds, loaded, partial, pending, readWindow, retry, sheet]);

  useLayoutEffect(() => {
    const node = scroller.current;
    const book = node?.closest<HTMLElement>('.office-mobile-workbook');
    if (!node || !book || pending) return;
    const { tr, row, col, column } = anchor.current;
    if (tr?.isConnected && row) book.scrollTop += tr.getBoundingClientRect().top - row.top;
    if (col?.isConnected && column)
      node.scrollLeft += col.getBoundingClientRect().left - column.left;
    anchor.current = {};
    const measure = () => {
      const outer = book.getBoundingClientRect();
      const rect = node.getBoundingClientRect();
      if (rect.top > outer.bottom + 120 || rect.bottom < outer.top - 120) return;
      if (!bounds) return setBounds(start);
      const { firstRow, lastRow, firstColumn, lastColumn } = bounds;
      const nearBottom = rect.bottom <= outer.bottom + 120;
      const nearEnd = node.scrollWidth - node.clientWidth - Math.abs(node.scrollLeft) < 80;
      if (book.clientHeight && nearBottom && lastRow + rows <= sheet.rowCount) {
        setBounds({
          ...bounds,
          lastRow: lastRow + rows,
          firstRow: Math.max(firstRow, lastRow - rows)
        });
      } else if (book.clientHeight && !nearBottom && rect.top >= outer.top - 120 && firstRow > 1) {
        setBounds({
          ...bounds,
          firstRow: firstRow - rows,
          lastRow: Math.min(lastRow, firstRow + rows)
        });
      } else if (node.clientWidth && nearEnd && lastColumn + columns <= (sheet.columnCount ?? 0)) {
        setBounds({
          ...bounds,
          lastColumn: lastColumn + columns,
          firstColumn: Math.max(firstColumn, lastColumn - columns)
        });
      } else if (
        node.clientWidth &&
        !nearEnd &&
        Math.abs(node.scrollLeft) < 80 &&
        firstColumn > 1
      ) {
        setBounds({
          ...bounds,
          firstColumn: firstColumn - columns,
          lastColumn: Math.min(lastColumn, firstColumn + columns)
        });
      }
    };
    measure();
    if (!bounds && typeof IntersectionObserver !== 'undefined') {
      const observer = new IntersectionObserver(measure, { root: book, rootMargin: '120px' });
      observer.observe(node);
      return () => observer.disconnect();
    }
    book.addEventListener('scroll', measure, { passive: true });
    node.addEventListener('scroll', measure, { passive: true });
    const observer =
      typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(book);
    observer?.observe(node);
    return () => {
      book.removeEventListener('scroll', measure);
      node.removeEventListener('scroll', measure);
      observer?.disconnect();
    };
  }, [bounds, pending, sheet]);
  return (
    <div className="office-mobile-window">
      <div
        ref={scroller}
        className="office-mobile-sheet"
        dir={(shown ?? sheet).rightToLeft ? 'rtl' : undefined}
        aria-busy={pending && !error}
      >
        {table}
      </div>
      {error ? (
        <StatusNotice as="div" tone="error" role="alert">
          {interfaceCopy('当前区域加载失败，请重试。')}
          <Button
            type="text"
            onClick={() => {
              setError(false);
              setRetry((value) => value + 1);
            }}
          >
            {interfaceCopy('重试')}
          </Button>
        </StatusNotice>
      ) : pending ? (
        <ContentState busy title={interfaceCopy('正在读取文件…')} loadingSize={20} />
      ) : null}
    </div>
  );
}

export function MobileWorkbook({
  sheets,
  partial = false,
  readWindow
}: {
  sheets: XlsxSheet[];
  partial?: boolean;
  readWindow: ReadWindow;
}) {
  return (
    <div className="office-mobile-workbook">
      {sheets.map((sheet) => {
        const incomplete = sheet.window
          ? !sheetWindowCovers(sheet, partial, 1, 1, sheet.rowCount, sheet.columnCount ?? 1)
          : partial || Boolean(sheet.truncated);
        return (
          <Fragment key={sheet.sheetId}>
            {sheets.length > 1 && <h3>{sheet.name}</h3>}
            {incomplete || needsWindowing(sheet) ? (
              <WindowedSheet sheet={sheet} partial={incomplete} readWindow={readWindow} />
            ) : (
              <div className="office-mobile-sheet" dir={sheet.rightToLeft ? 'rtl' : undefined}>
                <SheetReader sheet={sheet} />
              </div>
            )}
          </Fragment>
        );
      })}
    </div>
  );
}
