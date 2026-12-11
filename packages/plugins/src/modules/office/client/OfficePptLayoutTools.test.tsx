import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { OfficeElement } from '@keeco/shared/api/types/office';
import type { OfficeSession } from './useOfficeSession';
import { OfficePptAdvancedTools, OfficePptPageActions } from './OfficePptAdvancedTools';

afterEach(cleanup);

it('resizes a table column from the table editor in centimetres', () => {
  const apply = vi.fn();
  const table: OfficeElement = {
    elementId: 'table-1',
    name: 'Table',
    text: '',
    kind: 'table',
    capability: 'editableVerified',
    transformEditable: true,
    xEmu: 0,
    yEmu: 0,
    cxEmu: 3_600_000,
    cyEmu: 1_000_000,
    paragraphs: [],
    cells: [{ row: 0, column: 0, text: 'A', editable: true }],
    tableGeometry: { headerRows: 0, rowHeights: [1_000_000], columnWidths: [1_800_000, 1_800_000] }
  };
  render(
    <OfficePptAdvancedTools
      session={
        { apply, values: {}, document: { result: { inspect: {} } } } as unknown as OfficeSession
      }
      slide={{ slideId: 'slide-1', elements: [table], layout: 'bullets' }}
      element={table}
      pageWidth={9144000}
      pageHeight={5143500}
    />
  );
  fireEvent.click(screen.getByText('编辑表格内容'));
  const firstColumn = screen.getByLabelText('演示表格第 1 列宽度（厘米）') as HTMLInputElement;
  expect(firstColumn.value).toBe('5');
  fireEvent.change(firstColumn, { target: { value: '7' } });
  fireEvent.blur(firstColumn);
  expect(apply).toHaveBeenLastCalledWith('table-column:table-1:0', [
    { type: 'setTableColumnWidth', elementId: 'table-1', column: 0, widthEmu: 2_520_000 }
  ]);
});

it('resizes a table row from the table editor in centimetres', () => {
  const apply = vi.fn();
  const table: OfficeElement = {
    elementId: 'table-1',
    name: 'Table',
    text: '',
    kind: 'table',
    capability: 'editableVerified',
    transformEditable: true,
    xEmu: 0,
    yEmu: 0,
    cxEmu: 3_600_000,
    cyEmu: 2_000_000,
    paragraphs: [],
    cells: [{ row: 0, column: 0, text: 'A', editable: true }],
    tableGeometry: {
      headerRows: 0,
      rowHeights: [720_000, 1_280_000],
      columnWidths: [3_600_000]
    }
  };
  render(
    <OfficePptAdvancedTools
      session={
        { apply, values: {}, document: { result: { inspect: {} } } } as unknown as OfficeSession
      }
      slide={{ slideId: 'slide-1', elements: [table], layout: 'bullets' }}
      element={table}
      pageWidth={9144000}
      pageHeight={5143500}
    />
  );
  fireEvent.click(screen.getByText('编辑表格内容'));
  const firstRow = screen.getByLabelText('演示表格第 1 行高度（厘米）') as HTMLInputElement;
  expect(firstRow.value).toBe('2');
  fireEvent.change(firstRow, { target: { value: '3' } });
  fireEvent.blur(firstRow);
  expect(apply).toHaveBeenLastCalledWith('table-row:table-1:0', [
    { type: 'setTableRowHeight', elementId: 'table-1', row: 0, heightEmu: 1_080_000 }
  ]);
});

it('fills a table cell from the table editor', async () => {
  const apply = vi.fn();
  const table: OfficeElement = {
    elementId: 'table-1',
    name: 'Table',
    text: '',
    kind: 'table',
    capability: 'editableVerified',
    transformEditable: true,
    xEmu: 0,
    yEmu: 0,
    cxEmu: 3_600_000,
    cyEmu: 1_000_000,
    paragraphs: [],
    cells: [{ row: 0, column: 0, text: 'A', editable: true, fillColor: '#112233' }],
    tableGeometry: { headerRows: 0, rowHeights: [1_000_000], columnWidths: [1_800_000, 1_800_000] }
  };
  render(
    <OfficePptAdvancedTools
      session={
        { apply, values: {}, document: { result: { inspect: {} } } } as unknown as OfficeSession
      }
      slide={{ slideId: 'slide-1', elements: [table], layout: 'bullets' }}
      element={table}
      pageWidth={9144000}
      pageHeight={5143500}
    />
  );
  fireEvent.click(screen.getByText('编辑表格内容'));
  fireEvent.click(screen.getByLabelText('单元格填充 1 行 1 列'));
  const palette = await screen.findByRole('listbox', { name: '单元格填充 1 行 1 列' });
  fireEvent.click(within(palette).getByRole('option', { name: '#FADB14' }));
  expect(apply).toHaveBeenLastCalledWith('table-cell-fill:table-1:0:0', [
    { type: 'setTableCellFill', elementId: 'table-1', row: 0, column: 0, fillColor: '#FADB14' }
  ]);
});

