import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OfficeWordTools } from './OfficeWordTools';
import { OfficeSheetTools } from './OfficeSheetTools';
import { OfficeSlideThumbnails } from './OfficeSlideThumbnails';
import { OfficeOutlineEditor } from './OfficeOutlineEditor';
import type { OfficeSession } from './useOfficeSession';
import { OfficeViewActive } from './officeViewState';

afterEach(cleanup);
afterEach(() => vi.unstubAllGlobals());
const session = (inspect: Record<string, unknown>) =>
  ({
    values: {},
    staged: {},
    run: vi.fn(async () => true),
    stage: vi.fn(),
    document: { documentId: 'reference', version: 1, digest: 'test', result: { inspect } }
  }) as unknown as OfficeSession;

it('shows custom Word headings by their actual outline levels and keeps body out of the directory', async () => {
  const focus = vi.fn();
  render(
    <OfficeWordTools
      session={session({
        blocks: [
          {
            blockId: 'a',
            type: 'paragraph',
            style: 'CompanySection',
            outlineLevel: 1,
            text: '公司章节'
          },
          { blockId: 'b', type: 'paragraph', style: 'Body', text: '正文内容' },
          { blockId: 'c', type: 'paragraph', style: 'Heading1', outlineLevel: 9, text: '降为正文' }
        ]
      })}
      activeBlock="a"
      onFocusBlock={focus}
    >
      <article>实际页面</article>
    </OfficeWordTools>
  );
  expect(screen.queryByRole('navigation', { name: '文档大纲' })).toBeNull();
  expect(screen.getByText('实际页面')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^页面/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '显示大纲' }));
  const directory = screen.getByRole('navigation', { name: '文档大纲' });
  expect(within(directory).queryByText('正文内容')).toBeNull();
  expect(within(directory).queryByText('降为正文')).toBeNull();
  fireEvent.click(within(directory).getByRole('button', { name: '公司章节' }));
  expect(focus).toHaveBeenCalledWith('a');
});

it('applies WPS normal Word margins with distinct horizontal and vertical values', async () => {
  const value = session({ blocks: [] });
  render(<OfficeWordTools session={value} expanded onFocusBlock={() => {}} />);
  fireEvent.click(screen.getByRole('tab', { name: '页面' }));
  fireEvent.click(screen.getByRole('button', { name: '页边距' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '常规 · 上下 2.54 / 左右 3.18 cm' }));
  expect(value.run).toHaveBeenCalledWith('transact', {
    commands: [
      {
        type: 'setPageLayout',
        pageLayout: { marginTopPt: 72, marginBottomPt: 72, marginLeftPt: 90, marginRightPt: 90 }
      }
    ]
  });
});

it('saves Word replace-all as one version-bound native command with exact hit count', async () => {
  const value = session({
    blocks: [
      { blockId: 'p1', type: 'paragraph', text: '旧词和旧词', editable: true },
      { blockId: 'p2', type: 'cell', text: '表格旧词', editable: true }
    ]
  });
  render(<OfficeWordTools session={value} onFocusBlock={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: '查找替换' }));
  fireEvent.change(screen.getByRole('textbox', { name: '查找内容' }), {
    target: { value: '旧词' }
  });
  fireEvent.change(screen.getByRole('textbox', { name: '替换内容' }), {
    target: { value: '新词' }
  });
  fireEvent.click(screen.getByRole('button', { name: '全部替换 · 3' }));
  await waitFor(() =>
    expect(value.run).toHaveBeenCalledWith('transact', {
      baseVersion: 1,
      baseDigest: 'test',
      commands: [{ type: 'replaceAllText', find: '旧词', replacement: '新词', expectedMatches: 3 }]
    })
  );
  expect(value.stage).not.toHaveBeenCalled();
  await waitFor(() =>
    expect(screen.getByRole('status', { name: '' }).textContent).toContain('已保存替换 3 处')
  );
});

it('does not offer replace-all when a matched Word paragraph is unsafe', () => {
  const value = session({
    blocks: [{ blockId: 'p1', type: 'paragraph', text: '旧词', editable: false }]
  });
  render(<OfficeWordTools session={value} onFocusBlock={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: '查找替换' }));
  fireEvent.change(screen.getByRole('textbox', { name: '查找内容' }), {
    target: { value: '旧词' }
  });
  expect(screen.getByRole('button', { name: '全部替换 · 1' }).hasAttribute('disabled')).toBe(true);
  expect(screen.getByText(/不可安全替换/)).toBeTruthy();
  expect(value.run).not.toHaveBeenCalled();
});

