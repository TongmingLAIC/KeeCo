import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OfficeReadOnlyPreview, WordReader } from './OfficeReadOnlyPreview';
import { OfficeBytesPreview } from './OfficeBytesPreview';
import { FileVisualPreview } from '@keeco/components/advanced/resourceDocument/FileVisualPreview';
import { invokeOffice } from '@keeco/plugins/documents/client/api/office';
import { type OfficeDocument } from '@keeco/shared/api/types/office';
import { ApiError } from '@keeco/shared/api/errors';
import { OfficeViewActive } from './officeViewState';

vi.mock('@keeco/plugins/documents/client/api/office', async (original) => ({
  ...(await original<typeof import('@keeco/plugins/documents/client/api/office')>()),
  invokeOffice: vi.fn()
}));
const base: OfficeDocument = {
  documentId: 'document-a',
  version: 1,
  digest: 'a'.repeat(64),
  format: 'text'
};
afterEach(cleanup);
beforeEach(() => {
  vi.mocked(invokeOffice).mockReset();
});

it('limits byte preview loading to the sheet while retaining its paging controls', () => {
  const worker = { postMessage: vi.fn(), terminate: vi.fn(), onmessage: vi.fn() };
  vi.stubGlobal(
    'Worker',
    vi.fn(function () {
      return worker;
    })
  );
  const show = (row: number) => {
    const sheet = { name: '汇总', rowCount: 45, cells: [{ cell: 'A' + row, value: '数据' + row }] };
    act(() => worker.onmessage({ data: { result: { targets: [sheet.name], sheet } } }));
  };
  try {
    render(<OfficeBytesPreview bytes={new Uint8Array(1)} format="xlsx" onFailure={vi.fn()} />);
    expect(screen.getByRole('status', { name: '正在读取文件…' })).toBeTruthy();
    show(1);
    expect(screen.getByText('数据1')).toBeTruthy();
    const next = screen.getByRole('button', { name: '下一页' });
    fireEvent.click(next);
    expect(screen.getByRole('button', { name: '下一页' })).toBe(next);
    expect(next.hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('status', { name: '正在读取文件…' })).toBeTruthy();
    show(41);
    expect(screen.getByText('数据41')).toBeTruthy();
    expect(screen.queryByRole('status', { name: '正在读取文件…' })).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('keeps delivery unavailable while opening or after access loss', async () => {
  vi.mocked(invokeOffice).mockRejectedValueOnce(new ApiError(403, 'access revoked'));
  render(<OfficeReadOnlyPreview name="review.docx" attachmentId="source" allowDelivery />);
  expect(screen.queryByRole('button', { name: '下载附件' })).toBeNull();
  await screen.findByText('暂无查看权限');
  expect(screen.queryByRole('button', { name: /下载|转发/ })).toBeNull();
});

it('reads phone slides in order without toolbars and releases them when inactive', async () => {
  vi.stubGlobal('matchMedia', () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {}
  }));
  const revoke = vi.fn();
  vi.stubGlobal(
    'URL',
    class extends URL {
      static override createObjectURL = () => 'blob:slide';
      static override revokeObjectURL = revoke;
    }
  );
  const slides = ['first', 'next'].map((slideId) => ({ slideId, elements: [] }));
  const deck = { ...base, format: 'pptx' as const, version: 3 };
  vi.mocked(invokeOffice).mockImplementation(async (operation) =>
    operation === 'render'
      ? { ...deck, result: { svg: '<svg/>' } }
      : { ...deck, result: { inspect: { slides } } }
  );
  const reader = (active: boolean) => (
    <OfficeViewActive value={active}>
      <OfficeReadOnlyPreview name="报告.pptx" documentId={deck.documentId} allowDelivery />
    </OfficeViewActive>
  );
  try {
    const view = render(reader(true));
    await screen.findByRole('img', { name: '幻灯片 1' });
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByText('只读')).toBeNull();
    expect(screen.queryByLabelText('选择页面或工作表')).toBeNull();
    await screen.findByRole('img', { name: '幻灯片 2' });
    expect(screen.getAllByRole('img').map((img) => img.getAttribute('alt'))).toEqual([
      '幻灯片 1',
      '幻灯片 2'
    ]);
    expect(invokeOffice).toHaveBeenLastCalledWith(
      'render',
      { documentId: deck.documentId, targetVersion: 3, slideId: 'next' },
      undefined,
      expect.any(AbortSignal)
    );
    view.rerender(reader(false));
    expect(revoke).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('status', { name: '正在读取文件…' })).toBeNull();
    vi.mocked(invokeOffice).mockRejectedValueOnce(new ApiError(403, 'access revoked'));
    view.rerender(reader(true));
    await screen.findByText('暂无查看权限');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('reads paginated source without an editor or any mutation request', async () => {
  vi.mocked(invokeOffice).mockImplementation(async (_operation, input) => ({
    ...base,
    result: {
      inspect: input.sourceOffset
        ? { text: '第二页', partial: false, startCharacter: 3, nextCharacter: 6, characterCount: 6 }
        : { text: '第一页', partial: true, startCharacter: 0, nextCharacter: 3, characterCount: 6 }
    }
  }));
  const { container } = render(
    <OfficeReadOnlyPreview name="notes.txt" documentId={base.documentId} />
  );
  await screen.findByText('第一页');
  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  await screen.findByText('第二页');
  fireEvent.click(screen.getByRole('button', { name: '上一页' }));
  await screen.findByText('第一页');
  fireEvent.keyDown(container, { key: 's', metaKey: true });
  expect(container.querySelector('textarea,[contenteditable="true"],.monaco-editor')).toBeNull();
  expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
  expect(invokeOffice).toHaveBeenCalledTimes(3);
  expect(vi.mocked(invokeOffice).mock.calls.every(([operation]) => operation === 'inspect')).toBe(
    true
  );
});

it('reads through every mobile Word block and joins source windows without paging controls', async () => {
  vi.stubGlobal('matchMedia', () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {}
  }));
  try {
    const { unmount } = render(
      <WordReader
        blocks={Array.from({ length: 83 }, (_, index) => ({
          blockId: 'p' + index,
          type: 'paragraph' as const,
          text: 'Paragraph ' + index
        }))}
      />
    );
    expect(screen.getByText('Paragraph 82')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '下一段' })).toBeNull();
    unmount();
    vi.mocked(invokeOffice).mockImplementation(async (_operation, input) => ({
      ...base,
      format: 'markdown',
      result: {
        inspect: input.sourceOffset
          ? { text: '尾行', partial: false, startCharacter: 3 }
          : { text: '# 页', partial: true, startCharacter: 0, nextCharacter: 3 }
      }
    }));
    const source = render(<OfficeReadOnlyPreview name="notes.md" documentId={base.documentId} />);
    await screen.findByRole('heading', { name: '页尾行' });
    expect(screen.queryByRole('button', { name: '下一页' })).toBeNull();
    source.unmount();
    const loadBlob = vi.fn();
    render(
      <FileVisualPreview
        sourceKey="unknown"
        name="project.bin"
        mediaType="application/octet-stream"
        loadBlob={loadBlob}
      />
    );
    expect(await screen.findByText('请在电脑端查看')).toBeTruthy();
    expect(loadBlob).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('reads Word paragraphs and tables without opening a mutable session', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'docx',
    result: {
      inspect: {
        blocks: [
          { blockId: 'p1', type: 'paragraph', text: '正文内容' },
          {
            blockId: 'p-rule',
            type: 'paragraph',
            text: '带下边框段落',
            format: { border: 'horizontal' }
          },
          {
            blockId: 'p-list',
            type: 'paragraph',
            text: 'Numbered paragraph',
            list: { label: '2.1', level: 1, format: 'decimal' }
          },
          {
            blockId: 't1',
            type: 'table',
            cells: [
              {
                row: 0,
                column: 0,
                rowSpan: 1,
                columnSpan: 1,
                children: [{ type: 'paragraph', blockId: 'p2' }]
              }
            ]
          },
          {
            blockId: 'p2',
            type: 'paragraph',
            text: '表格内容',
            list: { label: 'B.', level: 0, format: 'upperLetter' }
          }
        ]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="notes.docx" documentId={base.documentId} />);
  await screen.findByText('正文内容');
  expect(screen.getByText('Numbered paragraph').closest('p')?.textContent).toBe(
    '2.1 Numbered paragraph'
  );
  expect(
    (screen.getByText('带下边框段落').closest('p') as HTMLParagraphElement).style.borderBottom
  ).toBe('1px solid');
  expect(screen.getByRole('cell').textContent).toBe('B. 表格内容');
  expect(screen.getAllByText('表格内容')).toHaveLength(1);
  expect(invokeOffice).toHaveBeenCalledTimes(1);
});

it('applies read-only Word cell width, no-wrap, fit-text and text direction', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'docx',
    result: {
      inspect: {
        blocks: [
          {
            blockId: 't1',
            type: 'table',
            cells: [
              {
                row: 0,
                column: 0,
                rowSpan: 1,
                columnSpan: 1,
                widthPt: 80,
                noWrap: true,
                fitText: true,
                textDirection: 'tbRl',
                children: [{ type: 'paragraph', blockId: 'p2' }]
              }
            ]
          },
          { blockId: 'p2', type: 'paragraph', text: '竖排单元格' }
        ]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="notes.docx" documentId={base.documentId} />);
  const cell = (await screen.findByText('竖排单元格')).closest('td') as HTMLTableCellElement;
  expect(cell.style.width).toBe('80pt');
  expect(cell.style.whiteSpace).toBe('nowrap');
  expect(cell.style.fontSize).toBe('0.85em');
  expect(cell.style.writingMode).toBe('vertical-rl');
});

it('paints a read-only Word table cell background, alignment and border', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'docx',
    result: {
      inspect: {
        blocks: [
          {
            blockId: 't1',
            type: 'table',
            cells: [
              {
                row: 0,
                column: 0,
                rowSpan: 1,
                columnSpan: 1,
                background: 'FFF2CC',
                verticalAlign: 'middle',
                cellMarginPt: 4,
                border: 'box',
                children: [{ type: 'paragraph', blockId: 'p2' }]
              }
            ]
          },
          { blockId: 'p2', type: 'paragraph', text: '着色单元格' }
        ]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="notes.docx" documentId={base.documentId} />);
  const cell = (await screen.findByText('着色单元格')).closest('td') as HTMLTableCellElement;
  expect(cell.style.background).toBe('rgb(255, 242, 204)');
  expect(cell.style.verticalAlign).toBe('middle');
  expect(cell.style.padding).toBe('4pt');
  expect(cell.style.border).toBe('1px solid');
});

it('indents a nested list item by its level in the read-only reader', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'docx',
    result: {
      inspect: {
        blocks: [
          {
            blockId: 'p1',
            type: 'paragraph',
            text: '二级条目',
            list: { label: '2.1', level: 2, format: 'decimal' }
          }
        ]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="notes.docx" documentId={base.documentId} />);
  const item = (await screen.findByText('二级条目')).closest('p') as HTMLParagraphElement;
  expect(item.style.paddingInlineStart).toBe('3em');
});

it('sizes read-only Word table columns by the grid and keeps rows from splitting', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'docx',
    result: {
      inspect: {
        blocks: [
          {
            blockId: 't1',
            type: 'table',
            gridWidthsPt: [60, 40],
            rowStyles: [{ row: 0, cantSplit: true }],
            cells: [
              {
                row: 0,
                column: 0,
                rowSpan: 1,
                columnSpan: 1,
                children: [{ type: 'paragraph', blockId: 'p2' }]
              },
              {
                row: 0,
                column: 1,
                rowSpan: 1,
                columnSpan: 1,
                children: [{ type: 'paragraph', blockId: 'p3' }]
              }
            ]
          },
          { blockId: 'p2', type: 'paragraph', text: '甲' },
          { blockId: 'p3', type: 'paragraph', text: '乙' }
        ]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="notes.docx" documentId={base.documentId} />);
  await screen.findByText('甲');
  const cols = document.querySelectorAll('colgroup col');
  expect((cols[0] as HTMLElement).style.width).toBe('60%');
  expect((cols[1] as HTMLElement).style.width).toBe('40%');
  const tr = screen.getByText('甲').closest('tr') as HTMLTableRowElement;
  expect(tr.style.breakInside).toBe('avoid');
});

it('sizes and aligns a read-only Word table by its table properties', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'docx',
    result: {
      inspect: {
        blocks: [
          {
            blockId: 't1',
            type: 'table',
            widthPercent: 60,
            align: 'center',
            cells: [
              {
                row: 0,
                column: 0,
                rowSpan: 1,
                columnSpan: 1,
                children: [{ type: 'paragraph', blockId: 'p2' }]
              }
            ]
          },
          { blockId: 'p2', type: 'paragraph', text: '居中表' }
        ]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="notes.docx" documentId={base.documentId} />);
  await screen.findByText('居中表');
  const table = screen.getByRole('table') as HTMLTableElement;
  expect(table.style.width).toBe('60%');
  expect(table.style.marginLeft).toBe('auto');
  expect(table.style.marginRight).toBe('auto');
});

it('renders footnote references and lists their text in the read-only Word reader', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'docx',
    result: {
      inspect: {
        notes: [{ id: 1, kind: 'footnote', text: '脚注正文' }],
        blocks: [
          {
            blockId: 'p1',
            type: 'paragraph',
            text: '段落',
            runs: [{ text: '段落', note: { kind: 'footnote', id: 1 } }]
          }
        ]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="notes.docx" documentId={base.documentId} />);
  await screen.findByText('段落');
  expect(document.querySelector('.office-word-note-ref')?.textContent).toBe('1');
  const list = document.querySelector('.office-word-present-footnotes') as HTMLElement;
  expect(list.textContent).toContain('脚注正文');
});

it('paints the document background behind the read-only Word body', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'docx',
    result: {
      inspect: {
        documentBackground: '#F2F2F2',
        blocks: [{ blockId: 'p1', type: 'paragraph', text: '正文' }]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="notes.docx" documentId={base.documentId} />);
  await screen.findByText('正文');
  const article = document.querySelector('article.office-readonly-content') as HTMLElement;
  expect(article.style.background).toBe('rgb(242, 242, 242)');
});

it('repeats leading header rows in a read-only Word table as a thead', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'docx',
    result: {
      inspect: {
        blocks: [
          {
            blockId: 't1',
            type: 'table',
            rowStyles: [{ row: 0, repeatHeader: true }],
            cells: [
              {
                row: 0,
                column: 0,
                rowSpan: 1,
                columnSpan: 1,
                children: [{ type: 'paragraph', blockId: 'p0' }]
              },
              {
                row: 1,
                column: 0,
                rowSpan: 1,
                columnSpan: 1,
                children: [{ type: 'paragraph', blockId: 'p1' }]
              }
            ]
          },
          { blockId: 'p0', type: 'paragraph', text: '表头' },
          { blockId: 'p1', type: 'paragraph', text: '正文行' }
        ]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="notes.docx" documentId={base.documentId} />);
  await screen.findByText('表头');
  const table = screen.getByRole('table');
  expect(table.querySelector('thead')?.textContent).toBe('表头');
  expect(table.querySelector('tbody')?.textContent).toBe('正文行');
});

it('draws a read-only Word table direct border as box or outer', async () => {
  const table = (border: 'box' | 'outer') => ({
    blockId: 't1',
    type: 'table' as const,
    border,
    cells: [
      {
        row: 0,
        column: 0,
        rowSpan: 1,
        columnSpan: 1,
        children: [{ type: 'paragraph' as const, blockId: 'p2' }]
      }
    ]
  });
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'docx',
    result: {
      inspect: {
        blocks: [table('box'), { blockId: 'p2', type: 'paragraph', text: '内容' }]
      }
    }
  });
  const boxed = render(<OfficeReadOnlyPreview name="notes.docx" documentId={base.documentId} />);
  await screen.findByText('内容');
  expect((screen.getByText('内容').closest('td') as HTMLTableCellElement).style.border).toBe(
    '1px solid'
  );
  boxed.unmount();
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'docx',
    result: {
      inspect: {
        blocks: [table('outer'), { blockId: 'p2', type: 'paragraph', text: '内容' }]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="notes.docx" documentId={base.documentId} />);
  await screen.findByText('内容');
  const outer = screen.getByRole('table') as HTMLTableElement;
  expect(outer.style.border).toBe('1px solid');
  expect((screen.getByText('内容').closest('td') as HTMLTableCellElement).style.borderStyle).toBe(
    'none'
  );
});