it('vertically aligns a table cell from the table editor', () => {
  const apply = vi.fn();
  const table: OfficeElement = {
    elementId: 'table-1',
    name: 'Table',
    text: '',
    kind: 'table',
    capability: 'editableVerified',
    transformEditable: true,
    xEmu: 0,
    yEmu: 0,
    cxEmu: 3_600_000,
    cyEmu: 1_000_000,
    paragraphs: [],
    cells: [{ row: 0, column: 0, text: 'A', editable: true }],
    tableGeometry: { headerRows: 0, rowHeights: [1_000_000], columnWidths: [1_800_000] }
  };
  render(
    <OfficePptAdvancedTools
      session={
        { apply, values: {}, document: { result: { inspect: {} } } } as unknown as OfficeSession
      }
      slide={{ slideId: 'slide-1', elements: [table], layout: 'bullets' }}
      element={table}
      pageWidth={9144000}
      pageHeight={5143500}
    />
  );
  fireEvent.click(screen.getByText('编辑表格内容'));
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '演示表格 1 行 1 列垂直对齐' }));
  fireEvent.click(screen.getByText('垂直居中'));
  expect(apply).toHaveBeenCalledWith('table-cell-anchor:table-1:0:0', [
    { type: 'setTableCellAnchor', elementId: 'table-1', row: 0, column: 0, anchor: 'center' }
  ]);
});

it('explains the page actions on hover and changes the current slide layout', async () => {
  const apply = vi.fn();
  render(
    <OfficePptPageActions
      session={
        {
          apply,
          values: {},
          document: {
            result: {
              inspect: {
                layouts: ['cover', 'agenda', 'bullets', 'columns', 'comparison', 'end']
              }
            }
          }
        } as unknown as OfficeSession
      }
      slide={{ slideId: 'slide-1', elements: [], layout: 'bullets' }}
    />
  );
  const layout = screen.getByRole('combobox', { name: '本页版式' });
  const insert = screen.getByRole('combobox', { name: '新建幻灯片版式' });
  fireEvent.mouseEnter(layout.closest('.office-ribbon-group')!);
  expect(await screen.findByText('切换当前幻灯片的版式')).toBeTruthy();
  fireEvent.mouseLeave(layout.closest('.office-ribbon-group')!);
  fireEvent.mouseEnter(insert.closest('.office-ribbon-group')!);
  expect(await screen.findByText('选择版式，在当前幻灯片后新建一页')).toBeTruthy();
  fireEvent.mouseLeave(insert.closest('.office-ribbon-group')!);
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '本页版式' }));
  fireEvent.click(screen.getByText('对比'));
  expect(apply).toHaveBeenCalledWith(expect.stringMatching(/^layout:/), [
    { type: 'setSlideLayout', slideId: 'slide-1', layout: 'comparison' }
  ]);
});

it('inserts and deletes table rows from the table editor', () => {
  const apply = vi.fn();
  render(
    <OfficePptAdvancedTools
      session={
        {
          apply,
          values: {},
          document: { result: { inspect: { layouts: ['cover'] } } }
        } as unknown as OfficeSession
      }
      slide={{ slideId: 'slide-1', elements: [], layout: 'cover' }}
      pageWidth={9144000}
      pageHeight={5143500}
      element={
        {
          elementId: 'tbl-1',
          kind: 'table',
          name: 'Table 1',
          capability: 'editableVerified',
          text: '',
          paragraphs: [],
          cells: [
            { row: 0, column: 0, text: 'A1', editable: true },
            { row: 0, column: 1, text: 'B1', editable: true },
            { row: 1, column: 0, text: 'A2', editable: true },
            { row: 1, column: 1, text: 'B2', editable: true }
          ]
        } as unknown as OfficeElement
      }
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '在第 1 行后插入行' }));
  expect(apply).toHaveBeenLastCalledWith('table-row:tbl-1:insert:0', [
    { type: 'insertTableRow', elementId: 'tbl-1', row: 0, sourceRow: 0 }
  ]);
  fireEvent.click(screen.getByRole('button', { name: '删除第 2 行' }));
  expect(apply).toHaveBeenLastCalledWith('table-row:tbl-1:delete:1', [
    { type: 'deleteTableRow', elementId: 'tbl-1', row: 1 }
  ]);
});