it('dismisses Excel menus when hiding tools or changing tabs and restores the same selection', async () => {
  const value = session({});
  const formula = vi.fn();
  value.capabilities = {
    formatCapabilities: [{ format: 'xlsx', commands: ['setCellFormula'] }]
  } as OfficeSession['capabilities'];
  const workspace = (active: boolean) => (
    <OfficeViewActive.Provider value={active}>
      <OfficeSheetTools
        session={value}
        sheet={{ sheetId: 's1', name: '预算', rowCount: 4, cells: [] }}
        activeCell="B2"
        range="B2:B4"
        onRange={() => {}}
        onFormula={formula}
      />
    </OfficeViewActive.Provider>
  );
  const mounted = render(workspace(true));
  const more = screen.getByRole('button', { name: '更多表格工具' });
  fireEvent.click(more);
  fireEvent.keyDown(await screen.findByRole('button', { name: '求和' }), { key: 'Escape' });
  expect(more.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(more);
  fireEvent.click(more);
  fireEvent.click(screen.getByRole('button', { name: '收起表格工具栏' }));
  expect(screen.queryByRole('group', { name: '更多表格工具' })).toBeNull();
  expect(screen.queryByRole('button', { name: '表格菜单' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '展开表格工具栏' }));
  const insert = screen.getByRole('button', { name: '表格插入' });
  fireEvent.click(insert);
  expect(insert.getAttribute('aria-expanded')).toBe('true');
  await screen.findByRole('menuitem', { name: '图片' });
  mounted.rerender(workspace(false));
  expect(screen.queryByRole('menuitem', { name: '图片' })).toBeNull();
  mounted.rerender(workspace(true));
  expect(screen.getByRole('button', { name: '表格插入' }).getAttribute('aria-expanded')).toBe(
    'false'
  );
  fireEvent.click(screen.getByRole('button', { name: '更多表格工具' }));
  fireEvent.click(await screen.findByRole('button', { name: '求和' }));
  expect(formula).toHaveBeenCalledExactlyOnceWith('B5', '=SUM(B2:B4)');
  expect(value.run).not.toHaveBeenCalled();
});

it('shows Excel formula and view menus without executing unconnected commands', async () => {
  const value = session({});
  const formula = vi.fn();
  render(
    <OfficeSheetTools
      session={value}
      sheet={{ sheetId: 's1', name: '预算', rowCount: 4, cells: [] }}
      activeCell="B2"
      range="B2:C4"
      onRange={() => {}}
      onFormula={formula}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '公式' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '常用函数' }));
  const sum = await screen.findByRole('menuitem', { name: 'SUM 求和' });
  expect(sum.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(sum);
  expect(formula).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '冻结窗格' }));
  expect(
    (await screen.findByRole('menuitem', { name: '冻结至第2行B列' })).getAttribute('aria-disabled')
  ).toBe('true');
  fireEvent.click(screen.getByRole('menuitem', { name: '显示比例' }));
  expect(
    (await screen.findByRole('menuitem', { name: '125%' })).getAttribute('aria-disabled')
  ).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(screen.getByRole('button', { name: '表格插入' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '行列' }));
  expect(
    (await screen.findByRole('menuitem', { name: '在上方插入3行' })).getAttribute('aria-disabled')
  ).toBe('true');
  expect(screen.getByRole('menuitem', { name: '在右侧插入2列' })).toBeTruthy();
  expect(value.run).not.toHaveBeenCalled();
  expect(value.stage).not.toHaveBeenCalled();
});