it('applies autofit and shows merge warnings on a read-only Word table', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'docx',
    result: {
      inspect: {
        blocks: [
          {
            blockId: 't1',
            type: 'table',
            autofit: true,
            layoutWarnings: ['bad vMerge'],
            cells: [
              {
                row: 0,
                column: 0,
                rowSpan: 1,
                columnSpan: 1,
                children: [{ type: 'paragraph', blockId: 'p2' }]
              }
            ]
          },
          { blockId: 'p2', type: 'paragraph', text: '内容' }
        ]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="notes.docx" documentId={base.documentId} />);
  await screen.findByText('内容');
  expect((screen.getByRole('table') as HTMLTableElement).style.tableLayout).toBe('auto');
  expect(screen.getByRole('status').textContent).toContain('异常合并标记');
});

it('sizes a read-only Word table row by its stored height', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'docx',
    result: {
      inspect: {
        blocks: [
          {
            blockId: 't1',
            type: 'table',
            rowStyles: [{ row: 0, heightPt: 42, heightRule: 'atLeast' }],
            cells: [
              {
                row: 0,
                column: 0,
                rowSpan: 1,
                columnSpan: 1,
                children: [{ type: 'paragraph', blockId: 'p2' }]
              }
            ]
          },
          { blockId: 'p2', type: 'paragraph', text: '高行' }
        ]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="notes.docx" documentId={base.documentId} />);
  await screen.findByText('高行');
  const tr = screen.getByText('高行').closest('tr') as HTMLTableRowElement;
  expect(tr.style.height).toBe('42pt');
});