it('inserts and deletes table columns from the table editor', () => {
  const apply = vi.fn();
  render(
    <OfficePptAdvancedTools
      session={
        {
          apply,
          values: {},
          document: { result: { inspect: { layouts: ['cover'] } } }
        } as unknown as OfficeSession
      }
      slide={{ slideId: 'slide-1', elements: [], layout: 'cover' }}
      pageWidth={9144000}
      pageHeight={5143500}
      element={
        {
          elementId: 'tbl-1',
          kind: 'table',
          name: 'Table 1',
          capability: 'editableVerified',
          text: '',
          paragraphs: [],
          cells: [
            { row: 0, column: 0, text: 'A1', editable: true },
            { row: 0, column: 1, text: 'B1', editable: true },
            { row: 1, column: 0, text: 'A2', editable: true },
            { row: 1, column: 1, text: 'B2', editable: true }
          ]
        } as unknown as OfficeElement
      }
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '在第 1 列后插入列' }));
  expect(apply).toHaveBeenLastCalledWith('table-column:tbl-1:insert:0', [
    { type: 'insertTableColumn', elementId: 'tbl-1', column: 0, sourceColumn: 0 }
  ]);
  fireEvent.click(screen.getByRole('button', { name: '删除第 2 列' }));
  expect(apply).toHaveBeenLastCalledWith('table-column:tbl-1:delete:1', [
    { type: 'deleteTableColumn', elementId: 'tbl-1', column: 1 }
  ]);
});

it('disables row operations on a table with merged cells', () => {
  render(
    <OfficePptAdvancedTools
      session={
        {
          apply: vi.fn(),
          values: {},
          document: { result: { inspect: { layouts: ['cover'] } } }
        } as unknown as OfficeSession
      }
      slide={{ slideId: 'slide-1', elements: [], layout: 'cover' }}
      pageWidth={9144000}
      pageHeight={5143500}
      element={
        {
          elementId: 'tbl-1',
          kind: 'table',
          name: 'Table 1',
          capability: 'editableVerified',
          text: '',
          paragraphs: [],
          cells: [
            { row: 0, column: 0, text: 'A1', editable: false },
            { row: 0, column: 1, text: '', editable: true }
          ]
        } as unknown as OfficeElement
      }
    />
  );
  expect(
    (screen.getByRole('button', { name: '在第 1 行后插入行' }) as HTMLButtonElement).disabled
  ).toBe(true);
  expect((screen.getByRole('button', { name: '删除第 1 行' }) as HTMLButtonElement).disabled).toBe(
    true
  );
});

it('shows shapes that stayed on the page after a layout change', () => {
  render(
    <OfficePptAdvancedTools
      session={
        {
          apply: vi.fn(),
          values: {},
          layoutNotice: '留在页上：Body 1',
          document: { result: { inspect: { layouts: ['cover', 'section'] } } }
        } as unknown as OfficeSession
      }
      slide={{ slideId: 'slide-1', elements: [], layout: 'cover' }}
      pageWidth={9144000}
      pageHeight={5143500}
    />
  );
  expect(screen.getByRole('status').textContent).toBe('留在页上：Body 1');
});

