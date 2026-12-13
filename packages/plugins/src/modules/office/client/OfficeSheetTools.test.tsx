import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OfficeSheetTools } from './OfficeSheetTools';
import { OfficeSheetExtendedTools } from './OfficeSheetExtendedTools';
import type { OfficeSession } from './useOfficeSession';

afterEach(cleanup);

it('keeps the supplied cell-style control usable alongside table styles', () => {
  const onClick = vi.fn();
  render(
    <OfficeSheetExtendedTools
      mergeAction={null}
      tableStyleAction={<button type="button">表格样式</button>}
      cellStyleAction={<button onClick={onClick}>单元格样式</button>}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '单元格样式' }));
  expect(onClick).toHaveBeenCalledOnce();
  expect(screen.getByRole('button', { name: '表格样式' })).toBeTruthy();
});

it('applies vertical alignment and text rotation from the compact fallbacks', async () => {
  const onFormat = vi.fn();
  render(
    <OfficeSheetExtendedTools
      mergeAction={null}
      format={{ vertical: 'center', textRotation: 45 }}
      onFormat={onFormat}
    />
  );
  const vertical = screen.getByRole('button', { name: '垂直对齐' });
  expect(vertical.closest('.office-pending-command')).toBeNull();
  fireEvent.click(vertical);
  fireEvent.click(await screen.findByRole('menuitem', { name: '顶端对齐' }));
  expect(onFormat).toHaveBeenCalledWith({ vertical: 'top' });

  const rotation = screen.getByRole('button', { name: '文字方向' });
  fireEvent.click(rotation);
  // 135° down is stored as textRotation 135 (Excel encodes down as 90 + angle).
  fireEvent.click(await screen.findByRole('menuitem', { name: '向下旋转 45°' }));
  expect(onFormat).toHaveBeenLastCalledWith({ textRotation: 135 });
});

it('disables the fallback format menus while the sheet is locked', () => {
  render(
    <OfficeSheetExtendedTools mergeAction={null} format={{}} onFormat={vi.fn()} structureLocked />
  );
  fireEvent.click(screen.getByRole('button', { name: '垂直对齐' }));
  const item = screen.getByRole('menuitem', { name: '顶端对齐' });
  expect((item as HTMLElement).getAttribute('aria-disabled')).toBe('true');
});

it('shows the disabled cell-style placeholder when no control is supplied', () => {
  render(<OfficeSheetExtendedTools mergeAction={null} />);
  expect((screen.getByRole('button', { name: '单元格样式' }) as HTMLButtonElement).disabled).toBe(
    true
  );
});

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
  expect((screen.getByRole('button', { name: '千位分隔样式' }) as HTMLButtonElement).disabled).toBe(
    false
  );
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

it('inserts rows above and below the selection when the engine supports insertRows', async () => {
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
  try {
    const run = vi.fn();
    const session = {
      capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['insertRows'] }] },
      run
    } as unknown as OfficeSession;
    render(
      <OfficeSheetTools
        session={session}
        sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
        activeCell="A2"
        range="A2:C4"
        onRange={vi.fn()}
        onFormula={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '表格插入' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '行列' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '在上方插入3行' }));
    expect(run).toHaveBeenLastCalledWith('transact', {
      commands: [{ type: 'insertRows', sheetId: 's1', atRow: 2, count: 3 }]
    });
    fireEvent.click(screen.getByRole('button', { name: '表格插入' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '行列' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '在下方插入3行' }));
    expect(run).toHaveBeenLastCalledWith('transact', {
      commands: [{ type: 'insertRows', sheetId: 's1', atRow: 5, count: 3 }]
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

it('keeps the insert row entries disabled when the engine lacks insertRows', async () => {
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
  try {
    const run = vi.fn();
    const session = {
      capabilities: { formatCapabilities: [{ format: 'xlsx', commands: [] }] },
      run
    } as unknown as OfficeSession;
    render(
      <OfficeSheetTools
        session={session}
        sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
        activeCell="A2"
        range="A2:C4"
        onRange={vi.fn()}
        onFormula={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '表格插入' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '行列' }));
    const above = await screen.findByRole('menuitem', { name: '在上方插入3行' });
    expect(above.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(above);
    expect(run).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('inserts columns left and right of the selection when the engine supports insertColumns', async () => {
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
  try {
    const run = vi.fn();
    const session = {
      capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['insertColumns'] }] },
      run
    } as unknown as OfficeSession;
    render(
      <OfficeSheetTools
        session={session}
        sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
        activeCell="B2"
        range="B2:D4"
        onRange={vi.fn()}
        onFormula={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '表格插入' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '行列' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '在左侧插入3列' }));
    expect(run).toHaveBeenLastCalledWith('transact', {
      commands: [{ type: 'insertColumns', sheetId: 's1', atCol: 2, count: 3 }]
    });
    fireEvent.click(screen.getByRole('button', { name: '表格插入' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '行列' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '在右侧插入3列' }));
    expect(run).toHaveBeenLastCalledWith('transact', {
      commands: [{ type: 'insertColumns', sheetId: 's1', atCol: 5, count: 3 }]
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

it('deletes the selected rows and columns when the engine supports them', async () => {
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
  try {
    const run = vi.fn();
    const session = {
      capabilities: {
        formatCapabilities: [{ format: 'xlsx', commands: ['deleteRows', 'deleteColumns'] }]
      },
      run
    } as unknown as OfficeSession;
    render(
      <OfficeSheetTools
        session={session}
        sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
        activeCell="A2"
        range="A2:C4"
        onRange={vi.fn()}
        onFormula={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '删除' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '删除3行' }));
    expect(run).toHaveBeenLastCalledWith('transact', {
      commands: [{ type: 'deleteRows', sheetId: 's1', atRow: 2, count: 3 }]
    });
    fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '删除' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '删除3列' }));
    expect(run).toHaveBeenLastCalledWith('transact', {
      commands: [{ type: 'deleteColumns', sheetId: 's1', atCol: 1, count: 3 }]
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

it('sorts the selection by its first column through reorderRangeRows', async () => {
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
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['reorderRangeRows'] }] },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{
        sheetId: 's1',
        name: '数据',
        rowCount: 4,
        cells: [
          { cell: 'A1', value: '名称' },
          { cell: 'A2', value: '香蕉' },
          { cell: 'A3', value: '苹果' }
        ]
      }}
      activeCell="A1"
      range="A1:A3"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '更多表格工具' }));
  fireEvent.click(await screen.findByRole('button', { name: '排序' }));
  const ascending = await screen.findAllByRole('menuitem', { name: '升序' });
  fireEvent.click(ascending[ascending.length - 1]!);
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [
      expect.objectContaining({
        type: 'reorderRangeRows',
        sheetId: 's1',
        range: 'A2:A3',
        sourceRows: [3, 2]
      })
    ]
  });
  vi.unstubAllGlobals();
});