it('moves Excel layout tools without duplicates and preserves the selected range command', async () => {
  let resize: (width: number) => void = () => {};
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(element: Element) {
        if (element.classList.contains('office-sheet-toolbar-shell'))
          resize = (width) =>
            this.callback(
              [{ target: element, contentRect: { width } } as ResizeObserverEntry],
              this as unknown as ResizeObserver
            );
      }
      disconnect() {}
    }
  );
  const value = session({});
  value.capabilities = {
    formatCapabilities: [{ format: 'xlsx', commands: ['mergeCells'] }]
  } as OfficeSession['capabilities'];
  render(
    <OfficeSheetTools
      session={value}
      sheet={{ sheetId: 's1', name: '预算', rowCount: 4, cells: [] }}
      activeCell="B2"
      range="B2:C4"
      onRange={() => {}}
      onFormula={vi.fn()}
    />
  );
  act(() => resize(1207));
  const toolbar = screen.getByRole('toolbar', { name: '选区编辑' });
  expect(within(toolbar).getByRole('button', { name: '表格样式' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '文字方向' }));
  expect(
    (await screen.findByRole('menuitem', { name: '竖排文字' })).getAttribute('aria-disabled')
  ).toBe('true');
  act(() => resize(586));
  expect(screen.queryByRole('menuitem', { name: '竖排文字' })).toBeNull();
  expect(within(toolbar).queryByRole('group', { name: '表格布局与数字工具' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '更多表格工具' }));
  const more = await screen.findByRole('group', { name: '更多表格工具' });
  expect(within(more).getByRole('button', { name: '千位分隔样式' }).hasAttribute('disabled')).toBe(
    true
  );
  act(() => resize(1207));
  expect(within(more).queryByRole('group', { name: '表格布局与数字工具' })).toBeNull();
  expect(screen.getAllByRole('button', { name: '合并单元格' })).toHaveLength(1);
  expect(value.run).not.toHaveBeenCalled();
  fireEvent.click(within(toolbar).getByRole('button', { name: '合并单元格' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '合并单元格' }));
  expect(value.run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'mergeCells', sheetId: 's1', range: 'B2:C4' }]
  });
});

it('keeps range commands in the overflow menu and enables them for a multi-cell selection', async () => {
  const value = session({});
  value.capabilities = {
    formatCapabilities: [{ format: 'xlsx', commands: ['setCellFormula'] }]
  } as OfficeSession['capabilities'];
  const sheet = { sheetId: 's1', name: '模板', rowCount: 2, cells: [] };
  const formula = vi.fn();
  const props = { session: value, sheet, activeCell: 'B2', onRange: () => {}, onFormula: formula };
  const { rerender } = render(<OfficeSheetTools {...props} range="B2" />);
  expect(screen.getByRole('toolbar', { name: '选区编辑' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '更多表格工具' }));
  await screen.findByRole('button', { name: '求和' });
  expect(screen.getByRole('button', { name: '求和' }).hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '求和' }));
  expect(formula).not.toHaveBeenCalled();
  rerender(<OfficeSheetTools {...props} range="B2:B4" />);
  fireEvent.click(screen.getByRole('button', { name: '合并单元格' }));
  expect(
    (await screen.findByRole('menuitem', { name: '合并单元格' })).getAttribute('aria-disabled')
  ).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: '合并单元格' }));
  fireEvent.click(screen.getByRole('button', { name: '排序' }));
  expect(
    (await screen.findByRole('menuitem', { name: '降序' })).getAttribute('aria-disabled')
  ).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: '排序' }));
  fireEvent.click(screen.getByRole('button', { name: '求和' }));
  expect(formula).toHaveBeenCalledWith('B5', '=SUM(B2:B4)');
  value.busy = 'transact';
  rerender(<OfficeSheetTools {...props} range="B2:B4" />);
  expect(screen.getByRole('button', { name: '求和' }).hasAttribute('disabled')).toBe(true);
});

it('retains the PPT outline mode across document refreshes and supports arrow-key navigation', () => {
  const select = vi.fn();
  const slide = {
    slideId: 's1',
    elements: [
      {
        elementId: 'e1',
        kind: 'shape',
        name: 'Title',
        capability: 'editable',
        text: '真实标题',
        paragraphs: []
      }
    ]
  };
  const renderSlide = vi.fn(async () => '<svg xmlns="http://www.w3.org/2000/svg"/>');
  const { rerender } = render(
    <OfficeSlideThumbnails
      slides={[slide]}
      selected={0}
      activeSvg=""
      renderSlide={renderSlide}
      onSelect={select}
    />
  );
  fireEvent.keyDown(screen.getByRole('tab', { name: '幻灯片' }), {
    key: 'ArrowRight'
  });
  expect(screen.getByRole('tab', { name: '大纲' }).getAttribute('aria-selected')).toBe('true');
  rerender(
    <OfficeSlideThumbnails
      slides={[slide, { ...slide, slideId: 's2' }]}
      selected={0}
      activeSvg=""
      renderSlide={renderSlide}
      onSelect={select}
    />
  );
  expect(screen.getByRole('tab', { name: '大纲' }).getAttribute('aria-selected')).toBe('true');
  fireEvent.keyDown(screen.getByRole('button', { name: '第 1 页：真实标题' }), {
    key: 'ArrowDown'
  });
  expect(select).toHaveBeenCalledWith(1);
});