it('paints a read-only Word table background through cells without their own fill', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'docx',
    result: {
      inspect: {
        blocks: [
          {
            blockId: 't1',
            type: 'table',
            background: 'E2EFDA',
            cells: [
              {
                row: 0,
                column: 0,
                rowSpan: 1,
                columnSpan: 1,
                children: [{ type: 'paragraph', blockId: 'p2' }]
              }
            ]
          },
          { blockId: 'p2', type: 'paragraph', text: '表内文字' }
        ]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="notes.docx" documentId={base.documentId} />);
  await screen.findByText('表内文字');
  const table = screen.getByRole('table') as HTMLTableElement;
  expect(table.style.background).toBe('rgb(226, 239, 218)');
});

it('only exposes delivery when the surrounding file flow opts in', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    result: { inspect: { text: '材料正文', partial: false, startCharacter: 0 } }
  });
  const view = render(<OfficeReadOnlyPreview name="notes.txt" documentId={base.documentId} />);
  await screen.findByText('材料正文');
  expect(screen.queryByRole('button', { name: /下载|转发|相册/ })).toBeNull();
  view.rerender(
    <OfficeReadOnlyPreview allowDelivery name="notes.txt" documentId={base.documentId} />
  );
  expect(screen.getByRole('button', { name: '下载文件' })).toBeTruthy();
  view.rerender(<OfficeReadOnlyPreview name="notes.txt" documentId={base.documentId} />);
  expect(screen.queryByRole('button', { name: /下载|转发|相册/ })).toBeNull();
  expect(vi.mocked(invokeOffice).mock.calls.every(([operation]) => operation === 'inspect')).toBe(
    true
  );
});