it('deletes duplicate rows through the 数据 menu', async () => {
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
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['deleteRows'] }] },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{
        sheetId: 's1',
        name: '数据',
        rowCount: 4,
        cells: [
          { cell: 'A1', value: '名称' },
          { cell: 'A2', value: '香蕉' },
          { cell: 'A3', value: '苹果' },
          { cell: 'A4', value: '香蕉' }
        ]
      }}
      activeCell="A1"
      range="A1:A4"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '数据' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '删除重复项' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'deleteRows', sheetId: 's1', atRow: 4, count: 1 }]
  });
  vi.unstubAllGlobals();
});

it.each([
  {
    keepHeader: true,
    label: 'B（数量） 升序',
    range: 'A2:B3',
    sourceRows: [3, 2]
  },
  {
    keepHeader: false,
    label: 'B 降序',
    range: 'A1:B3',
    sourceRows: [2, 3, 1]
  }
])(
  'sorts by a chosen column with keepHeader=$keepHeader',
  async ({ keepHeader, label, range, sourceRows }) => {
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
      capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['reorderRangeRows'] }] },
      run
    } as unknown as OfficeSession;
    render(
      <OfficeSheetTools
        session={session}
        sheet={{
          sheetId: 's1',
          name: '数据',
          rowCount: 4,
          cells: [
            { cell: 'A1', value: '名称' },
            { cell: 'B1', value: keepHeader ? '数量' : '0' },
            { cell: 'A2', value: '苹果' },
            { cell: 'B2', value: '3' },
            { cell: 'A3', value: '香蕉' },
            { cell: 'B3', value: '1' }
          ]
        }}
        activeCell="A1"
        range="A1:B3"
        onRange={vi.fn()}
        onFormula={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '更多表格工具' }));
    fireEvent.click(await screen.findByRole('button', { name: '排序' }));
    if (!keepHeader) {
      fireEvent.click(await screen.findByRole('menuitem', { name: '取消保留表头' }));
      fireEvent.click(await screen.findByRole('button', { name: '排序' }));
    }
    fireEvent.click(await screen.findByRole('menuitem', { name: /^自定义排序/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: label }));
    expect(run).toHaveBeenCalledWith('transact', {
      commands: [
        expect.objectContaining({
          type: 'reorderRangeRows',
          sheetId: 's1',
          range,
          sourceRows
        })
      ]
    });
    vi.unstubAllGlobals();
  }
);

it.each([
  ['A1:A3', 'A4', '=AVERAGE(A1:A3)'],
  ['A1:A5001', 'A5002', '=AVERAGE(A1:A5001)'],
  ['A1:CV100', 'A101', '=AVERAGE(A1:CV100)']
])('inserts a common function formula below %s', async (range, target, formula) => {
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
  const onFormula = vi.fn();
  const session = {
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setCellFormula'] }] },
    run: vi.fn()
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range={range}
      onRange={vi.fn()}
      onFormula={onFormula}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '更多表格工具' }));
  fireEvent.click(await screen.findByRole('button', { name: '求和更多选项' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: 'AVERAGE 平均值' }));
  expect(onFormula).toHaveBeenCalledExactlyOnceWith(target, formula);
  vi.unstubAllGlobals();
});

