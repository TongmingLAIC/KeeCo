import {
  act,
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OfficeSheetEditor } from './OfficeStructuredEditors';
import { OfficeViewActive } from './officeViewState';
import type { OfficeSession } from './useOfficeSession';
import type { XlsxSheet } from '@keeco/shared/api/types/office';
import { applyWordFormatChange, wordParagraphStyle, wordTextStyle } from './OfficeWordStyle';

// The sheet grid mounts through a lazy editor chunk; give async waits slack over 1s.
configure({ asyncUtilTimeout: 10_000 });

afterEach(cleanup);
function mountSheet(extra: Partial<XlsxSheet> = {}, run = vi.fn()) {
  const session = {
    document: {
      documentId: 'integration-sheet',
      version: 1,
      format: 'xlsx',
      digest: 'one',
      result: {
        inspect: {
          kind: 'xlsx',
          sheets: [
            {
              sheetId: 's1',
              name: 'Sheet1',
              rowCount: 5,
              columnCount: 5,
              cells: [
                { cell: 'A1', value: 'source', format: { bold: true } },
                { cell: 'C1', value: 'found' }
              ],
              window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 },
              ...extra
            }
          ]
        }
      }
    },
    capabilities: {
      formatCapabilities: [
        {
          format: 'xlsx',
          commands: ['setCellStyle', 'setRangeStyle', 'setColumnHidden', 'setRangeValues']
        }
      ]
    },
    staged: {},
    values: {},
    stage: vi.fn(),
    run,
    busy: '',
    dirty: false
  } as unknown as OfficeSession;
  render(
    <OfficeViewActive.Provider value={true}>
      <OfficeSheetEditor session={session} onSelection={vi.fn()} />
    </OfficeViewActive.Provider>
  );
  return session;
}

it('mounts all combined sheet controls and finds a cell', async () => {
  mountSheet();
  fireEvent.click(screen.getByRole('button', { name: '查找和替换' }));
  const query = await screen.findByRole('textbox', { name: '查找内容' });
  fireEvent.change(query, { target: { value: 'found' } });
  fireEvent.click(screen.getByRole('button', { name: '查找下一个' }));
  await waitFor(() =>
    expect(
      screen.getByRole('gridcell', { name: 'Sheet1 C1 单元格' }).getAttribute('aria-selected')
    ).toBe('true')
  );
});

it('removes hidden columns, skips them with the keyboard, and offers recovery', async () => {
  const session = mountSheet({ hiddenColumns: ['B'] });
  expect(screen.queryByRole('gridcell', { name: 'Sheet1 B1 单元格' })).toBeNull();
  const a = screen.getByRole('gridcell', { name: 'Sheet1 A1 单元格' });
  fireEvent.pointerDown(a, { button: 0, pointerId: 1 });
  fireEvent.keyDown(a, { key: 'ArrowRight' });
  await waitFor(() =>
    expect(
      screen.getByRole('gridcell', { name: 'Sheet1 C1 单元格' }).getAttribute('aria-selected')
    ).toBe('true')
  );
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '显示此区域的隐藏列' }));
  expect(session.run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setColumnHidden', sheetId: 's1', column: 'B', hidden: false }]
  });
});