it('opens an attachment once for preview and reports read failures without claiming empty content', async () => {
  vi.mocked(invokeOffice).mockImplementation(async (operation) => {
    if (operation === 'open') return base;
    throw new Error('读取失败');
  });
  render(<OfficeReadOnlyPreview name="notes.txt" attachmentId="attachment-a" />);
  await screen.findByRole('alert');
  expect(screen.getByRole('alert').textContent).toContain('读取失败');
  fireEvent.click(screen.getByRole('button', { name: '重新读取文件' }));
  await waitFor(() => expect(invokeOffice).toHaveBeenCalledTimes(4));
  const opens = vi.mocked(invokeOffice).mock.calls.filter(([operation]) => operation === 'open');
  expect(opens[0]![2]).toBe(opens[1]![2]);
  expect(
    vi
      .mocked(invokeOffice)
      .mock.calls.every(([operation]) => ['inspect', 'open'].includes(operation))
  ).toBe(true);
});

it('aborts an outstanding read while hidden and reloads the authorized view on return', async () => {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  vi.mocked(invokeOffice).mockImplementation(() => new Promise(() => {}));
  render(<OfficeReadOnlyPreview name="notes.docx" documentId={base.documentId} />);
  await waitFor(() => expect(invokeOffice).toHaveBeenCalledOnce());
  const signal = vi.mocked(invokeOffice).mock.calls[0]![3];
  expect(signal?.aborted).toBe(false);
  hidden.mockReturnValue(true);
  fireEvent(document, new Event('visibilitychange'));
  expect(signal?.aborted).toBe(true);
  hidden.mockReturnValue(false);
  fireEvent(document, new Event('visibilitychange'));
  await waitFor(() => expect(invokeOffice).toHaveBeenCalledTimes(2));
  hidden.mockRestore();
});