it('reports the chosen zoom from the view menu', async () => {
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
  const onZoom = vi.fn();
  render(
    <OfficeSheetTools
      session={{ capabilities: {} } as unknown as OfficeSession}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
      zoom={100}
      onZoom={onZoom}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '显示比例' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '200%' }));
  expect(onZoom).toHaveBeenCalledWith(200);
  vi.unstubAllGlobals();
});

it('toggles gridlines from the view menu', async () => {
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
  const onToggleGridlines = vi.fn();
  render(
    <OfficeSheetTools
      session={{ capabilities: {} } as unknown as OfficeSession}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
      gridlines
      onToggleGridlines={onToggleGridlines}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '隐藏网格线' }));
  expect(onToggleGridlines).toHaveBeenCalled();
  vi.unstubAllGlobals();
});

it('sets the print orientation from the view menu', async () => {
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
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setPageOrientation'] }] },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '打印方向' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '横向' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setPageOrientation', sheetId: 's1', orientation: 'landscape' }]
  });
  vi.unstubAllGlobals();
});

it('sets the paper size from the view menu', async () => {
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
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setPaperSize'] }] },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '纸张大小' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: 'A3' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setPaperSize', sheetId: 's1', paperSize: 'A3' }]
  });
  vi.unstubAllGlobals();
});

it('sets the print margins preset from the view menu', async () => {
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
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setPageMargins'] }] },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '页边距' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '窄' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setPageMargins', sheetId: 's1', preset: 'narrow' }]
  });
  vi.unstubAllGlobals();
});

it('sets the header/footer margin distance from the view menu', async () => {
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
    capabilities: {
      formatCapabilities: [{ format: 'xlsx', commands: ['setPageMarginsHeaderFooter'] }]
    },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '页眉页脚边距' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '0.5 英寸' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setPageMarginsHeaderFooter', sheetId: 's1', header: 0.5, footer: 0.5 }]
  });
  vi.unstubAllGlobals();
});

it('adds a manual column page break left of the selected column from the view menu', async () => {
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
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setColumnPageBreak'] }] },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 20, cells: [] }}
      activeCell="D1"
      range="D1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '在选中列左侧分页' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setColumnPageBreak', sheetId: 's1', columns: [4], enabled: true }]
  });
  vi.unstubAllGlobals();
});

it('adds a manual row page break above the selected row from the view menu', async () => {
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
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setRowPageBreak'] }] },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 20, cells: [] }}
      activeCell="A8"
      range="A8"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '在选中行上方分页' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setRowPageBreak', sheetId: 's1', rows: [8], enabled: true }]
  });
  vi.unstubAllGlobals();
});

it('sets the print footer page number from the view menu', async () => {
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
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setPrintHeaderFooter'] }] },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '页眉页脚' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '页脚加页码' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setPrintHeaderFooter', sheetId: 's1', footer: '&C第 &P 页，共 &N 页' }]
  });
  vi.unstubAllGlobals();
});

it('toggles grid-line printing from the view menu', async () => {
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
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setPrintOptions'] }] },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '打印选项' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '打印网格线' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setPrintOptions', sheetId: 's1', gridLines: true }]
  });
  vi.unstubAllGlobals();
});

it('sets the print scale from the view menu', async () => {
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
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setPageScale'] }] },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '打印缩放' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '150%' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setPageScale', sheetId: 's1', scale: 150 }]
  });
  vi.unstubAllGlobals();
});

it('toggles the page-layout ruler from the view menu', async () => {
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
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setSheetRuler'] }] },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '标尺' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setSheetRuler', sheetId: 's1', show: true }]
  });
  vi.unstubAllGlobals();
});

it('toggles fit-to-window from the view menu', async () => {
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
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setSheetZoomToFit'] }] },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '适应窗口' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setSheetZoomToFit', sheetId: 's1', fit: true }]
  });
  vi.unstubAllGlobals();
});

it('hides page whitespace from the view menu', async () => {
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
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setSheetWhitespace'] }] },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '隐藏页边空白' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setSheetWhitespace', sheetId: 's1', hide: true }]
  });
  vi.unstubAllGlobals();
});

it('sets the sheet view mode from the view menu', async () => {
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
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setSheetViewMode'] }] },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图模式' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '分页预览' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setSheetViewMode', sheetId: 's1', mode: 'pageBreakPreview' }]
  });
  vi.unstubAllGlobals();
});

