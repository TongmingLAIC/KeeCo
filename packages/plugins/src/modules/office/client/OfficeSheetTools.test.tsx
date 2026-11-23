import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OfficeSheetTools } from './OfficeSheetTools';
import type { OfficeSession } from './useOfficeSession';

afterEach(cleanup);

function renderTools(clearFormatAction?: React.ReactNode) {
  return render(
    <OfficeSheetTools
      session={{ capabilities: {} } as unknown as OfficeSession}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 1, cells: [] }}
      activeCell="A1"
      range="A1:A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
      clearFormatAction={clearFormatAction}
    />
  );
}

it('renders a supplied clear-format control instead of the pending placeholder', () => {
  const onClick = vi.fn();
  renderTools(
    <button type="button" aria-label="清除格式" onClick={onClick}>
      清除格式
    </button>
  );
  const clear = screen.getByRole('button', { name: '清除格式' });
  expect(clear.closest('.office-pending-command')).toBeNull();
  fireEvent.click(clear);
  expect(onClick).toHaveBeenCalled();
});

it('falls back to the pending placeholder when no clear-format control is supplied', () => {
  renderTools();
  const clear = screen.getByRole('button', { name: '清除格式' });
  expect((clear as HTMLButtonElement).disabled).toBe(true);
  expect(clear.closest('.office-pending-command')).not.toBeNull();
});

it('renders supplied percent and thousands controls instead of the pending placeholders', () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) {
        this.callback(
          [{ target, contentRect: { width: 1400, height: 600 } } as ResizeObserverEntry],
          this as unknown as ResizeObserver
        );
      }
      disconnect() {}
      unobserve() {}
    }
  );
  render(
    <OfficeSheetTools
      session={{ capabilities: {} } as unknown as OfficeSession}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
      percentAction={<button type="button" aria-label="百分比样式" />}
      thousandsAction={<button type="button" aria-label="千位分隔样式" />}
    />
  );
  expect(
    screen.getByRole('button', { name: '百分比样式' }).closest('.office-pending-command')
  ).toBeNull();
  expect(
    screen.getByRole('button', { name: '千位分隔样式' }).closest('.office-pending-command')
  ).toBeNull();
  expect(
    (screen.getByRole('button', { name: '千位分隔样式' }) as HTMLButtonElement).disabled
  ).toBe(false);
  vi.unstubAllGlobals();
});

it('toggles an auto filter over the selection when the engine supports it', async () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) {
        this.callback(
          [{ target, contentRect: { width: 1400, height: 600 } } as ResizeObserverEntry],
          this as unknown as ResizeObserver
        );
      }
      disconnect() {}
      unobserve() {}
    }
  );
  const run = vi.fn();
  const session = {
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setAutoFilter'] }] },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1:C3"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '更多表格工具' }));
  const filter = await screen.findByRole('button', { name: '筛选' });
  expect(filter.closest('.office-pending-command')).toBeNull();
  fireEvent.click(filter);
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setAutoFilter', sheetId: 's1', range: 'A1:C3', enabled: true }]
  });
  vi.unstubAllGlobals();
});

it('merges and centres the selected range through mergeCells plus a centre range style', async () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) {
        this.callback(
          [{ target, contentRect: { width: 1400, height: 600 } } as ResizeObserverEntry],
          this as unknown as ResizeObserver
        );
      }
      disconnect() {}
      unobserve() {}
    }
  );
  const run = vi.fn();
  render(
    <OfficeSheetTools
      session={
        {
          capabilities: {
            formatCapabilities: [
              { format: 'xlsx', commands: ['mergeCells', 'unmergeCells', 'setRangeStyle'] }
            ]
          },
          run
        } as unknown as OfficeSession
      }
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1:C3"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '合并单元格' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '合并并居中' }));
  expect(run).toHaveBeenCalledTimes(1);
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [
      { type: 'mergeCells', sheetId: 's1', range: 'A1:C3' },
      {
        type: 'setRangeStyle',
        sheetId: 's1',
        range: 'A1:C3',
        style: { align: 'center', vertical: 'center' }
      }
    ]
  });
  vi.unstubAllGlobals();
});