it('marks deferred spreadsheet formulas for recalculation instead of their stale cached values', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '汇总',
            rowCount: 2,
            columnCount: 4,
            window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 },
            cells: [
              { cell: 'A1', value: '7', calculation: '' },
              {
                cell: 'B1',
                value: '99',
                displayValue: '99',
                formula: '[1]Data!A1',
                calculation: 'deferred',
                calculationReason: '公式包含当前计算引擎不支持的引用、函数或结果类型。'
              }
            ]
          }
        ]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="台账.xlsx" documentId={base.documentId} />);
  const sheet = await screen.findByRole('table', { name: '汇总' });
  // The deferred formula announces its state; its stale cached 99 never shows.
  expect(sheet.textContent).toContain('待重算');
  expect(sheet.textContent).not.toContain('99');
  // The cell tooltip keeps the formula and explains why the result is deferred.
  const deferredCell = screen.getByText('待重算').closest('td') as HTMLTableCellElement;
  expect(deferredCell.title).toBe(
    '=[1]Data!A1 · 公式包含当前计算引擎不支持的引用、函数或结果类型。'
  );
  expect(screen.getByText('7')).toBeTruthy();
});

it('paints a read-only sheet cell pattern, diagonal rule and wrap', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '图案',
            rowCount: 1,
            columnCount: 1,
            window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 },
            cells: [
              {
                cell: 'A1',
                value: '带图案',
                calculation: '',
                format: {
                  fillPattern: 'lightUp',
                  diagonalBorder: 'up',
                  wrapText: true
                }
              }
            ]
          }
        ]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="图案.xlsx" documentId={base.documentId} />);
  await screen.findByRole('table', { name: '图案' });
  const cell = (screen.getByText('带图案').closest('td') as HTMLTableCellElement).style;
  expect(cell.backgroundImage).toContain('repeating-linear-gradient');
  expect(cell.backgroundImage).toContain('linear-gradient');
  expect(cell.whiteSpace).toBe('pre-wrap');
});

it('shrinks a read-only sheet shrinkToFit cell onto one line', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '收缩',
            rowCount: 1,
            columnCount: 1,
            window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 },
            cells: [
              {
                cell: 'A1',
                value: '一段很长的文字',
                calculation: '',
                format: { shrinkToFit: true, fontSizePt: 20 }
              }
            ]
          }
        ]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="收缩.xlsx" documentId={base.documentId} />);
  await screen.findByRole('table', { name: '收缩' });
  const cell = (screen.getByText('一段很长的文字').closest('td') as HTMLTableCellElement).style;
  expect(cell.whiteSpace).toBe('nowrap');
  expect(cell.fontSize).toBe('17pt');
});

it('paints a read-only sheet cell with its Excel table style banding and header emphasis', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '样式',
            rowCount: 3,
            columnCount: 2,
            window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 },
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
            ],
            cells: [
              { cell: 'A1', value: '产品', calculation: '' },
              { cell: 'A2', value: '铅笔', calculation: '' },
              { cell: 'B2', value: '120', calculation: '', format: { fillColor: '#000001' } }
            ]
          }
        ]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="样式.xlsx" documentId={base.documentId} />);
  await screen.findByRole('table', { name: '样式' });
  // The header inherits the table's header style; the first body row its stripe.
  const header = (screen.getByText('产品').closest('td') as HTMLTableCellElement).style;
  expect(header.fontWeight).toBe('700');
  expect(header.backgroundColor).toBe('rgb(17, 34, 51)');
  const stripe = (screen.getByText('铅笔').closest('td') as HTMLTableCellElement).style;
  expect(stripe.backgroundColor).toBe('rgb(221, 238, 255)');
  // A cell's own fill overrides the table stripe it sits on.
  const overridden = (screen.getByText('120').closest('td') as HTMLTableCellElement).style;
  expect(overridden.backgroundColor).toBe('rgb(0, 0, 1)');
});