it('hides outline symbols from the view menu', async () => {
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
    capabilities: {
      formatCapabilities: [{ format: 'xlsx', commands: ['setSheetOutlineSymbols'] }]
    },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '隐藏分级显示符号' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setSheetOutlineSymbols', sheetId: 's1', show: false }]
  });
  vi.unstubAllGlobals();
});

it('lays the sheet out right-to-left from the view menu', async () => {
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
    capabilities: {
      formatCapabilities: [{ format: 'xlsx', commands: ['setSheetRightToLeft'] }]
    },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '从右到左' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setSheetRightToLeft', sheetId: 's1', rightToLeft: true }]
  });
  vi.unstubAllGlobals();
});

it('toggles formula display from the view menu', async () => {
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
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setShowFormulas'] }] },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '显示公式' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setShowFormulas', sheetId: 's1', show: true }]
  });
  vi.unstubAllGlobals();
});

it('hides row and column headers from the view menu', async () => {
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
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setSheetHeaders'] }] },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '隐藏行列标题' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setSheetHeaders', sheetId: 's1', show: false }]
  });
  vi.unstubAllGlobals();
});

it('hides zero values from the view menu', async () => {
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
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setShowZeros'] }] },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '隐藏零值' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setShowZeros', sheetId: 's1', show: false }]
  });
  vi.unstubAllGlobals();
});

it('saves the on-screen zoom from the view menu', async () => {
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
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setSheetZoom'] }] },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '保存显示比例' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '125%' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setSheetZoom', sheetId: 's1', zoomScale: 125 }]
  });
  vi.unstubAllGlobals();
});

it('saves hidden gridlines from the view menu', async () => {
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
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setSheetGridlines'] }] },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '保存隐藏网格线' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setSheetGridlines', sheetId: 's1', show: false }]
  });
  vi.unstubAllGlobals();
});

it('sets the first printed page number from the view menu', async () => {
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
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setFirstPageNumber'] }] },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '起始页码' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '5' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setFirstPageNumber', sheetId: 's1', firstPageNumber: 5 }]
  });
  vi.unstubAllGlobals();
});

it('sets the print page order from the view menu', async () => {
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
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setPageOrder'] }] },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '打印顺序' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '先行后列' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setPageOrder', sheetId: 's1', order: 'overThenDown' }]
  });
  vi.unstubAllGlobals();
});

it('fits the sheet to one page wide from the view menu', async () => {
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
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setPageFit'] }] },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '缩放至页面' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '1 页宽' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setPageFit', sheetId: 's1', width: 1, height: 0 }]
  });
  vi.unstubAllGlobals();
});

it('repeats the first row as print titles from the view menu', async () => {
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
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setPrintTitles'] }] },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '打印标题' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '重复首行' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setPrintTitles', sheetId: 's1', rows: '1:1', columns: undefined }]
  });
  vi.unstubAllGlobals();
});

it('sets the selected cells as the print area from the view menu', async () => {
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
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setPrintArea'] }] },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1:D20"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '打印区域' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '将所选单元格设为打印区域' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setPrintArea', sheetId: 's1', range: 'A1:D20' }]
  });
  vi.unstubAllGlobals();
});

it('centers the printed area horizontally from the print options menu', async () => {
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
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setPrintOptions'] }] },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '打印选项' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '水平居中' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setPrintOptions', sheetId: 's1', horizontalCentered: true }]
  });
  vi.unstubAllGlobals();
});

it('forces left-to-right print order from the view menu', async () => {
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
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setPrintOptions'] }] },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '打印选项' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '从左到右打印' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setPrintOptions', sheetId: 's1', leftToRight: true }]
  });
  vi.unstubAllGlobals();
});

it('saves the normal-view zoom from the view menu', async () => {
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
    capabilities: {
      formatCapabilities: [{ format: 'xlsx', commands: ['setSheetNormalZoom'] }]
    },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '普通视图缩放' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '125%' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setSheetNormalZoom', sheetId: 's1', zoomScale: 125 }]
  });
  vi.unstubAllGlobals();
});

it('saves the page-layout-view zoom from the view menu', async () => {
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
    capabilities: {
      formatCapabilities: [{ format: 'xlsx', commands: ['setSheetPageLayoutZoom'] }]
    },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '页面布局视图缩放' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '125%' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setSheetPageLayoutZoom', sheetId: 's1', zoomScale: 125 }]
  });
  vi.unstubAllGlobals();
});

it('sets the page-break zoom from the view menu', async () => {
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
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setSheetPageBreakZoom'] }] },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '分页预览缩放' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '75%' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setSheetPageBreakZoom', sheetId: 's1', zoom: 75 }]
  });
  vi.unstubAllGlobals();
});

it('turns on black-and-white printing from the view menu', async () => {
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
    capabilities: {
      formatCapabilities: [{ format: 'xlsx', commands: ['setPageBlackAndWhite'] }]
    },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '黑白打印' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setPageBlackAndWhite', sheetId: 's1', blackAndWhite: true }]
  });
  vi.unstubAllGlobals();
});