it('opens the outline after the layout control and navigates to a slide', async () => {
  const onSelectSlide = vi.fn();
  const slides = [
    { slideId: 'slide-1', elements: [], layout: 'cover' },
    { slideId: 'slide-2', elements: [], layout: 'bullets' }
  ];
  render(
    <OfficePptPageActions
      session={
        {
          apply: vi.fn(),
          document: { result: { inspect: { layouts: ['cover', 'bullets'] } } }
        } as unknown as OfficeSession
      }
      slide={slides[0]}
      slides={slides}
      onSelectSlide={onSelectSlide}
    />
  );
  const outline = screen.getByRole('button', { name: '大纲' });
  const layout = screen.getByRole('combobox', { name: '本页版式' });
  expect(layout.compareDocumentPosition(outline) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.queryByRole('navigation', { name: '幻灯片大纲' })).toBeNull();
  fireEvent.click(outline);
  const navigation = await screen.findByRole('navigation', { name: '幻灯片大纲' });
  expect(navigation.querySelector('[aria-current="page"]')?.textContent).toContain('1.');
  fireEvent.click(screen.getByRole('button', { name: '2. 幻灯片' }));
  expect(onSelectSlide).toHaveBeenCalledWith(1);
  expect(outline.getAttribute('aria-expanded')).toBe('false');
});

it('restyles a table from the style gallery and banding toggles', () => {
  const apply = vi.fn();
  const table: OfficeElement = {
    elementId: 'table-1',
    name: 'Table',
    text: '',
    kind: 'table',
    capability: 'editableVerified',
    transformEditable: true,
    xEmu: 0,
    yEmu: 0,
    cxEmu: 3_600_000,
    cyEmu: 1_000_000,
    paragraphs: [],
    cells: [{ row: 0, column: 0, text: 'A', editable: true }],
    tableGeometry: { headerRows: 1, rowHeights: [1_000_000], columnWidths: [1_800_000] },
    tableStyle: {
      styleId: '{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}',
      firstRow: true,
      lastRow: false,
      firstColumn: false,
      lastColumn: false,
      bandColumn: false,
      bandRow: true
    }
  };
  render(
    <OfficePptAdvancedTools
      session={
        { apply, values: {}, document: { result: { inspect: {} } } } as unknown as OfficeSession
      }
      slide={{ slideId: 'slide-1', elements: [table], layout: 'bullets' }}
      element={table}
      pageWidth={9144000}
      pageHeight={5143500}
    />
  );
  fireEvent.click(screen.getByText('编辑表格内容'));
  const gallery = screen.getByRole('group', { name: '表格样式' });
  // The table's current style is pressed; choosing another dispatches setTableStyle.
  expect(
    within(gallery)
      .getByRole('button', { name: '中等样式 2 - 强调 1' })
      .getAttribute('aria-pressed')
  ).toBe('true');
  fireEvent.click(within(gallery).getByRole('button', { name: '主题表格样式' }));
  expect(apply).toHaveBeenLastCalledWith(
    'table-style:table-1:{A7C3E1B2-4D55-4F10-9B6E-0C8F2A91D4E7}',
    [
      {
        type: 'setTableStyle',
        elementId: 'table-1',
        styleId: '{A7C3E1B2-4D55-4F10-9B6E-0C8F2A91D4E7}'
      }
    ]
  );
  // Toggling a banding flag sends only that boolean, letting the rest persist.
  fireEvent.click(within(gallery).getByRole('checkbox', { name: '标题行' }));
  expect(apply).toHaveBeenLastCalledWith('table-style:table-1:firstRow', [
    { type: 'setTableStyle', elementId: 'table-1', firstRow: false }
  ]);
});

it('applies a transition to the current slide and to the whole deck from the 切换 tab', () => {
  const apply = vi.fn();
  const slides = [
    { slideId: 'slide-1', elements: [], layout: 'cover' },
    { slideId: 'slide-2', elements: [], layout: 'bullets' }
  ];
  render(
    <OfficePptAdvancedTools
      session={
        {
          apply,
          values: {},
          document: {
            result: {
              inspect: { layouts: ['cover', 'bullets'], slides }
            }
          }
        } as unknown as OfficeSession
      }
      slide={{
        slideId: 'slide-1',
        elements: [],
        layout: 'cover',
        transition: { effect: 'fade', durationMs: 1000 }
      }}
      pageWidth={9144000}
      pageHeight={5143500}
    />
  );
  fireEvent.click(screen.getByRole('tab', { name: '切换' }));
  const gallery = screen.getByRole('group', { name: '切换效果' });
  // The current transition is pressed; picking another sends setSlideTransition.
  expect(
    within(gallery).getByRole('button', { name: '淡出淡入' }).getAttribute('aria-pressed')
  ).toBe('true');
  fireEvent.click(within(gallery).getByRole('button', { name: '推入' }));
  expect(apply).toHaveBeenLastCalledWith('transition:slide-1:push:', [
    { type: 'setSlideTransition', slideId: 'slide-1', effect: 'push' }
  ]);
  // 应用到全部 writes the current transition onto every slide.
  fireEvent.click(screen.getByRole('button', { name: '应用到全部' }));
  expect(apply).toHaveBeenLastCalledWith('transition:all:fade:', [
    { type: 'setSlideTransition', slideId: 'slide-1', effect: 'fade' },
    { type: 'setSlideTransition', slideId: 'slide-2', effect: 'fade' }
  ]);
});