it('lets an Excel outline clear an existing format template without rewriting content', async () => {
  const value = session({ sheets: [{ sheetId: 's1', name: '当前表', rowCount: 1, cells: [] }] });
  render(
    <OfficeOutlineEditor
      session={value}
      onClose={() => {}}
      generation={{
        id: 'generation',
        title: '报告',
        format: 'xlsx',
        status: 'planned',
        completedPages: 0,
        pages: [
          {
            title: '第一表',
            purpose: '说明收入',
            status: 'pending',
            templateSheetId: 'sheet-format-old',
            templateSheetName: '收入模板'
          }
        ]
      }}
    />
  );
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '大纲第 1 页工作表模板' }));
  fireEvent.click(screen.getByText('常规表格', { exact: true }));
  fireEvent.click(screen.getByRole('button', { name: '保存大纲' }));
  expect(value.run).toHaveBeenCalledWith('updateoutline', {
    outline: { pages: [{ pageIndex: 1, templateSheetId: '' }], appendPages: [], removePages: [] }
  });
});

it('switches Word between compact and complete controls without duplicating commands or losing the body', async () => {
  const value = session({ blocks: [] });
  const props = {
    session: value,
    onFocusBlock: vi.fn(),
    toolbar: <button>撤销示例</button>,
    expandedToolbar: <button>加粗示例</button>,
    toolbarToggle: <button>切换模式</button>
  };
  const mounted = render(
    <OfficeWordTools {...props}>
      <article>正文保持挂载</article>
    </OfficeWordTools>
  );
  const body = screen.getByText('正文保持挂载');
  expect(screen.getByRole('button', { name: '菜单' })).toBeTruthy();
  expect(screen.queryByRole('tablist', { name: 'Word 完整工具栏' })).toBeNull();
  mounted.rerender(
    <OfficeWordTools {...props} expanded>
      <article>正文保持挂载</article>
    </OfficeWordTools>
  );
  expect(screen.queryByRole('button', { name: '菜单' })).toBeNull();
  expect(screen.getByRole('tab', { name: '开始' }).getAttribute('aria-selected')).toBe('true');
  expect(screen.getAllByRole('button', { name: '查找替换' })).toHaveLength(1);
  expect(screen.getAllByRole('button', { name: '切换模式' })).toHaveLength(1);
  expect(screen.getByRole('button', { name: '加粗示例' })).toBeTruthy();
  fireEvent.click(screen.getByRole('tab', { name: '页面' }));
  expect(screen.queryByRole('button', { name: '加粗示例' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '页面方向' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '横向' }));
  expect(value.run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setPageLayout', pageLayout: { orientation: 'landscape' } }]
  });
  fireEvent.keyDown(screen.getByRole('tab', { name: '页面' }), { key: 'ArrowRight' });
  expect(screen.getByRole('tab', { name: '引用' }).getAttribute('aria-selected')).toBe('true');
  expect(screen.getByRole('button', { name: '插入脚注' }).hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('tab', { name: '视图' }));
  fireEvent.click(screen.getByRole('button', { name: '大纲' }));
  expect(screen.getByRole('navigation', { name: '文档大纲' })).toBeTruthy();
  mounted.rerender(
    <OfficeWordTools {...props}>
      <article>正文保持挂载</article>
    </OfficeWordTools>
  );
  expect(screen.getByText('正文保持挂载')).toBe(body);
  expect(screen.getByRole('button', { name: '菜单' })).toBeTruthy();
  mounted.rerender(
    <OfficeWordTools {...props} expanded>
      <article>正文保持挂载</article>
    </OfficeWordTools>
  );
  expect(screen.getByRole('tab', { name: '开始' }).getAttribute('aria-selected')).toBe('true');
});