it('sets the print copy count from the view menu', async () => {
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
    capabilities: {
      formatCapabilities: [{ format: 'xlsx', commands: ['setPageCopies'] }]
    },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '打印份数' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '3' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setPageCopies', sheetId: 's1', copies: 3 }]
  });
  vi.unstubAllGlobals();
});

it('turns on draft quality printing from the view menu', async () => {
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
    capabilities: {
      formatCapabilities: [{ format: 'xlsx', commands: ['setPageDraft'] }]
    },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '草稿质量' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setPageDraft', sheetId: 's1', draft: true }]
  });
  vi.unstubAllGlobals();
});

it('sets where cell comments print from the view menu', async () => {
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
    capabilities: {
      formatCapabilities: [{ format: 'xlsx', commands: ['setPageCellComments'] }]
    },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '批注打印' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '工作表末尾' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setPageCellComments', sheetId: 's1', cellComments: 'atEnd' }]
  });
  vi.unstubAllGlobals();
});

it('sets how error values print from the view menu', async () => {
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
    capabilities: {
      formatCapabilities: [{ format: 'xlsx', commands: ['setPageErrors'] }]
    },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '错误值打印' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '空白' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setPageErrors', sheetId: 's1', errors: 'blank' }]
  });
  vi.unstubAllGlobals();
});

it('toggles odd/even headers from the view menu', async () => {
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
    capabilities: {
      formatCapabilities: [{ format: 'xlsx', commands: ['setHeaderFooterOddEven'] }]
    },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '奇偶页不同页眉' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setHeaderFooterOddEven', sheetId: 's1', differentOddEven: true }]
  });
  vi.unstubAllGlobals();
});

it('gives the first page its own header from the view menu', async () => {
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
    capabilities: {
      formatCapabilities: [{ format: 'xlsx', commands: ['setHeaderFooterFirstPage'] }]
    },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '首页不同页眉' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setHeaderFooterFirstPage', sheetId: 's1', differentFirst: true }]
  });
  vi.unstubAllGlobals();
});

it('scales the header with the document from the view menu', async () => {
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
    capabilities: {
      formatCapabilities: [{ format: 'xlsx', commands: ['setHeaderFooterScaleWithDoc'] }]
    },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '页眉页脚随文档缩放' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setHeaderFooterScaleWithDoc', sheetId: 's1', scaleWithDoc: true }]
  });
  vi.unstubAllGlobals();
});

it('aligns the header with the margins from the view menu', async () => {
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
    capabilities: {
      formatCapabilities: [{ format: 'xlsx', commands: ['setHeaderFooterAlignWithMargins'] }]
    },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '页眉页脚对齐页边距' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setHeaderFooterAlignWithMargins', sheetId: 's1', alignWithMargins: true }]
  });
  vi.unstubAllGlobals();
});

it('toggles automatic page breaks from the view menu', async () => {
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
    capabilities: {
      formatCapabilities: [{ format: 'xlsx', commands: ['setSheetAutoPageBreaks'] }]
    },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '自动分页' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setSheetAutoPageBreaks', sheetId: 's1', autoPageBreaks: true }]
  });
  vi.unstubAllGlobals();
});

it('hides default-height rows from the view menu', async () => {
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
    capabilities: {
      formatCapabilities: [{ format: 'xlsx', commands: ['setSheetZeroHeight'] }]
    },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '隐藏默认高度行' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setSheetZeroHeight', sheetId: 's1', zeroHeight: true }]
  });
  vi.unstubAllGlobals();
});

it('places outline summary rows below the detail from the view menu', async () => {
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
    capabilities: {
      formatCapabilities: [{ format: 'xlsx', commands: ['setOutlineSummaryBelow'] }]
    },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '分级汇总行在明细下方' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setOutlineSummaryBelow', sheetId: 's1', summaryBelow: true }]
  });
  vi.unstubAllGlobals();
});

it('places outline summary columns to the right from the view menu', async () => {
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
    capabilities: {
      formatCapabilities: [{ format: 'xlsx', commands: ['setOutlineSummaryRight'] }]
    },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '分级汇总列在明细右侧' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setOutlineSummaryRight', sheetId: 's1', summaryRight: true }]
  });
  vi.unstubAllGlobals();
});

it('inserts a chart over the selection from the insert menu', async () => {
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
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['insertChart'] }] },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1:B3"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '插入' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '图表' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '柱形图' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'insertChart', sheetId: 's1', range: 'A1:B3', chartType: 'column' }]
  });
  vi.unstubAllGlobals();
});