it('paints the final dragged range only on release and cancels from the toolbar', () => {
  const session = mountSheet();
  const painter = screen.getByRole('button', { name: '格式刷' });
  fireEvent.click(painter);
  const b = screen.getByRole('gridcell', { name: 'Sheet1 B2 单元格' });
  fireEvent.pointerDown(b, { button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse' });
  expect(session.stage).not.toHaveBeenCalled();
  fireEvent.pointerEnter(screen.getByRole('gridcell', { name: 'Sheet1 D4 单元格' }), {
    buttons: 1,
    pointerId: 1
  });
  fireEvent.pointerUp(window, { pointerId: 1 });
  expect(session.stage).toHaveBeenCalledWith(expect.any(String), [
    { type: 'setRangeStyle', sheetId: 's1', range: 'B2:D4', style: { bold: true } }
  ]);
  fireEvent.pointerDown(screen.getByRole('gridcell', { name: 'Sheet1 A1 单元格' }), {
    button: 0,
    pointerId: 2
  });
  fireEvent.click(painter);
  painter.focus();
  fireEvent.keyDown(painter, { key: 'Escape' });
  expect(painter.getAttribute('aria-pressed')).toBe('false');
});

it('shows rotated text while reading and keeps the plain text input for editing', () => {
  mountSheet({ cells: [{ cell: 'A1', value: '旋转文字', format: { textRotation: 90 } }] });
  const cell = screen.getByRole('gridcell', { name: 'Sheet1 A1 单元格' });
  expect(cell.querySelector('[data-cell-rotation="90"]')?.textContent).toBe('旋转文字');
  fireEvent.doubleClick(cell);
  expect(screen.getByRole('textbox', { name: 'Sheet1 A1' })).toBeTruthy();
  expect(cell.querySelector('[data-cell-rotation]')).toBeNull();
});

it('clears character spacing and scale together and renders distributed paragraphs with valid CSS', () => {
  const format = { charSpacingPt: 3, characterScale: 200 };
  applyWordFormatChange(format, { clearFormatting: true }, { charSpacingPt: 1 });
  expect(format).toEqual({ charSpacingPt: 1 });
  expect(wordParagraphStyle({ align: 'distribute' })).toMatchObject({
    textAlign: 'justify',
    textAlignLast: 'justify',
    textJustify: 'inter-character'
  });
});

it('frames a boxed paragraph on all four edges with its own border colour', () => {
  expect(wordParagraphStyle({ border: 'box' })).toMatchObject({
    border: '1px solid currentColor'
  });
  expect(wordParagraphStyle({ border: 'box', borderColor: '#3366CC' })).toMatchObject({
    border: '1px solid #3366CC'
  });
  expect(wordParagraphStyle({ border: 'horizontal' })).not.toHaveProperty('border');
});

it('lays out a right-to-left run without reordering the paragraph', () => {
  expect(wordTextStyle({ rtl: true })).toMatchObject({ direction: 'rtl', unicodeBidi: 'embed' });
  expect(wordTextStyle({})).not.toHaveProperty('direction');
});

it('moves keyboard focus to a visible cell when the active column becomes hidden', async () => {
  mountSheet({ hiddenColumns: ['A'] });
  const next = screen.getByRole('gridcell', { name: 'Sheet1 B1 单元格' });
  await waitFor(() => expect(document.activeElement).toBe(next));
  expect(next.tabIndex).toBe(0);
});

it('reports replacement success only after the transaction succeeds', async () => {
  let resolvePending!: (saved: boolean) => void;
  const pending = new Promise<boolean>((resolve) => {
    resolvePending = resolve;
  });
  const run = vi.fn().mockReturnValue(pending);
  mountSheet({}, run);
  fireEvent.click(screen.getByRole('button', { name: '查找和替换' }));
  fireEvent.change(await screen.findByRole('textbox', { name: '查找内容' }), {
    target: { value: 'found' }
  });
  fireEvent.change(screen.getByRole('textbox', { name: '替换为' }), {
    target: { value: 'updated' }
  });
  fireEvent.click(screen.getByRole('button', { name: '全部替换' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setRangeValues', sheetId: 's1', range: 'C1', values: [['updated']] }]
  });
  expect(screen.queryByText('已替换 1 个单元格')).toBeNull();
  await act(async () => resolvePending(true));
  expect(screen.getByText('已替换 1 个单元格')).toBeTruthy();

  // A later failed transaction must also clear the previous success message.
  let resolveFailed!: (saved: boolean) => void;
  const failed = new Promise<boolean>((resolve) => {
    resolveFailed = resolve;
  });
  run.mockReturnValue(failed);
  fireEvent.click(screen.getByRole('button', { name: '全部替换' }));
  expect(screen.queryByText('已替换 1 个单元格')).toBeNull();
  await act(async () => resolveFailed(false));
  expect(screen.queryByText('已替换 1 个单元格')).toBeNull();
});

it('counts matching cells live and skips formulas when navigating find results', async () => {
  mountSheet({
    cells: [
      { cell: 'A1', value: 'found', formula: '"found"' },
      { cell: 'B1', value: 'found found' },
      { cell: 'C1', value: 'FOUND' }
    ]
  });
  fireEvent.click(screen.getByRole('button', { name: '查找和替换' }));
  const query = await screen.findByRole('textbox', { name: '查找内容' });
  fireEvent.change(query, { target: { value: 'found' } });
  expect(screen.getByText('找到 2 个单元格')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '查找下一个' }));
  await waitFor(() =>
    expect(
      screen.getByRole('gridcell', { name: 'Sheet1 B1 单元格' }).getAttribute('aria-selected')
    ).toBe('true')
  );
  fireEvent.click(screen.getByRole('button', { name: '查找下一个' }));
  fireEvent.click(screen.getByRole('button', { name: '查找下一个' }));
  await waitFor(() =>
    expect(
      screen.getByRole('gridcell', { name: 'Sheet1 B1 单元格' }).getAttribute('aria-selected')
    ).toBe('true')
  );
  fireEvent.change(query, { target: { value: 'absent' } });
  expect(screen.getByText('找到 0 个单元格')).toBeTruthy();
  fireEvent.change(query, { target: { value: '' } });
  expect(screen.queryByText('找到 0 个单元格')).toBeNull();
});

it('keeps truncated cells findable while skipping them during replacement and reporting accurately', async () => {
  const run = vi.fn().mockResolvedValue(true);
  mountSheet(
    {
      cells: [
        { cell: 'A1', value: 'draft preview', truncated: true },
        { cell: 'B1', value: 'other' }
      ]
    },
    run
  );
  fireEvent.click(screen.getByRole('button', { name: '查找和替换' }));
  const query = await screen.findByRole('textbox', { name: '查找内容' });
  fireEvent.change(query, { target: { value: 'draft' } });
  fireEvent.change(screen.getByRole('textbox', { name: '替换为' }), {
    target: { value: 'final' }
  });
  expect(screen.getByText('找到 1 个单元格')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: '全部替换' }));
  expect(run).not.toHaveBeenCalled();
  expect(screen.getByText('已跳过 1 个未完整读取的单元格，未执行替换')).toBeTruthy();
  expect(screen.queryByText('未找到匹配的单元格')).toBeNull();

  cleanup();
  const mixedRun = vi.fn().mockResolvedValue(true);
  mountSheet(
    {
      cells: [
        { cell: 'A1', value: 'draft preview', truncated: true },
        { cell: 'C1', value: 'draft' }
      ]
    },
    mixedRun
  );
  fireEvent.click(screen.getByRole('button', { name: '查找和替换' }));
  fireEvent.change(await screen.findByRole('textbox', { name: '查找内容' }), {
    target: { value: 'draft' }
  });
  fireEvent.change(screen.getByRole('textbox', { name: '替换为' }), {
    target: { value: 'final' }
  });
  expect(screen.getByText('找到 2 个单元格')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: '全部替换' }));
  expect(mixedRun).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setRangeValues', sheetId: 's1', range: 'C1', values: [['final']] }]
  });
  expect(await screen.findByText('已替换 1 个单元格，已跳过 1 个未完整读取的单元格')).toBeTruthy();
}, 60_000);
