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