it.each(['A1:A3', 'A1:C3'])(
  'prevents chart commands for an incompatible selection %s',
  async (range) => {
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
      capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['insertChart'] }] },
      run
    } as unknown as OfficeSession;
    render(
      <OfficeSheetTools
        session={session}
        sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
        activeCell="A1"
        range={range}
        onRange={vi.fn()}
        onFormula={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '插入' }));
    const chart = await screen.findByRole('menuitem', { name: '图表' });
    if (range === 'A1:A3') {
      expect(chart.getAttribute('aria-disabled')).toBe('true');
      fireEvent.click(chart);
    } else {
      fireEvent.click(chart);
      const pie = await screen.findByRole('menuitem', { name: '饼图' });
      expect(pie.getAttribute('aria-disabled')).toBe('true');
      fireEvent.click(pie);
      expect(run).not.toHaveBeenCalled();
      fireEvent.click(await screen.findByRole('menuitem', { name: '柱形图' }));
      expect(run).toHaveBeenCalledWith('transact', {
        commands: [{ type: 'insertChart', sheetId: 's1', range, chartType: 'column' }]
      });
    }
    if (range === 'A1:A3') expect(run).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  }
);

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

it('hides the selected column range from the view menu', async () => {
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
            formatCapabilities: [{ format: 'xlsx', commands: ['setColumnHidden'] }]
          },
          run
        } as unknown as OfficeSession
      }
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="B1:C3"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '隐藏列' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setColumnHidden', sheetId: 's1', column: 'B:C', hidden: true }]
  });
  vi.unstubAllGlobals();
});

it('hides the selected row range from the view menu', async () => {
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
            formatCapabilities: [{ format: 'xlsx', commands: ['setRowHidden'] }]
          },
          run
        } as unknown as OfficeSession
      }
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A2"
      range="A2:C3"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '隐藏行' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setRowHidden', sheetId: 's1', row: '2:3', hidden: true }]
  });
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

it('omits the table command from the nested insert menu', async () => {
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
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setTable'] }] },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1:B3"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '插入' }));
  expect(screen.queryByRole('menuitem', { name: '表格' })).toBeNull();
  expect(run).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

it.each([
  ['自动设置列宽', { type: 'setColumnWidth', sheetId: 's1', column: 'A', width: 6 }],
  ['自动设置行高', { type: 'setRowHeight', sheetId: 's1', row: 1, height: 16.8 }]
])('runs %s for the current range', async (label, command) => {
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
    capabilities: {
      formatCapabilities: [{ format: 'xlsx', commands: ['setColumnWidth', 'setRowHeight'] }]
    },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{
        sheetId: 's1',
        name: '数据',
        rowCount: 3,
        defaultRowHeight: 16.8,
        rowHeights: { 1: 60, 2: 16.8 },
        cells: [
          { cell: 'A1', value: '名称' },
          { cell: 'A2', value: '苹果' }
        ]
      }}
      activeCell="A1"
      range="A1:A2"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '行高列宽' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: label }));
  expect(run).toHaveBeenCalledWith('transact', { commands: [command] });
  vi.unstubAllGlobals();
});

it('restores every selected column immediately without opening a dialog', async () => {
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
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setColumnWidth'] }] },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{
        sheetId: 's1',
        name: '数据',
        rowCount: 3,
        cells: [
          { cell: 'A1', value: '名称' },
          { cell: 'A2', value: '苹果' }
        ]
      }}
      activeCell="A1"
      range="A1:B2"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '行高列宽' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '恢复默认列宽' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [
      { type: 'setColumnWidth', sheetId: 's1', column: 'A', width: 8.43 },
      { type: 'setColumnWidth', sheetId: 's1', column: 'B', width: 8.43 }
    ]
  });
  expect(screen.queryByRole('dialog')).toBeNull();
  vi.unstubAllGlobals();
});

it('splits the selected column on the chosen delimiter from the data menu', async () => {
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
          capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setRangeValues'] }] },
          run
        } as unknown as OfficeSession
      }
      sheet={{
        sheetId: 's1',
        name: '数据',
        rowCount: 2,
        cells: [
          { cell: 'A1', value: '张,三' },
          { cell: 'A2', value: '李,四' }
        ]
      }}
      activeCell="A1"
      range="A1:A2"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: /^数据/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: /^分列/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '按逗号分列' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [
      {
        type: 'setRangeValues',
        sheetId: 's1',
        range: 'A1:B2',
        values: [
          ['张', '三'],
          ['李', '四']
        ]
      }
    ]
  });
  vi.unstubAllGlobals();
});