it('shows a read-only sheet chart below the value grid', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '图表表',
            rowCount: 3,
            columnCount: 3,
            window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 },
            cells: [{ cell: 'A1', value: '数据', calculation: '' }],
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
          }
        ]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="图表.xlsx" documentId={base.documentId} />);
  await screen.findByRole('table', { name: '图表表' });
  const gallery = document.querySelector('.office-readonly-charts') as HTMLElement;
  expect(gallery).toBeTruthy();
  const image = gallery.querySelector('img') as HTMLImageElement;
  expect(image.getAttribute('alt')).toBe('销量');
  expect(gallery.textContent).toContain('销量');
});

it('names the deleted chart sources in the read-only chart label', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '图表表',
            rowCount: 3,
            columnCount: 3,
            window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 },
            cells: [{ cell: 'A1', value: '数据', calculation: '' }],
            charts: [
              {
                chartId: 'rId1',
                name: 'Chart 1',
                title: '销量',
                row: 1,
                column: 1,
                offsetX: 0,
                offsetY: 0,
                svg: '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
                titleSourceDeleted: true,
                dataSourceDeleted: ['系列 1', '系列 2']
              }
            ]
          }
        ]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="图表.xlsx" documentId={base.documentId} />);
  await screen.findByRole('table', { name: '图表表' });
  const image = document.querySelector('.office-readonly-charts img') as HTMLImageElement;
  // The reader label names the deleted sources, matching the grid.
  expect(image.getAttribute('alt')).toBe('销量（数据源已删除：标题、系列 1、系列 2）');
});

it('shows formulas and blanks zero cells in the read-only sheet like the grid', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '显示',
            rowCount: 1,
            columnCount: 2,
            showFormulas: true,
            showZeros: false,
            window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 },
            cells: [
              {
                cell: 'A1',
                value: '3',
                displayValue: '3',
                rawValue: '3',
                formula: 'SUM(B1:B2)',
                calculation: ''
              },
              { cell: 'B1', value: '0', displayValue: '0', rawValue: '0', calculation: '' }
            ]
          }
        ]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="显示.xlsx" documentId={base.documentId} />);
  const sheet = await screen.findByRole('table', { name: '显示' });
  expect(sheet.textContent).toContain('=SUM(B1:B2)');
  const zero = sheet.querySelectorAll('td')[1] as HTMLTableCellElement;
  expect(zero.textContent).toBe('');
});

it('sizes read-only sheet columns and rows by their stored dimensions', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '尺寸',
            rowCount: 2,
            columnCount: 2,
            columnWidths: { A: 20 },
            // Row 2 has height 0: sheetFormatPr@zeroHeight collapsed it.
            rowHeights: { 1: 30, 2: 0 },
            window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 },
            cells: [
              { cell: 'A1', value: '甲', calculation: '' },
              { cell: 'B1', value: '乙', calculation: '' },
              { cell: 'A2', value: '丙', calculation: '' }
            ]
          }
        ]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="尺寸.xlsx" documentId={base.documentId} />);
  await screen.findByRole('table', { name: '尺寸' });
  const cols = document.querySelectorAll('colgroup col');
  // A custom width is 20 * 7 + 5 px; B falls back to the 8.54 default.
  expect((cols[1] as HTMLElement).style.width).toBe('145px');
  expect((cols[2] as HTMLElement).style.width).toBe('64.78px');
  const tr = screen.getByText('甲').closest('tr') as HTMLTableRowElement;
  expect(tr.style.height).toBe('30pt');
  // A zero height is a collapsed row, not a missing one, so it stays 0pt.
  const collapsed = screen.getByText('丙').closest('tr') as HTMLTableRowElement;
  expect(collapsed.style.height).toBe('0pt');
});

it('drops hidden rows and columns from the read-only sheet', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '隐藏',
            rowCount: 2,
            columnCount: 2,
            hiddenRows: [2],
            hiddenColumns: ['B'],
            window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 },
            cells: [
              { cell: 'A1', value: '可见', calculation: '' },
              { cell: 'B1', value: '隐列', calculation: '' },
              { cell: 'A2', value: '隐行', calculation: '' }
            ]
          }
        ]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="隐藏.xlsx" documentId={base.documentId} />);
  const sheet = await screen.findByRole('table', { name: '隐藏' });
  expect(sheet.textContent).toContain('可见');
  expect(sheet.textContent).not.toContain('隐列');
  expect(sheet.textContent).not.toContain('隐行');
});