it('renders a supplied vertical-alignment control instead of the pending placeholder', () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) {
        this.callback(
          [{ target, contentRect: { width: 1400, height: 600 } } as ResizeObserverEntry],
          this as unknown as ResizeObserver
        );
      }
      disconnect() {}
      unobserve() {}
    }
  );
  render(
    <OfficeSheetTools
      session={{ capabilities: {} } as unknown as OfficeSession}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
      verticalAction={<button type="button" aria-label="单元格垂直对齐" />}
    />
  );
  const vertical = screen.getByRole('button', { name: '单元格垂直对齐' });
  expect(vertical.closest('.office-pending-command')).toBeNull();
  expect(screen.queryByRole('button', { name: '垂直对齐' })).toBeNull();
  vi.unstubAllGlobals();
});

it('sets the height of every row intersecting the selected cell range', async () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) {
        this.callback(
          [{ target, contentRect: { width: 1400, height: 600 } } as ResizeObserverEntry],
          this as unknown as ResizeObserver
        );
      }
      disconnect() {}
      unobserve() {}
    }
  );
  const run = vi.fn();
  render(
    <OfficeSheetTools
      session={
        {
          capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setRowHeight'] }] },
          run
        } as unknown as OfficeSession
      }
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1:B3"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '行高列宽' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '行高设为…' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '48 磅' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [
      { type: 'setRowHeight', sheetId: 's1', row: 1, height: 48 },
      { type: 'setRowHeight', sheetId: 's1', row: 2, height: 48 },
      { type: 'setRowHeight', sheetId: 's1', row: 3, height: 48 }
    ]
  });
  vi.unstubAllGlobals();
});

function renderSheetTools(
  range: string,
  sheet: { mergedCells?: string[] },
  commands = ['mergeCells', 'unmergeCells', 'setRangeStyle']
) {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) {
        this.callback(
          [{ target, contentRect: { width: 1400, height: 600 } } as ResizeObserverEntry],
          this as unknown as ResizeObserver
        );
      }
      disconnect() {}
      unobserve() {}
    }
  );
  const run = vi.fn();
  render(
    <OfficeSheetTools
      session={
        {
          capabilities: { formatCapabilities: [{ format: 'xlsx', commands }] },
          run
        } as unknown as OfficeSession
      }
      sheet={{ sheetId: 's1', name: '数据', rowCount: 8, cells: [], ...sheet }}
      activeCell={range.split(':')[0]!}
      range={range}
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  return run;
}

it('unmerges the whole merged block when the selection is one cell inside it', async () => {
  const run = renderSheetTools('B2:B2', { mergedCells: ['A1:C3'] });
  fireEvent.click(screen.getByRole('button', { name: '合并单元格' }));
  const unmerge = await screen.findByRole('menuitem', { name: '取消合并' });
  expect((unmerge as HTMLElement).getAttribute('aria-disabled')).not.toBe('true');
  fireEvent.click(unmerge);
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'unmergeCells', sheetId: 's1', range: 'A1:C3' }]
  });
});

it('keeps unmerge disabled for a single cell that is not merged', async () => {
  renderSheetTools('D4:D4', { mergedCells: ['A1:C3'] });
  fireEvent.click(screen.getByRole('button', { name: '合并单元格' }));
  const unmerge = await screen.findByRole('menuitem', { name: '取消合并' });
  expect(unmerge.getAttribute('aria-disabled')).toBe('true');
});

it('unmerges every merged block a selection spans', async () => {
  const run = renderSheetTools('A1:D1', { mergedCells: ['A1:B1', 'C1:D1'] });
  fireEvent.click(screen.getByRole('button', { name: '合并单元格' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '取消合并' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [
      { type: 'unmergeCells', sheetId: 's1', range: 'A1:B1' },
      { type: 'unmergeCells', sheetId: 's1', range: 'C1:D1' }
    ]
  });
});