it('restyles an existing table from the table-style menu', async () => {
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
          capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setTableStyle'] }] },
          run
        } as unknown as OfficeSession
      }
      sheet={{
        sheetId: 's1',
        name: '数据',
        rowCount: 3,
        cells: [],
        tables: [{ name: '汇总表', ref: 'A1:B3', style: 'TableStyleMedium2' }]
      }}
      activeCell="A1"
      range="A1:B3"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格样式' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '汇总表 · TableStyleLight1' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [
      {
        type: 'setTableStyle',
        sheetId: 's1',
        tableName: '汇总表',
        styleName: 'TableStyleLight1'
      }
    ]
  });
  vi.unstubAllGlobals();
});
it('marks the selected table style and disables creation without the setTable capability', async () => {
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
  const sheet = {
    sheetId: 's1',
    name: '数据',
    rowCount: 3,
    cells: [],
    tables: [{ name: '汇总表', ref: 'A1:B3', style: 'TableStyleMedium2' }]
  };
  const view = render(
    <OfficeSheetTools
      session={
        {
          capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setTableStyle'] }] },
          run: vi.fn()
        } as unknown as OfficeSession
      }
      sheet={sheet}
      activeCell="A1"
      range="A1:B3"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格样式' }));
  // The style in use is marked so the reader can see the current one.
  expect(
    await screen.findByRole('menuitem', { name: '汇总表 · TableStyleMedium2 ✓' })
  ).toBeTruthy();
  view.unmount();
  render(
    <OfficeSheetTools
      session={
        {
          capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setTableStyle'] }] },
          run: vi.fn()
        } as unknown as OfficeSession
      }
      sheet={{ sheetId: 's1', name: '数据', rowCount: 3, cells: [] }}
      activeCell="A1"
      range="A1:B3"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格样式' }));
  const empty = await screen.findByRole('menuitem', { name: 'TableStyleMedium2' });
  expect(empty.getAttribute('aria-disabled')).toBe('true');
  vi.unstubAllGlobals();
});

it('creates a styled table directly from a plain selection and converts a selected table back to cells', async () => {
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
  try {
    const run = vi.fn();
    const session = {
      capabilities: {
        formatCapabilities: [
          { format: 'xlsx', commands: ['setTable', 'setTableStyle', 'removeTable'] }
        ]
      },
      run
    } as unknown as OfficeSession;
    const props = {
      session,
      activeCell: 'A1',
      range: 'A1:B3',
      onRange: vi.fn(),
      onFormula: vi.fn()
    };
    const plain = { sheetId: 's1', name: '数据', rowCount: 3, cells: [] };
    const view = render(<OfficeSheetTools {...props} sheet={plain} />);
    fireEvent.click(screen.getByRole('button', { name: '表格样式' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'TableStyleMedium4' }));
    expect(run).toHaveBeenLastCalledWith('transact', {
      commands: [
        { type: 'setTable', sheetId: 's1', range: 'A1:B3', styleName: 'TableStyleMedium4' }
      ]
    });
    // A plain selection also offers a table whose last row is the totals row.
    fireEvent.click(screen.getByRole('button', { name: '表格样式' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '创建带汇总行的表格' }));
    expect(run).toHaveBeenLastCalledWith('transact', {
      commands: [
        {
          type: 'setTable',
          sheetId: 's1',
          range: 'A1:B3',
          styleName: 'TableStyleMedium2',
          totalsRow: true
        }
      ]
    });
    view.rerender(
      <OfficeSheetTools
        {...props}
        sheet={{ ...plain, tables: [{ name: 'Sales', ref: 'A1:B3', style: 'TableStyleMedium4' }] }}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '表格样式' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '取消表格样式并转换为普通区域' }));
    expect(run).toHaveBeenLastCalledWith('transact', {
      commands: [{ type: 'removeTable', sheetId: 's1', tableName: 'Sales' }]
    });
    fireEvent.click(screen.getByRole('button', { name: '表格插入' }));
    expect(screen.queryByRole('menuitem', { name: '表格' })).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('uses unsaved cell drafts when sorting and labeling custom sort columns', async () => {
  const run = vi.fn();
  render(
    <OfficeSheetTools
      session={
        {
          capabilities: {
            formatCapabilities: [{ format: 'xlsx', commands: ['reorderRangeRows'] }]
          },
          values: {
            'cell:s1:A1': '新标题',
            'cell:s1:A2': '已修改A',
            'cell:s1:B2': '5'
          },
          run
        } as unknown as OfficeSession
      }
      sheet={{
        sheetId: 's1',
        name: '数据',
        rowCount: 3,
        cells: [
          { cell: 'A1', value: '旧标题' },
          { cell: 'B1', value: '金额' },
          { cell: 'A2', value: '项目A' },
          { cell: 'B2', value: '30' },
          { cell: 'A3', value: '项目B' },
          { cell: 'B3', value: '10' }
        ]
      }}
      activeCell="A1"
      range="A1:B3"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '更多表格工具' }));
  fireEvent.click(await screen.findByRole('button', { name: '排序' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: /^自定义排序/ }));
  expect(await screen.findByRole('menuitem', { name: 'A（新标题） 升序' })).toBeTruthy();
  fireEvent.click(await screen.findByRole('menuitem', { name: 'B（金额） 升序' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [
      {
        type: 'reorderRangeRows',
        sheetId: 's1',
        range: 'A2:B3',
        sourceRows: [2, 3]
      }
    ]
  });
});

it('protects unsaved destination drafts and splits unsaved source drafts in text-to-columns', async () => {
  const run = vi.fn();
  const props = {
    activeCell: 'A1',
    range: 'A1:A1',
    onRange: vi.fn(),
    onFormula: vi.fn()
  };
  const view = render(
    <OfficeSheetTools
      {...props}
      session={
        {
          capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setRangeValues'] }] },
          values: { 'cell:s1:B1': '未保存备注' },
          run
        } as unknown as OfficeSession
      }
      sheet={{
        sheetId: 's1',
        name: '数据',
        rowCount: 2,
        cells: [{ cell: 'A1', value: '原甲,原乙' }]
      }}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: /^数据/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: /^分列/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '按逗号分列' }));
  expect(run).not.toHaveBeenCalled();

  view.unmount();
  render(
    <OfficeSheetTools
      {...props}
      session={
        {
          capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setRangeValues'] }] },
          values: { 'cell:s1:A1': '新甲,新乙' },
          run
        } as unknown as OfficeSession
      }
      sheet={{ sheetId: 's1', name: '数据', rowCount: 2, cells: [] }}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: /^数据/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: /^分列/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '按逗号分列' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [
      {
        type: 'setRangeValues',
        sheetId: 's1',
        range: 'A1:B1',
        values: [['新甲', '新乙']]
      }
    ]
  });
});