it('lists only the visible worksheets in the read-only page picker', async () => {
  const sheet = (sheetId: string, name: string, extra?: Record<string, unknown>) => ({
    sheetId,
    name,
    rowCount: 1,
    columnCount: 1,
    window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 },
    cells: [{ cell: 'A1', value: name, calculation: '' as const }],
    ...extra
  });
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          sheet('s1', '第一表'),
          sheet('s2', '第二表'),
          sheet('s3', '隐藏表', { visibility: 'hidden', hidden: true })
        ]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="多表.xlsx" documentId={base.documentId} />);
  await screen.findByRole('table', { name: '第一表' });
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '选择页面或工作表' }));
  const labels = screen.getAllByRole('option').map((option) => option.textContent);
  expect(labels).toContain('第一表');
  expect(labels).toContain('第二表');
  // A hidden worksheet has no tab in the grid, so the picker omits it too.
  expect(labels).not.toContain('隐藏表');
});

it('shows a colored dot on a read-only sheet picker entry that sets a tab color', async () => {
  const sheet = (sheetId: string, name: string, extra?: Record<string, unknown>) => ({
    sheetId,
    name,
    rowCount: 1,
    columnCount: 1,
    window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 },
    cells: [{ cell: 'A1', value: name, calculation: '' as const }],
    ...extra
  });
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [sheet('s1', '红色表', { tabColor: '#ff0000' }), sheet('s2', '普通表')]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="多表.xlsx" documentId={base.documentId} />);
  await screen.findByRole('table', { name: '红色表' });
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '选择页面或工作表' }));
  const content = (name: string) =>
    [...document.querySelectorAll<HTMLElement>('.ant-select-item-option-content')].find(
      (item) => item.textContent === name
    )!;
  const dot = [...content('红色表').querySelectorAll('span')].find(
    (span) => span.style.backgroundColor
  );
  expect(dot?.style.backgroundColor).toBe('rgb(255, 0, 0)');
  expect(
    [...content('普通表').querySelectorAll('span')].some((span) => span.style.backgroundColor)
  ).toBe(false);
});

it('hides the read-only sheet grid when the sheet turns gridlines off', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '无网格',
            rowCount: 1,
            columnCount: 1,
            showGridLines: false,
            window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 },
            cells: [{ cell: 'A1', value: '值', calculation: '' }]
          }
        ]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="无网格.xlsx" documentId={base.documentId} />);
  const table = await screen.findByRole('table', { name: '无网格' });
  expect(table.className).toBe('is-gridlines-hidden');
});

it('styles a linked cell as a link in the read-only sheet', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '链接',
            rowCount: 1,
            columnCount: 1,
            window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 },
            cells: [
              {
                cell: 'A1',
                value: '官网',
                calculation: '',
                hyperlink: 'https://example.com'
              }
            ]
          }
        ]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="链接.xlsx" documentId={base.documentId} />);
  await screen.findByRole('table', { name: '链接' });
  const link = screen.getByText('官网');
  expect(link.tagName).toBe('SPAN');
  expect(link.style.textDecoration).toBe('underline');
  expect(link.title).toBe('https://example.com');
});

it('applies a spreadsheet cell format in the read-only preview', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '样式',
            rowCount: 1,
            columnCount: 2,
            window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 },
            cells: [
              {
                cell: 'A1',
                value: '标题',
                calculation: '',
                format: {
                  bold: true,
                  italic: true,
                  underline: true,
                  doubleUnderline: true,
                  strike: true,
                  textColor: '#FF0000',
                  fillColor: '#FFF3CC',
                  align: 'center',
                  indent: 2,
                  readingOrder: 2,
                  vertAlign: 'superscript',
                  border: 'medium'
                }
              },
              { cell: 'B1', value: '普通', calculation: '' }
            ]
          }
        ]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="样式.xlsx" documentId={base.documentId} />);
  await screen.findByRole('table', { name: '样式' });
  const styled = (screen.getByText('标题').closest('td') as HTMLTableCellElement).style;
  expect(styled.fontWeight).toBe('700');
  expect(styled.fontStyle).toBe('italic');
  expect(styled.textDecoration).toBe('underline line-through');
  expect(styled.textDecorationStyle).toBe('double');
  expect(styled.color).toBe('rgb(255, 0, 0)');
  expect(styled.backgroundColor).toBe('rgb(255, 243, 204)');
  expect(styled.textAlign).toBe('center');
  expect(styled.paddingInlineStart).toBe('6ch');
  expect(styled.direction).toBe('rtl');
  expect(styled.border).toBe('2px solid');
  // A superscript raises the run's text span, not the whole cell box.
  const superSpan = screen.getByText('标题') as HTMLSpanElement;
  expect(superSpan.style.verticalAlign).toBe('super');
  expect(styled.verticalAlign).toBe('bottom');
  const plain = (screen.getByText('普通').closest('td') as HTMLTableCellElement).style;
  expect(plain.fontWeight).toBe('');
  // An unformatted cell keeps Excel's default bottom vertical alignment.
  expect(plain.verticalAlign).toBe('bottom');
});

