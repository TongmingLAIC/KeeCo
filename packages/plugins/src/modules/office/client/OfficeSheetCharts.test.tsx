import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OfficeSheetCharts } from './OfficeSheetCharts';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each([
  { success: true },
  { success: false },
  { success: true, cancel: 'Escape' },
  { success: true, cancel: 'blur' }
])(
  'queues Delete during a pending move, and only deletes after success (%j)',
  async ({ success, cancel }) => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    );
    let finish!: (saved: boolean) => void;
    const onMove = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        })
    );
    const onDelete = vi.fn(async () => true);
    const sheet = {
      sheetId: 's1',
      name: 'Data',
      rowCount: 1,
      cells: [],
      charts: [
        {
          chartId: 'rIdChart1',
          name: 'Chart 1',
          title: '',
          row: 1,
          column: 1,
          offsetX: 0,
          offsetY: 0,
          svg: '<svg/>'
        }
      ]
    };
    const { rerender } = render(
      <OfficeSheetCharts
        sheet={sheet}
        rowStart={1}
        columnStart={1}
        onMove={onMove}
        onDelete={onDelete}
      />
    );
    const chart = screen.getByRole('img');
    fireEvent.focus(chart);
    fireEvent.keyDown(chart, { key: 'ArrowRight' });
    expect(onMove).toHaveBeenCalledOnce();
    // The parent removes callbacks while a transact request is busy.
    rerender(<OfficeSheetCharts sheet={sheet} rowStart={1} columnStart={1} />);
    expect(chart.getAttribute('tabindex')).toBe('0');
    fireEvent.keyDown(chart, { key: 'Delete' });
    fireEvent.keyDown(chart, { key: 'Delete', repeat: true });
    expect(onDelete).not.toHaveBeenCalled();
    if (cancel === 'Escape') fireEvent.keyDown(chart, { key: 'Escape' });
    if (cancel === 'blur') fireEvent.blur(chart);
    await act(async () => {
      finish(success);
    });
    expect(onDelete).toHaveBeenCalledTimes(success && !cancel ? 1 : 0);
  }
);

it('places a chart using the sheet default column and row sizes', () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
  render(
    <OfficeSheetCharts
      sheet={{
        sheetId: 's1',
        name: '汇总',
        rowCount: 1,
        cells: [],
        // Column A and row 1 have no explicit size; the sheet's defaults size
        // them, so the chart anchored at B2 sits past A and row 1.
        defaultColumnWidth: 20,
        defaultRowHeight: 30,
        charts: [
          {
            chartId: 'rIdChart1',
            name: 'Chart 1',
            title: '',
            row: 2,
            column: 2,
            offsetX: 0,
            offsetY: 0,
            svg: '<svg/>'
          }
        ]
      }}
      rowStart={1}
      columnStart={1}
    />
  );
  const chart = screen.getByRole('img');
  // 44px gutter + column A (20 units × 7 + 5) = 189px.
  expect(chart.style.left).toBe('189px');
  // 27px header + row 1 (30pt × 4/3) = 67px.
  expect(chart.style.top).toBe('67px');
});

it('skips a hidden column when placing a chart from the stored sizes', () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
  render(
    <OfficeSheetCharts
      sheet={{
        sheetId: 's1',
        name: '汇总',
        rowCount: 1,
        cells: [],
        defaultColumnWidth: 15,
        // Column B is hidden, so the grid never renders it; a chart anchored at
        // C1 sits right after column A, not past A and B.
        hiddenColumns: ['B'],
        charts: [
          {
            chartId: 'rIdChart1',
            name: 'Chart 1',
            title: '',
            row: 1,
            column: 3,
            offsetX: 0,
            offsetY: 0,
            svg: '<svg/>'
          }
        ]
      }}
      rowStart={1}
      columnStart={1}
    />
  );
  const chart = screen.getByRole('img');
  // 44px gutter + column A (15 units × 7 + 5) = 154px; column B is hidden.
  expect(chart.style.left).toBe('154px');
});

it.each([false, true])('names deleted sources in the chart label (title only: %s)', (titleOnly) => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
  render(
    <OfficeSheetCharts
      sheet={{
        sheetId: 's1',
        name: '汇总',
        rowCount: 1,
        cells: [],
        charts: [
          {
            chartId: 'rIdChart1',
            name: 'Chart 1',
            title: '销售额',
            row: 1,
            column: 1,
            offsetX: 0,
            offsetY: 0,
            svg: '<svg/>',
            ...(titleOnly
              ? { titleSourceDeleted: true }
              : { dataSourceDeleted: ['系列 1', '系列 2'] })
          }
        ]
      }}
      rowStart={1}
      columnStart={1}
    />
  );
  expect(screen.getByRole('img').getAttribute('alt')).toBe(
    titleOnly ? '销售额（数据源已删除：标题）' : '销售额（数据源已删除：系列 1、系列 2）'
  );
});