it('measures unsaved cell draft text when auto-fitting column width', async () => {
  const run = vi.fn();
  render(
    <OfficeSheetTools
      session={
        {
          capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setColumnWidth'] }] },
          values: { 'cell:s1:A1': '这是一段尚未保存的超长单元格内容' },
          run
        } as unknown as OfficeSession
      }
      sheet={{
        sheetId: 's1',
        name: '数据',
        rowCount: 1,
        cells: [{ cell: 'A1', value: '短' }]
      }}
      activeCell="A1"
      range="A1:A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '行高列宽' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '自动设置列宽' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [
      {
        type: 'setColumnWidth',
        sheetId: 's1',
        column: 'A',
        width: 34
      }
    ]
  });
});

it('opens the dropdown-validation dialog only when the host wires the command', async () => {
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
  const onDataValidation = vi.fn();
  const renderMenu = (onData?: () => void) => (
    <OfficeSheetTools
      session={{ capabilities: {} } as unknown as OfficeSession}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1"
      onRange={vi.fn()}
      onFormula={vi.fn()}
      onDataValidation={onData}
    />
  );
  const unwiredView = render(renderMenu());
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: /^数据/ }));
  const unwired = await screen.findByRole('menuitem', { name: '下拉选项' });
  expect(unwired.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(unwired);
  expect(onDataValidation).not.toHaveBeenCalled();
  unwiredView.unmount();

  render(renderMenu(onDataValidation));
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: /^数据/ }));
  const wired = await screen.findByRole('menuitem', { name: '下拉选项' });
  expect(wired.getAttribute('aria-disabled')).not.toBe('true');
  fireEvent.click(wired);
  expect(onDataValidation).toHaveBeenCalledOnce();
  vi.unstubAllGlobals();
});

it('sets the workbook calculation mode from the formula menu', async () => {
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
    capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setCalcMode'] }] },
    run
  } as unknown as OfficeSession;
  render(
    <OfficeSheetTools
      session={session}
      sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
      activeCell="A1"
      range="A1:B3"
      onRange={vi.fn()}
      onFormula={vi.fn()}
      calcMode="auto"
      onCalcMode={(mode) =>
        void session.run('transact', { commands: [{ type: 'setCalcMode', mode }] })
      }
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '公式' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '计算选项' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '手动计算' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setCalcMode', mode: 'manual' }]
  });
  vi.unstubAllGlobals();
});

it('inserts cells right and down from the selection when the engine supports insertCells', async () => {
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
  try {
    const run = vi.fn();
    const session = {
      capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['insertCells'] }] },
      run
    } as unknown as OfficeSession;
    render(
      <OfficeSheetTools
        session={session}
        sheet={{ sheetId: 's1', name: '数据', rowCount: 4, cells: [] }}
        activeCell="B2"
        range="B2:C4"
        onRange={vi.fn()}
        onFormula={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '表格插入' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '单元格' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '插入单元格，现有单元格右移' }));
    expect(run).toHaveBeenLastCalledWith('transact', {
      commands: [{ type: 'insertCells', sheetId: 's1', range: 'B2:C4', shift: 'right' }]
    });
    fireEvent.click(screen.getByRole('button', { name: '表格插入' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '单元格' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '插入单元格，现有单元格下移' }));
    expect(run).toHaveBeenLastCalledWith('transact', {
      commands: [{ type: 'insertCells', sheetId: 's1', range: 'B2:C4', shift: 'down' }]
    });
  } finally {
    vi.unstubAllGlobals();
  }
});