it('attaches and clears an external hyperlink from the 插入 tab', () => {
  const apply = vi.fn();
  const element: OfficeElement = {
    elementId: 'shape-1',
    kind: 'text',
    name: 'Title',
    capability: 'editableVerified',
    text: '标题',
    paragraphs: []
  } as unknown as OfficeElement;
  render(
    <OfficePptAdvancedTools
      session={
        {
          apply,
          values: {},
          document: { result: { inspect: { layouts: ['cover'] } } }
        } as unknown as OfficeSession
      }
      slide={{ slideId: 'slide-1', elements: [element], layout: 'cover' }}
      pageWidth={9144000}
      pageHeight={5143500}
      element={element}
    />
  );
  fireEvent.click(screen.getByRole('tab', { name: '插入' }));
  fireEvent.click(screen.getByRole('button', { name: '链接' }));
  const field = screen.getByRole('textbox', { name: '链接地址' });
  fireEvent.change(field, { target: { value: '  https://keeco.example/a?b=1  ' } });
  fireEvent.click(screen.getByRole('button', { name: '应用' }));
  expect(apply).toHaveBeenLastCalledWith('hyperlink:shape-1:https://keeco.example/a?b=1', [
    { type: 'setElementHyperlink', elementId: 'shape-1', url: 'https://keeco.example/a?b=1' }
  ]);
});

it('refuses an invalid hyperlink address without dispatching', () => {
  const apply = vi.fn();
  const element: OfficeElement = {
    elementId: 'shape-1',
    kind: 'text',
    name: 'Title',
    capability: 'editableVerified',
    text: '标题',
    paragraphs: []
  } as unknown as OfficeElement;
  render(
    <OfficePptAdvancedTools
      session={
        {
          apply,
          values: {},
          document: { result: { inspect: { layouts: ['cover'] } } }
        } as unknown as OfficeSession
      }
      slide={{ slideId: 'slide-1', elements: [element], layout: 'cover' }}
      pageWidth={9144000}
      pageHeight={5143500}
      element={element}
    />
  );
  fireEvent.click(screen.getByRole('tab', { name: '插入' }));
  fireEvent.click(screen.getByRole('button', { name: '链接' }));
  fireEvent.change(screen.getByRole('textbox', { name: '链接地址' }), {
    target: { value: 'javascript:alert(1)' }
  });
  fireEvent.click(screen.getByRole('button', { name: '应用' }));
  expect(apply).not.toHaveBeenCalled();
  expect(screen.getByRole('alert').textContent).toContain('请输入完整的');
});

it('removes an existing hyperlink', () => {
  const apply = vi.fn();
  const element: OfficeElement = {
    elementId: 'shape-1',
    kind: 'text',
    name: 'Title',
    capability: 'editableVerified',
    text: '标题',
    hyperlink: 'https://keeco.example/old',
    paragraphs: []
  } as unknown as OfficeElement;
  render(
    <OfficePptAdvancedTools
      session={
        {
          apply,
          values: {},
          document: { result: { inspect: { layouts: ['cover'] } } }
        } as unknown as OfficeSession
      }
      slide={{ slideId: 'slide-1', elements: [element], layout: 'cover' }}
      pageWidth={9144000}
      pageHeight={5143500}
      element={element}
    />
  );
  fireEvent.click(screen.getByRole('tab', { name: '插入' }));
  fireEvent.click(screen.getByRole('button', { name: '链接' }));
  fireEvent.click(screen.getByRole('button', { name: '移除链接' }));
  expect(apply).toHaveBeenLastCalledWith('hyperlink:shape-1:', [
    { type: 'setElementHyperlink', elementId: 'shape-1', url: '' }
  ]);
});