it('flags a read-only sheet whose window was only partially loaded', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '大表',
            rowCount: 100000,
            columnCount: 2,
            truncated: true,
            window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 },
            cells: [{ cell: 'A1', value: '首行', calculation: '' }]
          }
        ]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="大表.xlsx" documentId={base.documentId} />);
  await screen.findByRole('table', { name: '大表' });
  // A truncated window shows the loaded part with a hint to move elsewhere,
  // matching the snapshot and print preview.
  expect(screen.getByText('此处只显示已载入的区域，可用下方翻页查看其他位置。')).toBeTruthy();
});

it('lays out the read-only sheet right-to-left and drops hidden headers', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '方向',
            rowCount: 2,
            columnCount: 2,
            rightToLeft: true,
            showRowColHeaders: false,
            window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 },
            cells: [{ cell: 'A1', value: 'A1-值', calculation: '' }]
          }
        ]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="方向.xlsx" documentId={base.documentId} />);
  const table = (await screen.findByRole('table', { name: '方向' })) as HTMLTableElement;
  expect(table.style.direction).toBe('rtl');
  expect(table.querySelector('thead')).toBeNull();
  expect(table.querySelector('tbody th')).toBeNull();
});

it('collapses a merged area into one spanning cell in the read-only sheet', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '合并',
            rowCount: 2,
            columnCount: 3,
            mergedCells: ['A1:C1'],
            window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 },
            cells: [{ cell: 'A1', value: '合并标题', calculation: '' }]
          }
        ]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="合并.xlsx" documentId={base.documentId} />);
  await screen.findByRole('table', { name: '合并' });
  const title = screen.getByText('合并标题').closest('td') as HTMLTableCellElement;
  expect(title.colSpan).toBe(3);
});

it('spans a read-only merge only over the columns that actually show', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '合并',
            rowCount: 2,
            columnCount: 3,
            mergedCells: ['A1:C1'],
            hiddenColumns: ['B'],
            window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 },
            cells: [{ cell: 'A1', value: '合并标题', calculation: '' }]
          }
        ]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="合并.xlsx" documentId={base.documentId} />);
  await screen.findByRole('table', { name: '合并' });
  const title = screen.getByText('合并标题').closest('td') as HTMLTableCellElement;
  // Column B is hidden, so the merge spans A and C only.
  expect(title.colSpan).toBe(2);
});

it('spans a read-only merge only over the rows that actually show', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '合并',
            rowCount: 3,
            columnCount: 1,
            mergedCells: ['A1:A3'],
            hiddenRows: [2],
            window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 },
            cells: [
              { cell: 'A1', value: '合并标题', calculation: '' },
              { cell: 'A3', value: '', calculation: '' }
            ]
          }
        ]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="合并.xlsx" documentId={base.documentId} />);
  await screen.findByRole('table', { name: '合并' });
  const title = screen.getByText('合并标题').closest('td') as HTMLTableCellElement;
  // Row 2 is hidden, so the merge spans rows 1 and 3 only.
  expect(title.rowSpan).toBe(2);
});

it('shows a read-only merge whose stored anchor sits on a hidden column', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '合并',
            rowCount: 1,
            columnCount: 2,
            // The merge's stored top-left (A1) is on a hidden column, so the
            // value must anchor on the first shown column instead of vanishing.
            mergedCells: ['A1:B1'],
            hiddenColumns: ['A'],
            window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 },
            cells: [
              { cell: 'A1', value: '合并标题', calculation: '' },
              { cell: 'B1', value: '', calculation: '' }
            ]
          }
        ]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="合并.xlsx" documentId={base.documentId} />);
  await screen.findByRole('table', { name: '合并' });
  const title = screen.getByText('合并标题').closest('td') as HTMLTableCellElement;
  // Only column B shows, so the merge spans that one column.
  expect(title.colSpan).toBe(1);
});

it('rotates a read-only sheet cell by its text rotation', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    ...base,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '旋转',
            rowCount: 1,
            columnCount: 1,
            window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 },
            cells: [
              { cell: 'A1', value: '旋转文字', calculation: '', format: { textRotation: 45 } }
            ]
          }
        ]
      }
    }
  });
  render(<OfficeReadOnlyPreview name="旋转.xlsx" documentId={base.documentId} />);
  await screen.findByRole('table', { name: '旋转' });
  expect(document.querySelector('[data-cell-rotation="45"]')).not.toBeNull();
});

it('drops the space before a contextual-spacing reader paragraph after the first', () => {
  render(
    <WordReader
      blocks={[
        {
          blockId: 'p1',
          type: 'paragraph',
          text: '第一段',
          format: { spaceBeforePt: 12, contextualSpacing: true },
          runs: [{ text: '第一段' }]
        },
        {
          blockId: 'p2',
          type: 'paragraph',
          text: '第二段',
          format: { spaceBeforePt: 12, contextualSpacing: true },
          runs: [{ text: '第二段' }]
        }
      ]}
    />
  );
  const first = screen.getByText('第一段').closest('p') as HTMLParagraphElement;
  const second = screen.getByText('第二段').closest('p') as HTMLParagraphElement;
  expect(first.style.marginTop).toBe('12pt');
  expect(second.style.marginTop).toBe('0px');
});
