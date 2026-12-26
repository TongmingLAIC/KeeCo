import { selectOption, selectedOption } from '@keeco/shared/test/selectOption';
import {
  act,
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from '@testing-library/react';
import { useState } from 'react';
import { restoreWordRange } from './OfficeWordText';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  invokeOffice,
  fetchOfficeCapabilities,
  listOfficeProposals
} from '@keeco/plugins/documents/client/api/office';
import { resolveOfficeDocumentFormat } from '@keeco/shared/domain/documentFormat';
import {
  type OfficeDocument,
  type OfficeModificationAnnotation,
  type OfficeSelection
} from '@keeco/shared/api/types/office';
import { OfficeDocumentEditor } from './OfficeDocumentEditor';
import { OfficeSheetEditor } from './OfficeStructuredEditors';
import { wordFontFamily } from './OfficeWordText';
import { EditorDraftScope } from '@keeco/shared/pluginUI/editorDraftStorage';
import { OfficeViewActive } from './officeViewState';

// Editors and sheet grids mount through lazy chunks and virtual lists; the 1s
// default wait turns a cold load into a false red, worse on a busy runner.
configure({ asyncUtilTimeout: 10_000 });

vi.mock('@keeco/shared/interfaceCopy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/interfaceCopy')>();
  return {
    ...actual,
    interfaceCopy: (
      message: string,
      values: Record<string, string | number | null | undefined> = {}
    ) => message.replace(/{{(\w+)}}/g, (match, key: string) => String(values[key] ?? match))
  };
});

vi.mock('@keeco/plugins/documents/client/api/office', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@keeco/plugins/documents/client/api/office')>();
  return {
    ...actual,
    invokeOffice: vi.fn(),
    fetchOfficeCapabilities: vi.fn(async () => ({})),
    listOfficeProposals: vi.fn(),
    downloadOfficeAttachment: vi.fn()
  };
});
vi.mock('@keeco/shared/api/agentAttachments', () => ({ downloadAgentAttachment: vi.fn() }));
let view: OfficeDocument;
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(fetchOfficeCapabilities).mockResolvedValue(
    {} as Awaited<ReturnType<typeof fetchOfficeCapabilities>>
  );
  localStorage.clear();
  view = {
    documentId: 'word',
    version: 1,
    digest: 'word-1',
    format: 'docx',
    result: {
      inspect: {
        kind: 'docx',
        blocks: [{ blockId: 'p1', type: 'paragraph', text: '正文', editable: true }]
      }
    }
  };
  vi.mocked(invokeOffice).mockImplementation(async (operation) => {
    if (operation === 'transact') view = { ...view, version: 2, digest: 'word-2' };
    return view;
  });
  vi.mocked(listOfficeProposals).mockResolvedValue([]);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, 'caretRangeFromPoint');
});

function selectWordText(editor: HTMLElement) {
  fireEvent.focus(editor);
  const range = document.createRange();
  range.selectNodeContents(editor);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  fireEvent(document, new Event('selectionchange'));
}

async function chooseWordToolbar(mode: '专业工具栏' | '简约工具栏' | '隐藏工具栏') {
  fireEvent.click(await screen.findByRole('button', { name: '工具栏切换' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: mode }));
}
async function wordFormatControl(role: 'button' | 'combobox', name: string) {
  if (!screen.queryByRole('tablist', { name: 'Word 完整工具栏' }))
    await chooseWordToolbar('专业工具栏');
  return screen.getByRole(role, { name });
}

it('moves compact Word selectors into More at narrow widths without losing selection or duplicating controls', async () => {
  let width = 442;
  let resize = () => {};
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement
  ) {
    return {
      width: this.classList.contains('office-word-editor') ? width : 0,
      height: 0,
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      bottom: 0,
      right: width,
      toJSON() {}
    };
  });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private callback: () => void) {}
      observe(target: Element) {
        if (target.classList.contains('office-word-editor')) resize = this.callback;
      }
      unobserve() {}
      disconnect() {}
    }
  );
  try {
    render(<OfficeDocumentEditor documentId="word" name="窄栏.docx" onClose={() => {}} />);
    const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
    selectWordText(editor);
    expect(screen.queryByRole('combobox', { name: '中文字体' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '更多段落格式' }));
    const font = await screen.findByRole('combobox', { name: '中文字体' });
    expect(font.closest('.office-word-overflow-selectors')).toBeTruthy();
    expect(screen.getAllByRole('combobox', { name: '段落样式' })).toHaveLength(1);
    expect(screen.getByRole('button', { name: '加粗' }).getAttribute('title')).toContain(
      '已选择 2 字'
    );
    width = 800;
    act(() => resize());
    expect(screen.getAllByRole('combobox', { name: '中文字体' })).toHaveLength(1);
    expect(
      screen.getByRole('combobox', { name: '中文字体' }).closest('.office-word-scroll-tools')
    ).toBeTruthy();
    expect(screen.getByRole('textbox', { name: '编辑第 1 段' })).toBe(editor);
    expect(screen.getByRole('button', { name: '加粗' }).getAttribute('title')).toContain(
      '已选择 2 字'
    );
    width = 1207;
    act(() => resize());
    expect(screen.getAllByRole('button', { name: '加粗' })).toHaveLength(1);
    expect(
      screen.getByRole('button', { name: '加粗' }).closest('.office-word-compact-font-tools')
    ).toBeTruthy();
    expect(
      screen.getByRole('button', { name: '项目符号' }).closest('.office-word-compact-list-tools')
    ).toBeTruthy();
    expect(screen.queryByRole('group', { name: '文字格式' })).toBeNull();
    expect(screen.queryByRole('combobox', { name: '段落行距' })).toBeNull();
    expect(
      screen.getByRole('group', { name: '段落和打印' }).querySelectorAll('button')
    ).toHaveLength(4);
    fireEvent.click(screen.getByRole('button', { name: '更多文字格式' }));
    const fontMore = await screen.findByRole('group', { name: '更多文字格式' });
    expect(within(fontMore).getByRole('button', { name: '删除线' })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: '字符缩放' })).toHaveLength(1);
    fireEvent.keyDown(within(fontMore).getByRole('button', { name: '删除线' }), { key: 'Escape' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '更多文字格式' }));
    width = 586;
    act(() => resize());
    expect(screen.queryByRole('button', { name: '更多文字格式' })).toBeNull();
    expect(screen.getAllByRole('button', { name: '加粗' })).toHaveLength(1);
    expect(
      screen.getByRole('button', { name: '加粗' }).closest('.office-word-compact-overflow')
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: '加粗' }).getAttribute('title')).toContain(
      '已选择 2 字'
    );
    expect(vi.mocked(invokeOffice).mock.calls.some(([operation]) => operation === 'transact')).toBe(
      false
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

it('steps a nested Word list in by its level', async () => {
  view = {
    ...view,
    result: {
      inspect: {
        kind: 'docx',
        blocks: [
          {
            blockId: 'p1',
            type: 'paragraph',
            text: '一级项',
            editable: true,
            list: { label: '1.', level: 0, format: 'decimal' }
          },
          {
            blockId: 'p2',
            type: 'paragraph',
            text: '二级项',
            editable: true,
            list: { label: 'a.', level: 1, format: 'lowerLetter' }
          }
        ]
      }
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="列表.docx" onClose={() => {}} />);
  const nested = (await screen.findByText('二级项')).closest('.office-word-block') as HTMLElement;
  expect(nested.style.getPropertyValue('--list-level')).toBe('1');
  const top = screen.getByText('一级项').closest('.office-word-block') as HTMLElement;
  // Level 0 needs no extra step, so no variable is set.
  expect(top.style.getPropertyValue('--list-level')).toBe('');
});

it('applies a Word palette color to the preserved text range and retains it across toolbar modes', async () => {
  render(<OfficeDocumentEditor documentId="word" name="颜色.docx" onClose={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  selectWordText(editor);
  fireEvent.click(screen.getByRole('button', { name: '更多段落格式' }));
  fireEvent.click(await screen.findByRole('button', { name: '文字颜色 更多选项' }));
  const palette = await screen.findByRole('listbox', { name: '文字颜色分级色' });
  fireEvent.click(within(palette).getByRole('option', { name: '#2972F4' }));
  await chooseWordToolbar('专业工具栏');
  fireEvent.click(screen.getByRole('button', { name: '文字颜色 更多选项' }));
  const recent = await screen.findByRole('listbox', { name: '文字颜色最近使用' });
  expect(within(recent).getByRole('option', { name: '#2972F4' })).toBeTruthy();
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setRunStyle', blockId: 'p1', start: 0, count: 2, textColor: '#2972F4' }]
      }),
      expect.any(String)
    )
  );
});

it('renders a footnote superscript and the page footnote list from inspect notes', async () => {
  view.result = {
    inspect: {
      kind: 'docx',
      blocks: [
        {
          blockId: 'p1',
          type: 'paragraph',
          text: '正文',
          editable: true,
          runs: [
            { text: '正文', format: {} },
            { text: '', format: {}, note: { kind: 'footnote', id: 1 } }
          ]
        }
      ],
      notes: [{ id: 1, kind: 'footnote', text: '见附录' }]
    }
  };
  const { container } = render(
    <OfficeDocumentEditor documentId="word" name="脚注.docx" onClose={() => {}} />
  );
  await screen.findByRole('textbox', { name: '编辑第 1 段' });
  const marker = container.querySelector('.office-word-note-ref') as HTMLElement;
  expect(marker).not.toBeNull();
  expect(marker.textContent).toBe('1');
  expect(marker.dataset.noteId).toBe('1');
  const notes = await screen.findByRole('list', { name: '脚注' });
  expect(notes.textContent).toContain('见附录');
});

it('inserts a footnote through the compact Insert menu after collecting its text', async () => {
  render(<OfficeDocumentEditor documentId="word" name="脚注.docx" onClose={() => {}} />);
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^插入/ }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /尾注脚注/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: /插入脚注/ }));
  const input = (await screen.findByRole('textbox', { name: '注释内容' })) as HTMLInputElement;
  fireEvent.change(input, { target: { value: '见附录' } });
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '插入' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          expect.objectContaining({ type: 'insertFootnote', blockId: 'p1', text: '见附录' })
        ]
      }),
      expect.anything()
    )
  );
});

it('jumps to the first footnote reference from the compact Reference menu', async () => {
  view.result = {
    inspect: {
      kind: 'docx',
      blocks: [
        {
          blockId: 'p1',
          type: 'paragraph',
          text: '第一段',
          editable: true,
          runs: [
            { text: '第一段', format: {} },
            { text: '', format: {}, note: { kind: 'footnote', id: 1 } }
          ]
        },
        { blockId: 'p2', type: 'paragraph', text: '中间', editable: true },
        {
          blockId: 'p3',
          type: 'paragraph',
          text: '第三段',
          editable: true,
          runs: [
            { text: '第三段', format: {} },
            { text: '', format: {}, note: { kind: 'footnote', id: 2 } }
          ]
        }
      ],
      notes: [
        { id: 1, kind: 'footnote', text: '注一' },
        { id: 2, kind: 'footnote', text: '注二' }
      ]
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="脚注.docx" onClose={() => {}} />);
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  const scrollIntoView = vi.fn();
  Element.prototype.scrollIntoView = scrollIntoView;
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^引用/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '定位到脚注尾注' }));
  expect(scrollIntoView).toHaveBeenCalled();
});

it('resets a selected run to the inherited color through 默认文字颜色 without adding none to recent colors', async () => {
  view.result!.inspect!.blocks = [
    {
      blockId: 'p1',
      type: 'paragraph',
      text: '重点结束',
      editable: true,
      textBaseFormat: { textColor: '#1450B8' },
      format: { textColor: '#FF0000' },
      runs: [
        { text: '重点', format: { textColor: '#FF0000' } },
        { text: '结束', format: { textColor: '#224466' } }
      ]
    }
  ];
  render(<OfficeDocumentEditor documentId="word" name="重置颜色.docx" onClose={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.focus(editor);
  const secondRun = editor.querySelectorAll('span')[1]!;
  const range = document.createRange();
  range.setStart(secondRun.firstChild!, 0);
  range.setEnd(secondRun.firstChild!, 2);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  fireEvent.mouseUp(editor);

  fireEvent.click(screen.getByRole('button', { name: '更多段落格式' }));
  fireEvent.click(await screen.findByRole('button', { name: '文字颜色 更多选项' }));
  fireEvent.click(await screen.findByRole('button', { name: '默认文字颜色' }));

  expect(editor.querySelectorAll('span')[1]?.style.color).toBe('rgb(20, 80, 184)');

  await chooseWordToolbar('专业工具栏');
  fireEvent.click(screen.getByRole('button', { name: '文字颜色 更多选项' }));
  const recent = await screen.findByRole('listbox', { name: '文字颜色最近使用' });
  expect(within(recent).queryAllByRole('option')).toHaveLength(0);

  const save = await screen.findByRole('button', { name: '保存' });
  if (!save.hasAttribute('disabled')) fireEvent.click(save);
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setRunStyle', blockId: 'p1', start: 2, count: 2, textColor: 'none' }]
      }),
      expect.any(String)
    )
  );
});

it('dismisses Word toolbar popups on Escape and tab changes without remounting the document', async () => {
  const workspace = (active: boolean) => (
    <OfficeViewActive.Provider value={active}>
      <OfficeDocumentEditor documentId="word" name="工具栏.docx" onClose={() => {}} />
    </OfficeViewActive.Provider>
  );
  const mounted = render(workspace(true));
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  const more = screen.getByRole('button', { name: '更多段落格式' });
  const search = screen.getByRole('button', { name: '查找替换' });
  const switcher = screen.getByRole('button', { name: '工具栏切换' });
  expect(more.closest('.office-word-scroll-tools')).toBeNull();
  expect(search.parentElement).toBe(more.closest('.office-word-compact-quick-actions'));
  expect(switcher.parentElement).toBe(search.parentElement);
  selectWordText(editor);
  fireEvent.click(more);
  const bold = await screen.findByRole('button', { name: '加粗' });
  fireEvent.keyDown(bold, { key: 'Escape' });
  expect(more.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(more);
  fireEvent.click(more);
  expect(more.getAttribute('aria-expanded')).toBe('true');
  mounted.rerender(workspace(false));
  expect(screen.queryByRole('button', { name: '加粗' })).toBeNull();
  mounted.rerender(workspace(true));
  expect(screen.getByRole('textbox', { name: '编辑第 1 段' })).toBe(editor);
  expect(screen.getByRole('button', { name: '更多段落格式' }).getAttribute('aria-expanded')).toBe(
    'false'
  );
  const insert = screen.getByRole('button', { name: '插入' });
  fireEvent.click(insert);
  expect(insert.getAttribute('aria-expanded')).toBe('true');
  mounted.rerender(workspace(false));
  mounted.rerender(workspace(true));
  expect(screen.getByRole('button', { name: '插入' }).getAttribute('aria-expanded')).toBe('false');
  expect(vi.mocked(invokeOffice).mock.calls.some(([operation]) => operation === 'transact')).toBe(
    false
  );
});

it('keeps collapsed-caret formatting out of the document until typing and styles only the new text', async () => {
  const workspace = (active: boolean) => (
    <OfficeViewActive.Provider value={active}>
      <OfficeDocumentEditor documentId="word" name="输入格式.docx" onClose={() => {}} />
    </OfficeViewActive.Provider>
  );
  const { rerender } = render(workspace(true));
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.click(screen.getByRole('checkbox', { name: '自动保存' }));
  fireEvent.focus(editor);
  restoreWordRange(editor, { start: 1, count: 0 });
  fireEvent.mouseUp(editor);
  fireEvent.click(await wordFormatControl('button', '加粗'));
  expect((await wordFormatControl('button', '加粗')).getAttribute('aria-pressed')).toBe('true');
  expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
  expect(editor.textContent).toBe('正文');
  expect(editor.querySelector('span')?.style.fontWeight).not.toBe('700');
  rerender(workspace(false));
  rerender(workspace(true));
  expect((await wordFormatControl('button', '加粗')).getAttribute('aria-pressed')).toBe('true');
  const input = (text: string, caret: number) => {
    editor.textContent = text;
    restoreWordRange(editor, { start: caret, count: 0 });
    fireEvent.input(editor);
  };
  input('正新文', 2);
  input('正新增文', 3);
  expect(
    [...editor.querySelectorAll('span')]
      .filter((span) => span.style.fontWeight === '700')
      .map((span) => span.textContent)
      .join('')
  ).toBe('新增');
  fireEvent.keyDown(editor, { key: 'b', ctrlKey: true });
  expect((await wordFormatControl('button', '加粗')).getAttribute('aria-pressed')).toBe('false');
  input('正新增普通文', 5);
  expect(
    [...editor.querySelectorAll('span')]
      .filter((span) => span.style.fontWeight === '700')
      .map((span) => span.textContent)
      .join('')
  ).toBe('新增');
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          { type: 'setTextBody', blockId: 'p1', text: '正新增文' },
          { type: 'setRunStyle', blockId: 'p1', start: 1, count: 2, bold: true },
          { type: 'setTextBody', blockId: 'p1', text: '正新增普通文' },
          { type: 'setRunStyle', blockId: 'p1', start: 3, count: 2, bold: false }
        ]
      }),
      expect.any(String)
    )
  );
});

it('resets pending font and size when the caret moves to another location without dirtying the document', async () => {
  render(<OfficeDocumentEditor documentId="word" name="光标格式.docx" onClose={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.focus(editor);
  restoreWordRange(editor, { start: 1, count: 0 });
  fireEvent.mouseUp(editor);
  await selectOption(screen.getByRole('combobox', { name: '中文字体' }), '黑体');
  fireEvent.change(screen.getByRole('spinbutton', { name: '字号' }), { target: { value: '18' } });
  expect(screen.getByRole('spinbutton', { name: '字号' })).toHaveProperty('value', '18');
  expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
  restoreWordRange(editor, { start: 2, count: 0 });
  fireEvent.mouseUp(editor);
  expect(screen.getByRole('spinbutton', { name: '字号' })).toHaveProperty('value', '10.5');
  expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
});

it('applies pending typing format after an inline image using paragraph offsets and a segment text command', async () => {
  view.result!.inspect!.blocks = [
    {
      blockId: 'p1',
      type: 'paragraph',
      editable: true,
      text: '图前图后',
      textSegments: ['图前', '图后'],
      runs: [{ text: '图前图后', format: {} }],
      images: [
        {
          imageId: 'image',
          imageIndex: 0,
          editable: true,
          textOffset: 2,
          alt: '测试图片',
          placement: 'inline',
          previewable: false
        }
      ]
    }
  ];
  render(<OfficeDocumentEditor documentId="word" name="图文输入.docx" onClose={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段 · 图片后文字' });
  fireEvent.click(screen.getByRole('checkbox', { name: '自动保存' }));
  fireEvent.focus(editor);
  restoreWordRange(editor, { start: 0, count: 0 });
  fireEvent.mouseUp(editor);
  fireEvent.click(await wordFormatControl('button', '加粗'));
  editor.textContent = '新增图后';
  restoreWordRange(editor, { start: 2, count: 0 });
  fireEvent.input(editor);
  expect(
    [...editor.querySelectorAll('span')]
      .filter((span) => span.style.fontWeight === '700')
      .map((span) => span.textContent)
      .join('')
  ).toBe('新增');
  expect(screen.getByRole('textbox', { name: '编辑第 1 段 · 图片前文字' }).textContent).toBe(
    '图前'
  );
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          { type: 'setTextSegment', blockId: 'p1', segmentIndex: 1, text: '新增图后' },
          { type: 'setRunStyle', blockId: 'p1', start: 2, count: 2, bold: true }
        ]
      }),
      expect.any(String)
    )
  );
});

it('restores Word scroll and a verified native text range per task, dropping the range when text changes', async () => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
  view.result!.inspect!.blocks = [
    { blockId: 'p1', type: 'paragraph', text: '前文重点后文', editable: true }
  ];
  const mount = (scope: string) =>
    render(
      <EditorDraftScope.Provider value={scope}>
        <OfficeDocumentEditor documentId="word" name="reading.docx" onClose={() => {}} />
      </EditorDraftScope.Provider>
    );
  let mounted = mount('reader:a');
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.focus(editor);
  const range = document.createRange();
  const textNode = editor.querySelector('span')?.firstChild ?? editor.firstChild!;
  range.setStart(textNode, 2);
  range.setEnd(textNode, 4);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  fireEvent.mouseUp(editor);
  const pages = mounted.container.querySelector<HTMLElement>('.office-word-pages')!;
  pages.scrollTop = 680;
  pages.scrollLeft = 12;
  fireEvent.scroll(pages);
  mounted.unmount();
  mounted = mount('reader:b');
  await screen.findByRole('textbox', { name: '编辑第 1 段' });
  expect(mounted.container.querySelector('.office-word-pages')?.scrollTop).toBe(0);
  expect(window.getSelection()?.toString()).not.toBe('重点');
  mounted.unmount();
  mounted = mount('reader:a');
  await screen.findByRole('textbox', { name: '编辑第 1 段' });
  expect(mounted.container.querySelector('.office-word-pages')?.scrollTop).toBe(680);
  expect(window.getSelection()?.toString()).toBe('重点');
  mounted.unmount();
  view = {
    ...view,
    version: 2,
    digest: 'changed',
    result: {
      inspect: {
        kind: 'docx',
        blocks: [
          { blockId: 'p1', type: 'paragraph', text: '全新内容不能套用旧选区', editable: true }
        ]
      }
    }
  };
  mount('reader:a');
  await screen.findByRole('textbox', { name: '编辑第 1 段' });
  expect(window.getSelection()?.toString()).not.toBe('内容');
  expect(vi.mocked(invokeOffice).mock.calls.some(([op]) => op === 'transact')).toBe(false);
});

it('restores each worksheet range, distant window and scroll without leaking to another task', async () => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
  const sheets = ['明细', '汇总'].map((name, index) => ({
    sheetId: `s${index + 1}`,
    name,
    rowCount: 100,
    columnCount: 30,
    cells: [],
    window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 }
  }));
  view = { ...view, format: 'xlsx', result: { inspect: { kind: 'xlsx', partial: true, sheets } } };
  vi.mocked(invokeOffice).mockImplementation(async (_op, input) => {
    const target = input.target as
      | {
          sheetId: string;
          rowStart: number;
          columnStart: number;
          rowCount: number;
          columnCount: number;
        }
      | undefined;
    return target
      ? {
          ...view,
          result: {
            inspect: {
              kind: 'xlsx',
              partial: true,
              sheets: sheets
                .filter((s) => s.sheetId === target.sheetId)
                .map((s) => ({ ...s, window: target }))
            }
          }
        }
      : view;
  });
  const mount = (scope: string) =>
    render(
      <EditorDraftScope.Provider value={scope}>
        <OfficeDocumentEditor documentId="word" name="reading.xlsx" onClose={() => {}} />
      </EditorDraftScope.Provider>
    );
  let mounted = mount('sheets:a');
  const address = await screen.findByRole('textbox', { name: '跳转到单元格' });
  fireEvent.change(address, { target: { value: 'AA77:AB79' } });
  fireEvent.submit(address.closest('form')!);
  await screen.findByRole('textbox', { name: '明细 AA77' });
  const scroll = mounted.container.querySelector<HTMLElement>('.office-grid-scroll')!;
  scroll.scrollTop = 360;
  scroll.scrollLeft = 240;
  fireEvent.scroll(scroll);
  fireEvent.click(screen.getByRole('tab', { name: '汇总' }));
  expect((screen.getByRole('textbox', { name: '跳转到单元格' }) as HTMLInputElement).value).toBe(
    'A1'
  );
  fireEvent.click(screen.getByRole('tab', { name: '明细' }));
  await screen.findByRole('textbox', { name: '明细 AA77' });
  expect(mounted.container.querySelectorAll('[data-in-range="true"]')).toHaveLength(6);
  expect(scroll.scrollTop).toBe(360);
  // Exercise the real toolbar, then persist the menu's lowest zoom alongside the viewport.
  await selectOption(
    within(screen.getByRole('toolbar', { name: '选区编辑' })).getByRole('combobox', {
      name: '文档缩放'
    }),
    '75%'
  );
  expect(
    (
      screen
        .getByRole('grid', { name: '明细 工作表' })
        .closest('.office-sheet-canvas') as HTMLElement
    ).style.zoom
  ).toBe('0.75');
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '显示比例' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '25%' }));
  expect(
    (
      screen
        .getByRole('grid', { name: '明细 工作表' })
        .closest('.office-sheet-canvas') as HTMLElement
    ).style.zoom
  ).toBe('0.25');
  const toggleGridlines = async (label: string) => {
    fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: label }));
  };
  await toggleGridlines('隐藏网格线');
  expect(screen.getByRole('grid', { name: '明细 工作表' }).classList).toContain(
    'is-gridlines-hidden'
  );
  mounted.unmount();
  mounted = mount('sheets:b');
  await screen.findByRole('textbox', { name: '明细 A1' });
  expect(
    (
      screen
        .getByRole('grid', { name: '明细 工作表' })
        .closest('.office-sheet-canvas') as HTMLElement
    ).style.zoom
  ).toBe('');
  expect(screen.getByRole('grid', { name: '明细 工作表' }).classList).not.toContain(
    'is-gridlines-hidden'
  );
  expect((screen.getByRole('textbox', { name: '跳转到单元格' }) as HTMLInputElement).value).toBe(
    'A1'
  );
  mounted.unmount();
  mounted = mount('sheets:a');
  await screen.findByRole('textbox', { name: '明细 AA77' });
  expect(mounted.container.querySelectorAll('[data-in-range="true"]')).toHaveLength(6);
  await waitFor(() =>
    expect(mounted.container.querySelector('.office-grid-scroll')?.scrollTop).toBe(360)
  );
  expect(
    (
      screen
        .getByRole('grid', { name: '明细 工作表' })
        .closest('.office-sheet-canvas') as HTMLElement
    ).style.zoom
  ).toBe('0.25');
  expect(screen.getByRole('grid', { name: '明细 工作表' }).classList).toContain(
    'is-gridlines-hidden'
  );
  await toggleGridlines('显示网格线');
  expect(screen.getByRole('grid', { name: '明细 工作表' }).classList).not.toContain(
    'is-gridlines-hidden'
  );
  expect(vi.mocked(invokeOffice).mock.calls.some(([op]) => op === 'transact')).toBe(false);
  // Three workbook mounts and worksheet switches share this flow budget.
  // Individual DOM wait deadlines and all restoration assertions stay unchanged.
}, 60_000);

it('honours a sheet saved with gridlines hidden and offers to show them', async () => {
  const sheets = [
    {
      sheetId: 's1',
      name: '明细',
      rowCount: 20,
      columnCount: 10,
      cells: [],
      showGridLines: false,
      window: { rowStart: 1, columnStart: 1, rowCount: 20, columnCount: 10 }
    }
  ];
  view = { ...view, format: 'xlsx', result: { inspect: { kind: 'xlsx', partial: true, sheets } } };
  render(
    <EditorDraftScope.Provider value="gridlines:off">
      <OfficeDocumentEditor documentId="word" name="gridlines.xlsx" onClose={() => {}} />
    </EditorDraftScope.Provider>
  );
  await screen.findByRole('textbox', { name: '明细 A1' });
  // sheetView@showGridLines="0" is the saved state, so the grid starts hidden.
  expect(screen.getByRole('grid', { name: '明细 工作表' }).classList).toContain(
    'is-gridlines-hidden'
  );
  // The toggle reflects the saved state: it offers to show, not hide.
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '显示网格线' }));
  expect(screen.getByRole('grid', { name: '明细 工作表' }).classList).not.toContain(
    'is-gridlines-hidden'
  );
});

it('uses installed East Asian font fallbacks while retaining a Latin font for DOCX text', () => {
  expect(wordFontFamily({ fontEa: '宋体' })).toContain('"Songti SC"');
  expect(wordFontFamily({ fontEa: '宋体' })).toMatch(/^"Calibri", "Arial"/);
  expect(wordFontFamily({ fontLatin: 'Georgia', fontEa: '黑体' })).toContain('"Heiti SC"');
});

it('separates file actions, editing commands and bottom reading controls', async () => {
  const rendered = render(
    <OfficeDocumentEditor documentId="word" name="发布说明.docx" onClose={() => {}} />
  );
  await screen.findByRole('textbox', { name: '编辑第 1 段' });
  const header = rendered.container.querySelector<HTMLElement>('.office-preview-head')!;
  const toolbar = header.querySelector<HTMLElement>('.office-suite-toolbar')!;
  expect(toolbar).toBeTruthy();
  expect(
    rendered.container.querySelector('.office-document-editor > .office-suite-toolbar')
  ).toBeNull();
  expect(
    within(toolbar).getByRole('checkbox', { name: '自动保存' }).getAttribute('title')
  ).toContain('已保存');
  expect(within(header).queryByRole('combobox', { name: '文档缩放' })).toBeNull();
  const statusbar = screen.getByLabelText('文档状态栏');
  expect(within(statusbar).getByRole('combobox', { name: '文档缩放' })).toBeTruthy();
  expect(within(statusbar).getByRole('button', { name: '大纲' })).toBeTruthy();
  expect(
    within(screen.getByRole('toolbar', { name: '文档编辑工具' })).getByRole('button', {
      name: '撤销'
    })
  ).toBeTruthy();
  const versions = within(header).getByRole('button', { name: '查看保存记录' });
  expect(versions.textContent).toBe('');
  expect(versions.getAttribute('title')).toContain('#1');
});

it('moves the caret between adjacent DOCX paragraphs without a block-box interruption', async () => {
  view = {
    ...view,
    result: {
      inspect: {
        kind: 'docx',
        blocks: [
          { blockId: 'p1', type: 'paragraph', text: '第一段', editable: true },
          { blockId: 'p2', type: 'paragraph', text: '第二段', editable: true }
        ]
      }
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="连续编辑.docx" onClose={() => {}} />);
  const first = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  const second = screen.getByRole('textbox', { name: '编辑第 2 段' });
  fireEvent.focus(first);
  const range = document.createRange();
  range.selectNodeContents(first);
  range.collapse(false);
  window.getSelection()?.removeAllRanges();
  window.getSelection()?.addRange(range);
  fireEvent.keyDown(first, { key: 'ArrowRight' });
  expect(document.activeElement).toBe(second);
  expect(window.getSelection()?.getRangeAt(0).collapsed).toBe(true);
});

it('splits a DOCX paragraph on Enter and focuses the inserted paragraph', async () => {
  view = {
    ...view,
    result: {
      inspect: {
        kind: 'docx',
        blocks: [
          { blockId: 'p1', type: 'paragraph', style: 'Heading1', text: '前后', editable: true }
        ]
      }
    }
  };
  vi.mocked(invokeOffice).mockImplementation(async (operation) => {
    if (operation === 'transact') {
      view = {
        ...view,
        version: 2,
        digest: 'word-2',
        result: {
          inspect: {
            kind: 'docx',
            blocks: [
              { blockId: 'p1', type: 'paragraph', style: 'Heading1', text: '前', editable: true },
              { blockId: 'p2', type: 'paragraph', style: 'Heading1', text: '后', editable: true }
            ]
          }
        }
      };
    }
    return view;
  });
  render(<OfficeDocumentEditor documentId="word" name="连续编辑.docx" onClose={() => {}} />);
  const first = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.focus(first);
  const range = document.createRange();
  range.setStart(first.firstChild!.firstChild!, 1);
  range.collapse(true);
  window.getSelection()?.removeAllRanges();
  window.getSelection()?.addRange(range);
  fireEvent.keyDown(first, { key: 'Enter' });
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          { type: 'splitParagraph', blockId: 'p1', start: 1, count: 0, expectedText: '前后' }
        ]
      }),
      expect.any(String)
    )
  );
  const inserted = await screen.findByRole('textbox', { name: '编辑第 2 段' });
  await waitFor(() => expect(document.activeElement).toBe(inserted));
});

it.each(['toolbar', 'Control', 'Meta'])(
  'inserts a page break at the Unicode caret using %s and focuses the new page',
  async (trigger) => {
    view.result = {
      inspect: {
        kind: 'docx',
        blocks: [{ blockId: 'p1', type: 'paragraph', text: '前😀后', editable: true }]
      }
    };
    vi.mocked(invokeOffice).mockImplementation(async (operation) => {
      if (operation === 'transact')
        view = {
          ...view,
          version: 2,
          digest: 'word-2',
          result: {
            inspect: {
              kind: 'docx',
              blocks: [
                { blockId: 'p1', type: 'paragraph', text: '前😀', editable: true },
                {
                  blockId: 'p2',
                  type: 'paragraph',
                  text: '后',
                  pageBreakBefore: true,
                  editable: true
                }
              ]
            }
          }
        };
      return view;
    });
    render(<OfficeDocumentEditor documentId="word" name="分页.docx" onClose={() => {}} />);
    const first = await screen.findByRole('textbox', { name: '编辑第 1 段' });
    fireEvent.focus(first);
    restoreWordRange(first, { start: 2, count: 0 });
    fireEvent.mouseUp(first);
    if (trigger === 'toolbar') {
      fireEvent.click(screen.getByRole('button', { name: '菜单' }));
      fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^插入/ }));
      fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^分隔符/ }));
      fireEvent.click(await screen.findByRole('button', { name: '分页符' }));
    } else
      fireEvent.keyDown(first, {
        key: 'Enter',
        ctrlKey: trigger === 'Control',
        metaKey: trigger === 'Meta'
      });
    await waitFor(() =>
      expect(invokeOffice).toHaveBeenCalledWith(
        'transact',
        expect.objectContaining({
          commands: [
            {
              type: 'splitParagraph',
              blockId: 'p1',
              start: 2,
              count: 0,
              expectedText: '前😀后',
              pageBreakBefore: true
            }
          ]
        }),
        expect.any(String)
      )
    );
    const next = await screen.findByRole('textbox', { name: '编辑第 2 段' });
    await waitFor(() => expect(document.activeElement).toBe(next));
    expect(first.closest('article')?.getAttribute('aria-label')).toBe('文档第 1 页');
    expect(next.closest('article')?.getAttribute('aria-label')).toBe('文档第 2 页');
  }
);

it('inserts a column break from the Divider menu after the caret paragraph', async () => {
  view.result = {
    inspect: {
      kind: 'docx',
      blocks: [{ blockId: 'p1', type: 'paragraph', text: '正文', editable: true }]
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="分栏符.docx" onClose={() => {}} />);
  const first = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.focus(first);
  restoreWordRange(first, { start: 2, count: 0 });
  fireEvent.mouseUp(first);
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^插入/ }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^分隔符/ }));
  fireEvent.click(await screen.findByRole('button', { name: '分栏符' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'insertColumnBreak', afterBlockId: 'p1' }]
      }),
      expect.any(String)
    )
  );
});

it('states why a section break is unavailable when no editable paragraph holds the caret', async () => {
  view.result = {
    inspect: {
      kind: 'docx',
      blocks: [{ blockId: 'p1', type: 'paragraph', text: '第一节', editable: true }]
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="分节符.docx" onClose={() => {}} />);
  await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^插入/ }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^分隔符/ }));
  for (const name of ['下一页分节符', '连续分节符', '偶数页分节符', '奇数页分节符']) {
    const entry = await screen.findByRole('button', { name });
    expect((entry as HTMLButtonElement).disabled).toBe(true);
    expect(entry.getAttribute('title')).toBe('请将光标放在可编辑的正文段落中');
  }
});

it('inserts a section break from the Divider menu at the caret paragraph', async () => {
  view.result = {
    inspect: {
      kind: 'docx',
      blocks: [{ blockId: 'p1', type: 'paragraph', text: '第一节', editable: true }]
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="分节.docx" onClose={() => {}} />);
  const first = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.focus(first);
  restoreWordRange(first, { start: 3, count: 0 });
  fireEvent.mouseUp(first);
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^插入/ }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^分隔符/ }));
  fireEvent.click(await screen.findByRole('button', { name: '连续分节符' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          {
            type: 'insertSectionBreak',
            blockId: 'p1',
            expectedText: '第一节',
            breakType: 'continuous'
          }
        ]
      }),
      expect.any(String)
    )
  );
});

it('starts a normal paragraph after Enter at the end of a heading, and ignores IME Enter', async () => {
  view.result = {
    inspect: {
      kind: 'docx',
      blocks: [
        { blockId: 'p1', type: 'paragraph', style: 'Heading1', text: '标题', editable: true }
      ]
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="标题.docx" onClose={() => {}} />);
  const first = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.focus(first);
  restoreWordRange(first, { start: 2, count: 0 });
  fireEvent.mouseUp(first);
  fireEvent.keyDown(first, { key: 'Enter', ctrlKey: true, isComposing: true });
  expect(vi.mocked(invokeOffice).mock.calls.filter(([op]) => op === 'transact')).toHaveLength(0);
  fireEvent.keyDown(first, { key: 'Enter' });
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          {
            type: 'splitParagraph',
            blockId: 'p1',
            start: 2,
            count: 0,
            expectedText: '标题',
            nextStyle: 'Normal'
          }
        ]
      }),
      expect.any(String)
    )
  );
});

it('opens a Word proposal beside the changed paragraph without applying it', async () => {
  vi.mocked(listOfficeProposals).mockResolvedValue([
    {
      proposalId: 'review-word',
      baseVersion: 1,
      proposalDigest: 'review-word-digest',
      status: 'pending',
      candidate: {
        kind: 'docx',
        blocks: [{ blockId: 'p1', type: 'paragraph', text: '建议正文', editable: true }]
      }
    }
  ]);
  render(<OfficeDocumentEditor documentId="word" name="发布说明.docx" onClose={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: '查看此段落的 AI 修改' }));
  const panel = await screen.findByRole('region', { name: '此段落的 AI 修改' });
  expect(within(panel).getByText('建议正文')).toBeTruthy();
  expect(within(panel).getByRole('button', { name: /采纳整份提案/ })).toBeTruthy();
  expect(invokeOffice).not.toHaveBeenCalledWith('confirm', expect.anything(), expect.anything());
});

it('sends a version-bound partial Word confirmation for the reviewed paragraph', async () => {
  view = {
    ...view,
    result: {
      inspect: {
        kind: 'docx',
        blocks: [
          { blockId: 'p1', type: 'paragraph', text: '原文一', editable: true },
          { blockId: 'p2', type: 'paragraph', text: '原文二', editable: true }
        ]
      }
    }
  };
  vi.mocked(listOfficeProposals).mockResolvedValue([
    {
      proposalId: 'review-word-partial',
      baseVersion: 1,
      proposalDigest: 'review-word-digest',
      status: 'pending',
      candidate: {
        kind: 'docx',
        blocks: [
          { blockId: 'p1', type: 'paragraph', text: '建议一', editable: true },
          { blockId: 'p2', type: 'paragraph', text: '建议二', editable: true }
        ],
        commands: [
          { type: 'setTextBody', blockId: 'p1', text: '建议一' },
          { type: 'setTextBody', blockId: 'p2', text: '建议二' }
        ]
      }
    }
  ]);
  render(<OfficeDocumentEditor documentId="word" name="发布说明.docx" onClose={() => {}} />);
  const triggers = await screen.findAllByRole('button', { name: '查看此段落的 AI 修改' });
  fireEvent.click(triggers[0]);
  const panel = await screen.findByRole('region', { name: '此段落的 AI 修改' });
  fireEvent.click(within(panel).getByRole('button', { name: '仅采纳此段落' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'confirm',
      expect.objectContaining({
        proposalId: 'review-word-partial',
        proposalDigest: 'review-word-digest',
        baseVersion: 1,
        baseDigest: 'word-1',
        acceptedCommandIndexes: [0]
      }),
      expect.any(String)
    )
  );
});

it('renders the updated column width after applying the column-width command', async () => {
  const sheet = {
    sheetId: 's1',
    name: '明细',
    rowCount: 50,
    columnCount: 20,
    cells: [],
    columnWidths: { A: 8.54 },
    window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 }
  };
  view = {
    documentId: 'word',
    version: 1,
    digest: 'sheet-1',
    format: 'xlsx',
    result: { inspect: { kind: 'xlsx', partial: true, sheets: [sheet] } }
  };
  vi.mocked(fetchOfficeCapabilities).mockResolvedValue({
    formatCapabilities: [{ format: 'xlsx', commands: ['setColumnWidth'] }]
  } as Awaited<ReturnType<typeof fetchOfficeCapabilities>>);
  vi.mocked(invokeOffice).mockImplementation(async (operation, input) => {
    if (operation === 'transact') {
      const commands = (
        input as {
          commands: Array<{ type: string; sheetId: string; column: string; width: number }>;
        }
      ).commands;
      expect(commands).toEqual([{ type: 'setColumnWidth', sheetId: 's1', column: 'A', width: 50 }]);
      view = {
        ...view,
        version: 2,
        digest: 'sheet-2',
        result: {
          inspect: {
            kind: 'xlsx',
            partial: true,
            sheets: [{ ...sheet, columnWidths: { A: 50 } }]
          }
        }
      };
    }
    return view;
  });

  render(<OfficeDocumentEditor documentId="word" name="台账.xlsx" onClose={() => {}} />);
  const column = () => document.querySelectorAll<HTMLTableColElement>('.office-grid-table col')[1]!;
  await waitFor(() => expect(column().style.width).toBe('64.78px'));
  fireEvent.click(await screen.findByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '行高列宽' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '列宽设为…' }));
  fireEvent.change(screen.getByRole('spinbutton', { name: '列宽' }), {
    target: { value: '50' }
  });
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  await waitFor(() => expect(column().style.width).toBe('355px'));
});

it('sizes a sheet column by sheetFormatPr@defaultColWidth when it has no stored width', async () => {
  const sheet = {
    sheetId: 's1',
    name: '明细',
    rowCount: 10,
    columnCount: 6,
    cells: [],
    defaultColumnWidth: 12,
    window: { rowStart: 1, columnStart: 1, rowCount: 10, columnCount: 6 }
  };
  view = {
    documentId: 'word',
    version: 1,
    digest: 'sheet-default-width',
    format: 'xlsx',
    result: { inspect: { kind: 'xlsx', partial: true, sheets: [sheet] } }
  };
  render(<OfficeDocumentEditor documentId="word" name="默认列宽.xlsx" onClose={() => {}} />);
  await screen.findByRole('textbox', { name: '跳转到单元格' });
  // 12 * 7 + 5 = 89px; the first data column sits after the 44px row-number gutter.
  const column = () => document.querySelectorAll<HTMLTableColElement>('.office-grid-table col')[1]!;
  await waitFor(() => expect(column().style.width).toBe('89px'));
});

it('sticks the columns pane@xSplit froze to the left edge of the grid', async () => {
  const sheet = {
    sheetId: 's1',
    name: '明细',
    rowCount: 10,
    columnCount: 6,
    cells: [],
    frozenColumns: 1,
    window: { rowStart: 1, columnStart: 1, rowCount: 10, columnCount: 6 }
  };
  view = {
    documentId: 'word',
    version: 1,
    digest: 'sheet-freeze',
    format: 'xlsx',
    result: { inspect: { kind: 'xlsx', partial: true, sheets: [sheet] } }
  };
  render(<OfficeDocumentEditor documentId="word" name="冻结.xlsx" onClose={() => {}} />);
  await screen.findByRole('textbox', { name: '跳转到单元格' });
  // The header row's 44px gutter sits to the left, so the frozen column A
  // sticks at 44px; column B and beyond stay in normal flow.
  const heads = () =>
    Array.from(document.querySelectorAll<HTMLTableCellElement>('.office-grid-table thead th'));
  const firstCell = document.querySelector<HTMLTableCellElement>('.office-grid-table tbody td')!;
  await waitFor(() => expect(heads()[1]!.style.left).toBe('44px'));
  expect(heads()[2]!.style.left).toBe('');
  expect(firstCell.style.position).toBe('sticky');
  expect(firstCell.style.left).toBe('44px');
});

it('toggles the dark sheet palette from the view menu without writing the workbook', async () => {
  view = {
    documentId: 'word',
    version: 1,
    digest: 'sheet-dark',
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        partial: true,
        sheets: [
          {
            sheetId: 's1',
            name: '明细',
            rowCount: 20,
            columnCount: 10,
            cells: [],
            window: { rowStart: 1, columnStart: 1, rowCount: 20, columnCount: 10 }
          }
        ]
      }
    }
  };
  const { container } = render(
    <OfficeDocumentEditor documentId="word" name="暗色.xlsx" onClose={() => {}} />
  );
  await screen.findByRole('textbox', { name: '跳转到单元格' });
  const editor = container.querySelector('.office-grid-editor')!;
  expect(editor.classList.contains('is-dark')).toBe(false);

  // The view submenu opens on click; the theme submenu nests inside it, so the
  // child is resolved from the innermost open menu rather than the page.
  const pickTheme = async (label: string) => {
    fireEvent.click(await screen.findByRole('button', { name: '表格菜单' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
    fireEvent.click((await screen.findAllByRole('menuitem', { name: '深色模式' }))[0]!);
    const innermost = (
      await screen.findByRole('menuitem', { name: '跟随系统' })
    ).closest<HTMLElement>('[role="menu"]')!;
    fireEvent.click(within(innermost).getByRole('menuitem', { name: label }));
  };
  await pickTheme('深色模式');
  await waitFor(() => expect(editor.classList.contains('is-dark')).toBe(true));

  await pickTheme('浅色模式');
  await waitFor(() => expect(editor.classList.contains('is-dark')).toBe(false));
  expect(vi.mocked(invokeOffice).mock.calls.some(([op]) => op === 'transact')).toBe(false);
});

it('opens the sheet print preview from the toolbar without writing the workbook', async () => {
  view = {
    documentId: 'word',
    version: 1,
    digest: 'sheet-print',
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        partial: true,
        sheets: [
          {
            sheetId: 's1',
            name: '销售',
            rowCount: 2,
            columnCount: 2,
            cells: [{ cell: 'A1', value: '产品' }],
            window: { rowStart: 1, columnStart: 1, rowCount: 2, columnCount: 2 }
          }
        ]
      }
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="销售.xlsx" onClose={() => {}} />);
  await screen.findByRole('textbox', { name: '跳转到单元格' });
  fireEvent.click(await screen.findByRole('button', { name: '更多表格工具' }));
  fireEvent.click(await screen.findByRole('button', { name: '打印' }));
  const dialog = await screen.findByRole('dialog', { name: '打印预览' });
  expect(within(dialog).getByText('2 行 × 2 列')).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭预览' }));
  expect(screen.queryByRole('dialog', { name: '打印预览' })).toBeNull();
  expect(vi.mocked(invokeOffice).mock.calls.some(([op]) => op === 'transact')).toBe(false);
});

it('inverts a coloured cell only when dark smart invert is on', async () => {
  gridFixture();
  const sheet = view.result!.inspect!.sheets![0]!;
  sheet.cells = [
    { cell: 'A1', value: '1', format: { fillColor: '#ffffff', textColor: '#000000' } }
  ];
  render(<OfficeDocumentEditor documentId="word" name="反色.xlsx" onClose={() => {}} />);
  const cell = await screen.findByRole('gridcell', { name: '数据 A1 单元格' });
  const fill = () => (cell as HTMLElement).style.backgroundColor;
  expect(fill()).toMatch(/#ffffff|255,\s*255,\s*255/i);

  const pickTheme = async (label: string) => {
    fireEvent.click(await screen.findByRole('button', { name: '表格菜单' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '视图' }));
    fireEvent.click((await screen.findAllByRole('menuitem', { name: '深色模式' }))[0]!);
    const innermost = (
      await screen.findByRole('menuitem', { name: '跟随系统' })
    ).closest<HTMLElement>('[role="menu"]')!;
    fireEvent.click(within(innermost).getByRole('menuitem', { name: label }));
  };
  await pickTheme('深色模式');
  // Dark chrome alone leaves the cell's own fill alone.
  expect(fill()).toMatch(/#ffffff|255,\s*255,\s*255/i);

  await pickTheme('表格智能反色');
  await waitFor(() => expect(fill()).toMatch(/#000000|0,\s*0,\s*0/i));
  expect(vi.mocked(invokeOffice).mock.calls.some(([op]) => op === 'transact')).toBe(false);
});

it('opens a proposed Excel value from the changed cell', async () => {
  view = {
    ...view,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '明细',
            rowCount: 1,
            cells: [{ cell: 'A1', value: '1200', rawValue: '1200' }]
          }
        ]
      }
    }
  };
  vi.mocked(listOfficeProposals).mockResolvedValue([
    {
      proposalId: 'review-sheet',
      baseVersion: 1,
      proposalDigest: 'review-sheet-digest',
      status: 'pending',
      candidate: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '明细',
            rowCount: 1,
            cells: [{ cell: 'A1', value: '1350', rawValue: '1350' }]
          }
        ]
      }
    }
  ]);
  render(<OfficeDocumentEditor documentId="word" name="台账.xlsx" onClose={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: '查看明细 A1 单元格的 AI 修改' }));
  const panel = await screen.findByRole('region', { name: '明细 A1 单元格的 AI 修改' });
  expect(within(panel).getByText('值：1350')).toBeTruthy();
  expect(within(panel).getByRole('button', { name: /采纳整份提案/ })).toBeTruthy();
});

it('sends a version-bound partial Excel value confirmation for the reviewed cell', async () => {
  view = {
    ...view,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '明细',
            rowCount: 1,
            cells: [
              { cell: 'A1', value: '1200', rawValue: '1200' },
              { cell: 'B1', value: '300', rawValue: '300' }
            ]
          }
        ]
      }
    }
  };
  vi.mocked(listOfficeProposals).mockResolvedValue([
    {
      proposalId: 'review-sheet-partial',
      baseVersion: 1,
      proposalDigest: 'review-sheet-digest',
      status: 'pending',
      candidate: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '明细',
            rowCount: 1,
            cells: [
              { cell: 'A1', value: '1350', rawValue: '1350' },
              { cell: 'B1', value: '320', rawValue: '320' }
            ]
          }
        ],
        commands: [
          { type: 'setTableCell', sheetId: 's1', cell: 'A1', value: '1350' },
          { type: 'setTableCell', sheetId: 's1', cell: 'B1', value: '320' }
        ]
      }
    }
  ]);
  render(<OfficeDocumentEditor documentId="word" name="台账.xlsx" onClose={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: '查看明细 A1 单元格的 AI 修改' }));
  const panel = await screen.findByRole('region', { name: '明细 A1 单元格的 AI 修改' });
  fireEvent.click(within(panel).getByRole('button', { name: '仅采纳此单元格' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'confirm',
      expect.objectContaining({
        proposalId: 'review-sheet-partial',
        proposalDigest: 'review-sheet-digest',
        baseVersion: 1,
        baseDigest: 'word-1',
        acceptedCommandIndexes: [0]
      }),
      expect.any(String)
    )
  );
});

it('references naturally selected paragraphs with exact partial boundaries and no per-paragraph controls', async () => {
  view.result!.inspect!.blocks = [
    { blockId: 'p1', type: 'paragraph', text: '开头', editable: true },
    { blockId: 'p2', type: 'paragraph', text: '正文', editable: true },
    { blockId: 'p3', type: 'paragraph', text: '结尾', editable: true }
  ];
  const onRequestAgentEdits = vi.fn();
  render(
    <OfficeDocumentEditor
      documentId="word"
      name="发布说明.docx"
      onClose={() => {}}
      onRequestAgentEdits={onRequestAgentEdits}
    />
  );
  const first = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  const last = screen.getByRole('textbox', { name: '编辑第 3 段' });
  expect(screen.queryByRole('button', { name: /以引用|添加批注/ })).toBeNull();
  expect(screen.queryByRole('toolbar', { name: '选中文字操作' })).toBeNull();
  // Emulate hit-testing; the browser's native selection cannot leave its first
  // contenteditable, so the drag bridge must extend it into the final editor.
  Object.defineProperty(document, 'caretRangeFromPoint', {
    configurable: true,
    value: (x: number) => {
      const range = document.createRange();
      range.setStart((x === 10 ? first : last).querySelector('span')!.firstChild!, 1);
      range.collapse(true);
      return range;
    }
  });
  fireEvent(first, new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 10 }));
  fireEvent.mouseMove(last, { buttons: 1, clientX: 20 });
  fireEvent(last, new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 20 }));
  expect((await wordFormatControl('button', '加粗')).hasAttribute('disabled')).toBe(false);
  const setData = vi.fn();
  fireEvent.copy(first, { clipboardData: { setData } });
  expect(setData).toHaveBeenCalledWith('text/plain', '头\n正文\n结');
  fireEvent.click(screen.getByRole('button', { name: '引用 3 段' }));
  expect(onRequestAgentEdits).toHaveBeenCalledOnce();
  expect(onRequestAgentEdits.mock.calls[0]![0]).toEqual([
    expect.objectContaining({
      blockId: 'p1',
      startCharacter: 1,
      endCharacter: 2,
      version: 1,
      digest: 'word-1'
    }),
    expect.objectContaining({ blockId: 'p2', startCharacter: 0, endCharacter: 2 }),
    expect.objectContaining({ blockId: 'p3', startCharacter: 0, endCharacter: 1 })
  ]);
  expect(screen.getByRole('textbox', { name: '编辑第 2 段' }).textContent).toBe('正文');
});

it('formats precise multi-paragraph ranges as one undoable action and restores the selection', async () => {
  view.result!.inspect!.blocks = [
    {
      blockId: 'p1',
      type: 'paragraph',
      text: 'A😀重点',
      editable: true,
      runs: [{ text: 'A😀重点', format: { bold: true, fontSizePt: 18 } }]
    },
    {
      blockId: 'p2',
      type: 'paragraph',
      text: '正文',
      editable: true,
      runs: [{ text: '正文', format: { bold: false, fontSizePt: 12 } }]
    },
    {
      blockId: 'p3',
      type: 'paragraph',
      text: '结尾Z',
      editable: true,
      runs: [{ text: '结尾Z', format: { bold: false, fontSizePt: 12 } }]
    }
  ];
  render(<OfficeDocumentEditor documentId="word" name="跨段.docx" onClose={() => {}} />);
  const first = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  const last = screen.getByRole('textbox', { name: '编辑第 3 段' });
  first.focus();
  const range = document.createRange();
  range.setStart(first.querySelector('span')!.firstChild!, 1);
  range.setEnd(last.querySelector('span')!.firstChild!, 1);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  fireEvent(document, new Event('selectionchange'));
  expect((await wordFormatControl('button', '加粗')).getAttribute('aria-pressed')).toBe('mixed');
  expect((screen.getByRole('spinbutton', { name: '字号' }) as HTMLInputElement).value).toBe('');
  fireEvent.click(await wordFormatControl('button', '加粗'));
  expect((await wordFormatControl('button', '加粗')).getAttribute('aria-pressed')).toBe('true');
  expect(window.getSelection()!.getRangeAt(0).toString()).toBe('😀重点正文结');
  expect(last.querySelectorAll('span')[0]?.style.fontWeight).toBe('700');
  expect(last.querySelectorAll('span')[1]?.style.fontWeight).toBe('400');
  fireEvent.click(screen.getByRole('button', { name: '撤销' }));
  expect((await wordFormatControl('button', '加粗')).getAttribute('aria-pressed')).toBe('mixed');
  expect(last.querySelector('span')?.style.fontWeight).toBe('400');
  // The restored selection remains multi-paragraph after undo and keyboard formatting.
  fireEvent.keyDown(first, { key: 'b', ctrlKey: true });
  expect(window.getSelection()!.getRangeAt(0).toString()).toBe('😀重点正文结');
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          { type: 'setRunStyle', blockId: 'p1', start: 1, count: 3, bold: true },
          { type: 'setRunStyle', blockId: 'p2', start: 0, count: 2, bold: true },
          { type: 'setRunStyle', blockId: 'p3', start: 0, count: 1, bold: true }
        ]
      }),
      expect.any(String)
    )
  );
});

it('applies paragraph alignment to every selected paragraph and drops the group at a new caret', async () => {
  view.result!.inspect!.blocks = [
    {
      blockId: 'p1',
      type: 'paragraph',
      text: '前文重点',
      editable: true,
      format: { align: 'right' },
      textBaseFormat: { fontSizePt: 12 }
    },
    {
      blockId: 'p2',
      type: 'paragraph',
      text: '重点后文',
      editable: true,
      format: { align: 'left' },
      textBaseFormat: { fontSizePt: 12 }
    }
  ];
  render(<OfficeDocumentEditor documentId="word" name="跨段.docx" onClose={() => {}} />);
  const first = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  const last = screen.getByRole('textbox', { name: '编辑第 2 段' });
  first.focus();
  const range = document.createRange();
  range.setStart(first.querySelector('span')!.firstChild!, 2);
  range.setEnd(last.querySelector('span')!.firstChild!, 2);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  fireEvent(document, new Event('selectionchange'));
  await chooseWordToolbar('专业工具栏');
  expect(await screen.findByText('应用于所选 2 段')).toBeTruthy();
  expect(screen.getByText('混合对齐')).toBeTruthy();
  await selectOption(await wordFormatControl('combobox', '段落对齐'), '居中');
  expect(first.style.textAlign).toBe('center');
  expect(last.style.textAlign).toBe('center');
  // Complete formatting is available after explicitly expanding the toolbar.
  act(() => {
    restoreWordRange(first, { start: 0, count: 0 });
  });
  fireEvent(document, new Event('selectionchange'));
  expect((await wordFormatControl('button', '加粗')).getAttribute('title')).toContain('后续输入');
  fireEvent.click(await wordFormatControl('button', '加粗'));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          { type: 'setParagraphStyle', blockId: 'p1', align: 'center' },
          { type: 'setParagraphStyle', blockId: 'p2', align: 'center' }
        ]
      }),
      expect.any(String)
    )
  );
});

it('refuses an entire multi-paragraph format when any selected paragraph is read-only', async () => {
  view.result!.inspect!.blocks = [
    { blockId: 'p1', type: 'paragraph', text: '可编辑', editable: true },
    { blockId: 'p2', type: 'paragraph', text: '受保护', editable: false }
  ];
  render(<OfficeDocumentEditor documentId="word" name="跨段.docx" onClose={() => {}} />);
  const first = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  const last = screen.getByRole('textbox', { name: '编辑第 2 段' });
  const range = document.createRange();
  range.setStart(first.querySelector('span')!.firstChild!, 0);
  range.setEnd(last.querySelector('span')!.firstChild!, 3);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  fireEvent(document, new Event('selectionchange'));
  expect((await wordFormatControl('button', '加粗')).hasAttribute('disabled')).toBe(true);
  fireEvent.keyDown(first, { key: 'b', ctrlKey: true });
  expect(first.querySelector('span')?.style.fontWeight).not.toBe('700');
  expect(vi.mocked(invokeOffice).mock.calls.some(([operation]) => operation === 'transact')).toBe(
    false
  );
});

it('references the native paragraph in a merged Word table without granting the whole table', async () => {
  view.result!.inspect!.blocks = [
    { blockId: 'p1', type: 'paragraph', text: '表前正文', editable: true },
    {
      blockId: 'p2',
      type: 'cell',
      table: 't1',
      row: 0,
      column: 0,
      text: '合并表头',
      editable: true
    },
    {
      blockId: 'p3',
      type: 'cell',
      table: 't1',
      row: 1,
      column: 0,
      text: '保留此格',
      editable: true
    },
    {
      blockId: 'p4',
      type: 'cell',
      table: 't1',
      row: 1,
      column: 1,
      text: '仅改此格',
      editable: true
    },
    {
      blockId: 't1',
      type: 'table',
      rows: 2,
      columns: 2,
      cells: [
        {
          row: 0,
          column: 0,
          rowSpan: 1,
          columnSpan: 2,
          children: [{ type: 'paragraph', blockId: 'p2' }]
        },
        {
          row: 1,
          column: 0,
          rowSpan: 1,
          columnSpan: 1,
          children: [{ type: 'paragraph', blockId: 'p3' }]
        },
        {
          row: 1,
          column: 1,
          rowSpan: 1,
          columnSpan: 1,
          children: [{ type: 'paragraph', blockId: 'p4' }]
        }
      ]
    }
  ];
  const onRequestAgentEdits = vi.fn();
  render(
    <OfficeDocumentEditor
      documentId="word"
      name="合并表格.docx"
      onClose={() => {}}
      onRequestAgentEdits={onRequestAgentEdits}
    />
  );
  selectWordText(await screen.findByRole('textbox', { name: '编辑表格 1 第 2 行第 2 列' }));
  fireEvent.click(screen.getByRole('button', { name: '引用选中文字' }));
  expect(onRequestAgentEdits).toHaveBeenCalledOnce();
  expect(onRequestAgentEdits.mock.calls[0]?.[0]).toEqual([
    expect.objectContaining({
      blockId: 'p4',
      version: 1,
      digest: 'word-1',
      label: '表格 1 第 2 行第 2 列 · 仅改此格'
    })
  ]);
  expect(screen.getByRole('textbox', { name: '编辑表格 1 第 2 行第 1 列' }).textContent).toBe(
    '保留此格'
  );
});

it('fills and vertically aligns the selected Word table cell', async () => {
  view.result!.inspect!.blocks = [
    {
      blockId: 'p1',
      type: 'cell',
      table: 't1',
      row: 0,
      column: 0,
      text: '表头',
      editable: true
    },
    {
      blockId: 't1',
      type: 'table',
      rows: 1,
      columns: 1,
      cells: [
        {
          row: 0,
          column: 0,
          rowSpan: 1,
          columnSpan: 1,
          children: [{ type: 'paragraph', blockId: 'p1' }]
        }
      ]
    }
  ];
  render(<OfficeDocumentEditor documentId="word" name="单元格.docx" onClose={() => {}} />);
  selectWordText(await screen.findByRole('textbox', { name: '编辑表格 1 第 1 行第 1 列' }));
  await chooseWordToolbar('专业工具栏');
  // The cell-format section only appears while a table cell is selected.
  expect(await screen.findByText('应用于所在单元格')).toBeTruthy();
  await selectOption(await wordFormatControl('combobox', '单元格垂直对齐'), '垂直居中');
  await selectOption(await wordFormatControl('combobox', '单元格宽度'), '72 磅');
  fireEvent.click(await wordFormatControl('button', '单元格不换行'));
  await selectOption(await wordFormatControl('combobox', '表格对齐'), '居中');
  await selectOption(await wordFormatControl('combobox', '单元格边距'), '5 磅');
  await selectOption(await wordFormatControl('combobox', '单元格文字方向'), '顺时针旋转');
  await selectOption(await wordFormatControl('combobox', '单元格水平对齐'), '居中');
  // Scope to the cell section: a paragraph-shading tool also reads 底纹颜色.
  const cellSection = screen.getByRole('region', { name: '单元格格式' });
  fireEvent.click(within(cellSection).getByRole('button', { name: '隐藏单元格末尾标记' }));
  fireEvent.click(within(cellSection).getByRole('button', { name: '适应文本' }));
  // Scope to the cell section: a paragraph-shading tool also reads 底纹颜色.
  fireEvent.click(within(cellSection).getByRole('button', { name: '底纹颜色' }));
  fireEvent.click(within(cellSection).getByRole('button', { name: '表格底纹' }));
  fireEvent.click(within(cellSection).getByRole('button', { name: '自动调整表格' }));
  fireEvent.click(within(cellSection).getByRole('button', { name: '重复标题行' }));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          { type: 'setTableCellStyle', blockId: 'p1', verticalAlign: 'center' },
          { type: 'setTableCellStyle', blockId: 'p1', widthPt: 72 },
          { type: 'setTableCellStyle', blockId: 'p1', noWrap: true },
          { type: 'setTableLayout', blockId: 'p1', align: 'center' },
          { type: 'setTableCellStyle', blockId: 'p1', cellMarginPt: 5 },
          { type: 'setTableCellStyle', blockId: 'p1', textDirection: 'tbRl' },
          { type: 'setTableCellStyle', blockId: 'p1', horizontalAlign: 'center' },
          { type: 'setTableCellStyle', blockId: 'p1', hideMark: true },
          { type: 'setTableCellStyle', blockId: 'p1', fitText: true },
          { type: 'setTableCellStyle', blockId: 'p1', background: '#FFFF00' },
          { type: 'setTableShading', blockId: 'p1', background: '#FFFF00' },
          { type: 'setTableAutofit', blockId: 'p1', autofit: true },
          { type: 'setTableRowStyle', blockId: 'p1', repeatHeader: true }
        ]
      }),
      expect.any(String)
    )
  );
});

it('sets the whole Word table width from the selected cell', async () => {
  view.result!.inspect!.blocks = [
    {
      blockId: 'p1',
      type: 'cell',
      table: 't1',
      row: 0,
      column: 0,
      text: '表头',
      editable: true
    },
    {
      blockId: 't1',
      type: 'table',
      rows: 1,
      columns: 1,
      cells: [
        {
          row: 0,
          column: 0,
          rowSpan: 1,
          columnSpan: 1,
          children: [{ type: 'paragraph', blockId: 'p1' }]
        }
      ]
    }
  ];
  render(<OfficeDocumentEditor documentId="word" name="表格宽度.docx" onClose={() => {}} />);
  selectWordText(await screen.findByRole('textbox', { name: '编辑表格 1 第 1 行第 1 列' }));
  await chooseWordToolbar('专业工具栏');
  await screen.findByRole('region', { name: '单元格格式' });
  await selectOption(await wordFormatControl('combobox', '表格宽度'), '适应窗口 · 100%');
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setTableWidth', blockId: 'p1', mode: 'full' }]
      }),
      expect.any(String)
    )
  );
});

it('sets the default cell margin for the whole Word table', async () => {
  view.result!.inspect!.blocks = [
    {
      blockId: 'p1',
      type: 'cell',
      table: 't1',
      row: 0,
      column: 0,
      text: '表头',
      editable: true
    },
    {
      blockId: 't1',
      type: 'table',
      rows: 1,
      columns: 1,
      cells: [
        {
          row: 0,
          column: 0,
          rowSpan: 1,
          columnSpan: 1,
          children: [{ type: 'paragraph', blockId: 'p1' }]
        }
      ]
    }
  ];
  render(<OfficeDocumentEditor documentId="word" name="表格边距.docx" onClose={() => {}} />);
  selectWordText(await screen.findByRole('textbox', { name: '编辑表格 1 第 1 行第 1 列' }));
  await chooseWordToolbar('专业工具栏');
  await screen.findByRole('region', { name: '单元格格式' });
  await selectOption(await wordFormatControl('combobox', '表格单元格边距'), '5 磅');
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          {
            type: 'setTableDefaultCellMargin',
            blockId: 'p1',
            topPt: 5,
            leftPt: 5,
            bottomPt: 5,
            rightPt: 5
          }
        ]
      }),
      expect.any(String)
    )
  );
});

it('boxes the selected Word table cell', async () => {
  view.result!.inspect!.blocks = [
    {
      blockId: 'p1',
      type: 'cell',
      table: 't1',
      row: 0,
      column: 0,
      text: '表头',
      editable: true
    },
    {
      blockId: 't1',
      type: 'table',
      rows: 1,
      columns: 1,
      cells: [
        {
          row: 0,
          column: 0,
          rowSpan: 1,
          columnSpan: 1,
          children: [{ type: 'paragraph', blockId: 'p1' }]
        }
      ]
    }
  ];
  render(<OfficeDocumentEditor documentId="word" name="单元格.docx" onClose={() => {}} />);
  selectWordText(await screen.findByRole('textbox', { name: '编辑表格 1 第 1 行第 1 列' }));
  await chooseWordToolbar('专业工具栏');
  const cellSection = await screen.findByRole('region', { name: '单元格格式' });
  fireEvent.click(within(cellSection).getByRole('button', { name: '单元格边框' }));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setTableCellStyle', blockId: 'p1', border: 'box' }]
      }),
      expect.any(String)
    )
  );
});

it('frames the whole Word table from the selected cell', async () => {
  view.result!.inspect!.blocks = [
    {
      blockId: 'p1',
      type: 'cell',
      table: 't1',
      row: 0,
      column: 0,
      text: '表头',
      editable: true
    },
    {
      blockId: 't1',
      type: 'table',
      rows: 1,
      columns: 1,
      cells: [
        {
          row: 0,
          column: 0,
          rowSpan: 1,
          columnSpan: 1,
          children: [{ type: 'paragraph', blockId: 'p1' }]
        }
      ]
    }
  ];
  render(<OfficeDocumentEditor documentId="word" name="表格边框.docx" onClose={() => {}} />);
  selectWordText(await screen.findByRole('textbox', { name: '编辑表格 1 第 1 行第 1 列' }));
  await chooseWordToolbar('专业工具栏');
  await screen.findByRole('region', { name: '单元格格式' });
  await selectOption(await wordFormatControl('combobox', '表格边框'), '所有框线');
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setTableBorders', blockId: 'p1', border: 'box' }]
      }),
      expect.any(String)
    )
  );
});

it('inserts and deletes Word table rows and columns from the selected cell', async () => {
  const cell = (blockId: string, row: number, column: number) => ({
    blockId,
    type: 'cell' as const,
    table: 't1',
    row,
    column,
    text: blockId === 'p1' ? '表头' : '内容',
    editable: true
  });
  view.result!.inspect!.blocks = [
    cell('p1', 0, 0),
    cell('p2', 0, 1),
    cell('p3', 1, 0),
    cell('p4', 1, 1),
    {
      blockId: 't1',
      type: 'table',
      rows: 2,
      columns: 2,
      cells: [
        {
          row: 0,
          column: 0,
          rowSpan: 1,
          columnSpan: 1,
          children: [{ type: 'paragraph', blockId: 'p1' }]
        },
        {
          row: 0,
          column: 1,
          rowSpan: 1,
          columnSpan: 1,
          children: [{ type: 'paragraph', blockId: 'p2' }]
        },
        {
          row: 1,
          column: 0,
          rowSpan: 1,
          columnSpan: 1,
          children: [{ type: 'paragraph', blockId: 'p3' }]
        },
        {
          row: 1,
          column: 1,
          rowSpan: 1,
          columnSpan: 1,
          children: [{ type: 'paragraph', blockId: 'p4' }]
        }
      ]
    }
  ];
  render(<OfficeDocumentEditor documentId="word" name="表格.docx" onClose={() => {}} />);
  selectWordText(await screen.findByRole('textbox', { name: '编辑表格 1 第 1 行第 1 列' }));
  await chooseWordToolbar('专业工具栏');
  expect(await screen.findByText('插入或删除表格行、列')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: '下方插入行' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'insertTableRow', blockId: 'p1', atRow: 1 }]
      }),
      expect.any(String)
    )
  );

  fireEvent.click(screen.getByRole('button', { name: '右侧插入列' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'insertTableColumn', blockId: 'p1', atColumn: 1 }]
      }),
      expect.any(String)
    )
  );

  // Deleting a row that holds text asks once before discarding the cells.
  const cellSection = screen.getByRole('region', { name: '单元格格式' });
  fireEvent.click(within(cellSection).getByRole('button', { name: '删除本行' }));
  const confirm = await within(cellSection).findByRole('status');
  // Both cells in row 0 hold text, so the confirmation names two.
  expect(confirm.textContent).toContain('将丢弃 2 个非空单元格');
  fireEvent.click(within(confirm).getByRole('button', { name: '确认删除' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'deleteTableRow', blockId: 'p1', row: 0 }]
      }),
      expect.any(String)
    )
  );

  fireEvent.click(within(cellSection).getByRole('button', { name: '删除本列' }));
  const confirmColumn = await within(cellSection).findByRole('status');
  fireEvent.click(within(confirmColumn).getByRole('button', { name: '确认删除' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'deleteTableColumn', blockId: 'p1', column: 0 }]
      }),
      expect.any(String)
    )
  );
});

it('sets a Word table row height and its rule from the row properties', async () => {
  view.result!.inspect!.blocks = [
    {
      blockId: 'p1',
      type: 'cell',
      table: 't1',
      row: 0,
      column: 0,
      text: '表头',
      editable: true
    },
    {
      blockId: 't1',
      type: 'table',
      rows: 1,
      columns: 1,
      cells: [
        {
          row: 0,
          column: 0,
          rowSpan: 1,
          columnSpan: 1,
          children: [{ type: 'paragraph', blockId: 'p1' }]
        }
      ]
    }
  ];
  render(<OfficeDocumentEditor documentId="word" name="行高.docx" onClose={() => {}} />);
  selectWordText(await screen.findByRole('textbox', { name: '编辑表格 1 第 1 行第 1 列' }));
  await chooseWordToolbar('专业工具栏');
  expect(await screen.findByText('应用于所在行')).toBeTruthy();
  await selectOption(await wordFormatControl('combobox', '行高'), '36 磅');
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          { type: 'setTableRowStyle', blockId: 'p1', rowHeightPt: 36, heightRule: 'atLeast' }
        ]
      }),
      expect.any(String)
    )
  );
});

it('resizes a Word table grid column from the selected cell', async () => {
  view.result!.inspect!.blocks = [
    {
      blockId: 'p1',
      type: 'cell',
      table: 't1',
      row: 0,
      column: 0,
      text: '表头',
      editable: true
    },
    {
      blockId: 't1',
      type: 'table',
      rows: 1,
      columns: 2,
      gridWidthsPt: [72, 72],
      cells: [
        {
          row: 0,
          column: 0,
          rowSpan: 1,
          columnSpan: 1,
          children: [{ type: 'paragraph', blockId: 'p1' }]
        }
      ]
    }
  ];
  render(<OfficeDocumentEditor documentId="word" name="列宽.docx" onClose={() => {}} />);
  selectWordText(await screen.findByRole('textbox', { name: '编辑表格 1 第 1 行第 1 列' }));
  await chooseWordToolbar('专业工具栏');
  await selectOption(await wordFormatControl('combobox', '列宽'), '120 磅');
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setTableColumnWidth', blockId: 'p1', column: 0, widthPt: 120 }]
      }),
      expect.any(String)
    )
  );
});

it('deletes a whole Word table after a one-time confirmation', async () => {
  view.result!.inspect!.blocks = [
    {
      blockId: 'p1',
      type: 'cell',
      table: 't1',
      row: 0,
      column: 0,
      text: '表头',
      editable: true
    },
    {
      blockId: 't1',
      type: 'table',
      rows: 1,
      columns: 1,
      cells: [
        {
          row: 0,
          column: 0,
          rowSpan: 1,
          columnSpan: 1,
          children: [{ type: 'paragraph', blockId: 'p1' }]
        }
      ]
    }
  ];
  render(<OfficeDocumentEditor documentId="word" name="删除表格.docx" onClose={() => {}} />);
  selectWordText(await screen.findByRole('textbox', { name: '编辑表格 1 第 1 行第 1 列' }));
  await chooseWordToolbar('专业工具栏');
  const cellSection = await screen.findByRole('region', { name: '单元格格式' });
  fireEvent.click(within(cellSection).getByRole('button', { name: '删除表格' }));
  const confirm = await within(cellSection).findByRole('status');
  fireEvent.click(within(confirm).getByRole('button', { name: '确认删除表格' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'deleteTable', blockId: 'p1' }]
      }),
      expect.any(String)
    )
  );
});

it('splits a Word table before the selected row and disables it on the first row', async () => {
  view.result!.inspect!.blocks = [
    {
      blockId: 'p1',
      type: 'cell',
      table: 't1',
      row: 0,
      column: 0,
      text: '表头',
      editable: true
    },
    {
      blockId: 'p2',
      type: 'cell',
      table: 't1',
      row: 1,
      column: 0,
      text: '正文',
      editable: true
    },
    {
      blockId: 't1',
      type: 'table',
      rows: 2,
      columns: 1,
      cells: [
        {
          row: 0,
          column: 0,
          rowSpan: 1,
          columnSpan: 1,
          children: [{ type: 'paragraph', blockId: 'p1' }]
        },
        {
          row: 1,
          column: 0,
          rowSpan: 1,
          columnSpan: 1,
          children: [{ type: 'paragraph', blockId: 'p2' }]
        }
      ]
    }
  ];
  render(<OfficeDocumentEditor documentId="word" name="拆分.docx" onClose={() => {}} />);
  // The first row has nothing above it, so the split button stays disabled.
  selectWordText(await screen.findByRole('textbox', { name: '编辑表格 1 第 1 行第 1 列' }));
  await chooseWordToolbar('专业工具栏');
  const firstRowSection = await screen.findByRole('region', { name: '单元格格式' });
  expect(
    (within(firstRowSection).getByRole('button', { name: '拆分表格' }) as HTMLButtonElement)
      .disabled
  ).toBe(true);
  // The second row is a valid split point.
  selectWordText(await screen.findByRole('textbox', { name: '编辑表格 1 第 2 行第 1 列' }));
  const cellSection = screen.getByRole('region', { name: '单元格格式' });
  fireEvent.click(within(cellSection).getByRole('button', { name: '拆分表格' }));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'splitTable', blockId: 'p2' }]
      }),
      expect.any(String)
    )
  );
});

it('applies a declared Word table style to the selected table', async () => {
  view.result!.inspect!.blocks = [
    {
      blockId: 'p1',
      type: 'cell',
      table: 't1',
      row: 0,
      column: 0,
      text: '表头',
      editable: true
    },
    {
      blockId: 't1',
      type: 'table',
      rows: 1,
      columns: 1,
      cells: [
        {
          row: 0,
          column: 0,
          rowSpan: 1,
          columnSpan: 1,
          children: [{ type: 'paragraph', blockId: 'p1' }]
        }
      ]
    }
  ];
  view.result!.inspect!.tableStyles = [
    { styleId: 'ThemeTable', name: 'Theme Table' },
    { styleId: 'GridTable', name: 'Grid Table' }
  ];
  render(<OfficeDocumentEditor documentId="word" name="样式.docx" onClose={() => {}} />);
  selectWordText(await screen.findByRole('textbox', { name: '编辑表格 1 第 1 行第 1 列' }));
  await chooseWordToolbar('专业工具栏');
  const cellSection = await screen.findByRole('region', { name: '单元格格式' });
  await selectOption(
    within(cellSection).getByRole('combobox', { name: '表格样式' }),
    'Theme Table'
  );
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setTableStyle', blockId: 'p1', styleId: 'ThemeTable' }]
      }),
      expect.any(String)
    )
  );
});

it('converts the selected Word table to text through the row properties', async () => {
  view.result!.inspect!.blocks = [
    {
      blockId: 'p1',
      type: 'cell',
      table: 't1',
      row: 0,
      column: 0,
      text: 'A1',
      editable: true
    },
    {
      blockId: 't1',
      type: 'table',
      rows: 1,
      columns: 1,
      cells: [
        {
          row: 0,
          column: 0,
          rowSpan: 1,
          columnSpan: 1,
          children: [{ type: 'paragraph', blockId: 'p1' }]
        }
      ]
    }
  ];
  render(<OfficeDocumentEditor documentId="word" name="转文本.docx" onClose={() => {}} />);
  selectWordText(await screen.findByRole('textbox', { name: '编辑表格 1 第 1 行第 1 列' }));
  await chooseWordToolbar('专业工具栏');
  const cellSection = await screen.findByRole('region', { name: '单元格格式' });
  fireEvent.click(within(cellSection).getByRole('button', { name: '表格转换成文本' }));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'convertTableToText', blockId: 'p1', separator: 'tab' }]
      }),
      expect.any(String)
    )
  );
});

it('distributes Word table columns evenly from the cell format section', async () => {
  view.result!.inspect!.blocks = [
    {
      blockId: 'p1',
      type: 'cell',
      table: 't1',
      row: 0,
      column: 0,
      text: 'A',
      editable: true
    },
    {
      blockId: 't1',
      type: 'table',
      rows: 1,
      columns: 2,
      cells: [
        {
          row: 0,
          column: 0,
          rowSpan: 1,
          columnSpan: 1,
          children: [{ type: 'paragraph', blockId: 'p1' }]
        }
      ]
    }
  ];
  render(<OfficeDocumentEditor documentId="word" name="列宽.docx" onClose={() => {}} />);
  selectWordText(await screen.findByRole('textbox', { name: '编辑表格 1 第 1 行第 1 列' }));
  await chooseWordToolbar('专业工具栏');
  const cellSection = await screen.findByRole('region', { name: '单元格格式' });
  fireEvent.click(within(cellSection).getByRole('button', { name: '平均分布列宽' }));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'distributeTableColumns', blockId: 'p1' }]
      }),
      expect.any(String)
    )
  );
});

it('fits Word to its available width and keeps manual zoom and drafts stable across resize', async () => {
  let width = 430;
  let resize = () => {};
  const clientWidth = vi
    .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
    .mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('office-word-pages') ? width : 0;
    });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private callback: () => void) {}
      observe(target: Element) {
        if (target.classList.contains('office-word-pages')) {
          const prior = resize;
          resize = () => {
            prior();
            this.callback();
          };
        }
      }
      unobserve() {}
      disconnect() {}
    }
  );
  try {
    const rendered = render(
      <OfficeDocumentEditor documentId="word" name="发布说明.docx" onClose={() => {}} />
    );
    const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
    expect(screen.queryByRole('navigation', { name: '文档大纲' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '大纲' }));
    expect(screen.getByRole('navigation', { name: '文档大纲' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '大纲' }));
    const pages = rendered.container.querySelector<HTMLElement>('.office-word-pages')!;
    pages.style.paddingInline = '16px';
    pages.style.paddingLeft = '16px';
    pages.style.paddingRight = '16px';
    act(() => resize());
    const zoom = screen.getByRole('combobox', { name: '文档缩放' }) as HTMLSelectElement;
    expect(selectedOption(zoom)).toBe('适应宽度');
    expect(pages.style.getPropertyValue('--office-document-zoom')).toBe('0.5');
    fireEvent.click(screen.getByRole('checkbox', { name: '自动保存' }));
    fireEvent.focus(editor);
    editor.textContent = '尚未保存的正文';
    fireEvent.input(editor);
    await selectOption(zoom, '125%');
    expect(selectedOption(zoom)).toBe('125%');
    expect(pages.style.getPropertyValue('--office-document-zoom')).toBe('');
    expect(
      rendered.container
        .querySelector<HTMLElement>('.office-document-editor')
        ?.style.getPropertyValue('--office-document-zoom')
    ).toBe('1.25');
    width = 830;
    act(() => resize());
    expect(selectedOption(zoom)).toBe('125%');
    expect(editor.textContent).toBe('尚未保存的正文');
    await selectOption(zoom, '适应宽度');
    expect(pages.style.getPropertyValue('--office-document-zoom')).toBe('1');
    width = 0;
    act(() => resize());
    expect(pages.style.getPropertyValue('--office-document-zoom')).toBe('1');
    width = 430;
    act(() => resize());
    expect(pages.style.getPropertyValue('--office-document-zoom')).toBe('0.5');
    expect(screen.getByRole('textbox', { name: '编辑第 1 段' })).toBe(editor);
    expect(editor.textContent).toBe('尚未保存的正文');
    expect(vi.mocked(invokeOffice).mock.calls.every(([operation]) => operation === 'inspect')).toBe(
      true
    );
  } finally {
    cleanup();
    clientWidth.mockRestore();
    vi.unstubAllGlobals();
  }
});

it('starts another Word document in fit mode while preserving manual zoom through same-document refresh', async () => {
  const rendered = render(
    <OfficeDocumentEditor documentId="word" name="发布说明.docx" onClose={() => {}} />
  );
  await screen.findByRole('textbox', { name: '编辑第 1 段' });
  await selectOption(screen.getByRole('combobox', { name: '文档缩放' }), '125%');
  view = { ...view, version: 2, digest: 'word-2' };
  fireEvent.click(screen.getByRole('button', { name: '刷新文档' }));
  await waitFor(() =>
    expect(screen.getByRole('button', { name: '查看保存记录' }).getAttribute('title')).toContain(
      '#2'
    )
  );
  expect(selectedOption(screen.getByRole('combobox', { name: '文档缩放' }))).toBe('125%');
  view = {
    ...view,
    documentId: 'another-word',
    result: {
      inspect: {
        kind: 'docx',
        blocks: [{ blockId: 'p2', type: 'paragraph', text: '另一份文档', editable: true }]
      }
    }
  };
  rendered.rerender(
    <OfficeDocumentEditor documentId="another-word" name="另一份.docx" onClose={() => {}} />
  );
  await screen.findByRole('textbox', { name: '编辑第 1 段' });
  expect(selectedOption(screen.getByRole('combobox', { name: '文档缩放' }))).toBe('适应宽度');
});

it('compares saved versions without replacing the editable document and returns focus on close', async () => {
  view = { ...view, version: 3, digest: '3'.repeat(64) };
  vi.mocked(invokeOffice).mockImplementation(async (_operation, input) =>
    input.targetVersion
      ? {
          ...view,
          version: Number(input.targetVersion),
          digest: String(input.targetVersion).repeat(64),
          result: {
            inspect: {
              kind: 'docx',
              blocks: [
                { blockId: 'p1', type: 'paragraph', text: `保存内容 v${input.targetVersion}` }
              ]
            }
          }
        }
      : view
  );
  render(<OfficeDocumentEditor documentId="word" name="发布说明.docx" onClose={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  expect(screen.queryByRole('region', { name: '文档保存记录对比' })).toBeNull();
  const versions = screen.getByRole('button', { name: '查看保存记录' });
  fireEvent.click(versions);
  expect(await screen.findByText('保存记录 #2 → #3')).toBeTruthy();
  expect(screen.getByRole('textbox', { name: '编辑第 1 段' })).toBe(editor);
  expect(editor.textContent).toBe('正文');
  expect(versions.getAttribute('title')).toContain('#3');
  fireEvent.keyDown(screen.getByRole('spinbutton', { name: '较早记录' }), { key: 'Escape' });
  expect(screen.queryByRole('region', { name: '文档保存记录对比' })).toBeNull();
  expect(document.activeElement).toBe(versions);
  expect(screen.getByRole('textbox', { name: '编辑第 1 段' })).toBe(editor);
  expect(vi.mocked(invokeOffice).mock.calls.every(([operation]) => operation === 'inspect')).toBe(
    true
  );
});

it('merges sheet formula and range controls into the document statusbar', async () => {
  const sheet = {
    sheetId: 's1',
    name: '数据',
    rowCount: 1,
    columnCount: 1,
    cells: [],
    window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 }
  };
  view = { ...view, format: 'xlsx', result: { inspect: { kind: 'xlsx', sheets: [sheet] } } };
  const rendered = render(
    <OfficeDocumentEditor documentId="word" name="工作表.xlsx" onClose={() => {}} />
  );
  await screen.findByRole('textbox', { name: '跳转到单元格' });
  const editor = rendered.container.querySelector<HTMLElement>('.office-grid-editor')!;
  const status = screen.getByRole('contentinfo', { name: '文档状态栏' });
  const row = status.querySelector('.office-document-statusbar-row')!;
  expect(row.querySelector('.office-sheet-status-formula-slot .office-formula-bar')).not.toBeNull();
  expect(row.querySelector('.office-grid-pages')).toBeNull();
  expect(editor.querySelector('.office-formula-bar')).toBeNull();
  expect(editor.querySelector('.office-grid-pages')).toBeNull();
  const navigation = row.querySelector('.office-sheet-status-navigation-slot')!;
  expect(navigation.nextElementSibling?.className).toBe('office-sheet-status-tabs-slot');
  expect(navigation.nextElementSibling?.querySelector('[role="tablist"]')).not.toBeNull();
  expect(editor.querySelector('.office-sheet-tabs')).toBeNull();
  expect(screen.queryByRole('button', { name: '下一段' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '导航' }));
  expect(
    document.querySelector('.office-sheet-range-navigation .office-grid-pages')
  ).not.toBeNull();
  expect(
    (await screen.findByRole('button', { name: '上一段' })) as HTMLButtonElement
  ).toHaveProperty('disabled', true);
  expect(screen.getByRole('button', { name: '前一组列' })).toHaveProperty('disabled', true);
  fireEvent.click(screen.getByRole('button', { name: '下一段' }));
  await waitFor(() =>
    expect(screen.getByRole('textbox', { name: '跳转到单元格' })).toHaveProperty('value', 'A51')
  );
  fireEvent.keyDown(screen.getByRole('button', { name: '下一段' }), { key: 'Escape' });
  await waitFor(() =>
    expect(screen.getByRole('button', { name: '导航' }).getAttribute('aria-expanded')).toBe('false')
  );
  expect(document.activeElement).toBe(screen.getByRole('button', { name: '导航' }));
});

it('opens the newly added worksheet and resets the cell address', async () => {
  const sheet = {
    sheetId: 's1',
    name: '数据',
    rowCount: 1,
    columnCount: 1,
    cells: [],
    window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 }
  };
  view = { ...view, format: 'xlsx', result: { inspect: { kind: 'xlsx', sheets: [sheet] } } };
  vi.mocked(invokeOffice).mockImplementation(async (operation) => {
    if (operation === 'transact')
      view = {
        ...view,
        version: 2,
        digest: 'added',
        result: {
          inspect: { kind: 'xlsx', sheets: [sheet, { ...sheet, sheetId: 's2', name: 'Sheet2' }] }
        }
      };
    return view;
  });
  render(<OfficeDocumentEditor documentId="word" name="工作表.xlsx" onClose={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: '添加工作表' }));
  await waitFor(() =>
    expect(screen.getByRole('tab', { name: 'Sheet2' }).getAttribute('aria-selected')).toBe('true')
  );
  expect((screen.getByRole('textbox', { name: '跳转到单元格' }) as HTMLInputElement).value).toBe(
    'A1'
  );
});

it('moves a worksheet one tab at a time from the tab context menu', async () => {
  const sheets = ['数据', '汇总', '明细'].map((name, index) => ({
    sheetId: `s${index + 1}`,
    name,
    rowCount: 1,
    columnCount: 1,
    cells: [],
    window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 }
  }));
  view = { ...view, format: 'xlsx', result: { inspect: { kind: 'xlsx', sheets } } };
  vi.mocked(fetchOfficeCapabilities).mockResolvedValue({
    formatCapabilities: [{ format: 'xlsx', commands: ['moveSheet'] }]
  } as Awaited<ReturnType<typeof fetchOfficeCapabilities>>);
  const transacted: unknown[] = [];
  vi.mocked(invokeOffice).mockImplementation(async (operation, input) => {
    if (operation === 'transact') {
      const commands = (input as { commands: Array<Record<string, unknown>> }).commands;
      transacted.push(commands);
      // Mirror the engine: only tab order changes, ids and cells stay.
      const order = [...sheets];
      for (const command of commands) {
        const from = order.findIndex((sheet) => sheet.sheetId === command['sheetId']);
        const [moving] = order.splice(from, 1);
        order.splice(Number(command['toIndex']), 0, moving!);
      }
      view = {
        ...view,
        version: 2,
        digest: 'moved',
        result: { inspect: { kind: 'xlsx', sheets: order } }
      };
    }
    return view;
  });
  render(<OfficeDocumentEditor documentId="word" name="工作表.xlsx" onClose={() => {}} />);
  fireEvent.contextMenu(await screen.findByRole('tab', { name: '汇总' }));
  let menu = await screen.findByRole('menu');
  fireEvent.click(within(menu).getByText('左移工作表'));
  await waitFor(() =>
    expect(
      screen
        .getAllByRole('tab')
        .map((tab) => tab.textContent)
        .slice(0, 3)
    ).toEqual(['汇总', '数据', '明细'])
  );
  expect(transacted).toEqual([[{ type: 'moveSheet', sheetId: 's2', toIndex: 0 }]]);
  fireEvent.contextMenu(screen.getByRole('tab', { name: '汇总' }));
  menu = await screen.findByRole('menu');
  fireEvent.click(within(menu).getByText('右移工作表'));
  await waitFor(() =>
    expect(
      screen
        .getAllByRole('tab')
        .map((tab) => tab.textContent)
        .slice(0, 3)
    ).toEqual(['数据', '汇总', '明细'])
  );
  expect(transacted.at(-1)).toEqual([{ type: 'moveSheet', sheetId: 's2', toIndex: 1 }]);
});

it('disables tab moves at the ends and hides them without the engine command', async () => {
  const sheets = ['数据', '汇总'].map((name, index) => ({
    sheetId: `s${index + 1}`,
    name,
    rowCount: 1,
    columnCount: 1,
    cells: [],
    window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 }
  }));
  view = { ...view, format: 'xlsx', result: { inspect: { kind: 'xlsx', sheets } } };
  vi.mocked(fetchOfficeCapabilities).mockResolvedValue({
    formatCapabilities: [{ format: 'xlsx', commands: ['moveSheet'] }]
  } as Awaited<ReturnType<typeof fetchOfficeCapabilities>>);
  render(<OfficeDocumentEditor documentId="word" name="工作表.xlsx" onClose={() => {}} />);
  // The first tab cannot move left but can move right.
  fireEvent.contextMenu(await screen.findByRole('tab', { name: '数据' }));
  const menu = await screen.findByRole('menu');
  const disabled = (label: string) =>
    within(menu).getByText(label).closest('li')?.getAttribute('aria-disabled');
  expect(disabled('左移工作表')).toBe('true');
  expect(disabled('右移工作表')).not.toBe('true');
});

function mockTabColorSheets() {
  const sheet = {
    sheetId: 's1',
    name: '数据',
    rowCount: 1,
    columnCount: 1,
    cells: [],
    window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 }
  };
  view = { ...view, format: 'xlsx', result: { inspect: { kind: 'xlsx', sheets: [sheet] } } };
  vi.mocked(fetchOfficeCapabilities).mockResolvedValue({
    formatCapabilities: [{ format: 'xlsx', commands: ['setSheetTabColor'] }]
  } as Awaited<ReturnType<typeof fetchOfficeCapabilities>>);
  const transacted: unknown[] = [];
  vi.mocked(invokeOffice).mockImplementation(async (operation, input) => {
    if (operation === 'transact') {
      const commands = (input as { commands: Array<Record<string, unknown>> }).commands;
      transacted.push(commands);
      const color = commands[0]?.['color'];
      view = {
        ...view,
        version: 2,
        digest: 'colored',
        result: {
          inspect: {
            kind: 'xlsx',
            sheets: [color ? { ...sheet, tabColor: String(color), tabColored: true } : { ...sheet }]
          }
        }
      };
    }
    return view;
  });
  return transacted;
}

async function openTabColorMenu() {
  fireEvent.contextMenu(await screen.findByRole('tab', { name: '数据' }, { timeout: 10_000 }));
  const menu = await screen.findByRole('menu', {}, { timeout: 10_000 });
  fireEvent.mouseEnter(within(menu).getByText('标签颜色'));
  return screen.findByText('红色', {}, { timeout: 10_000 });
}

it('colors a worksheet tab from the context menu and ignores re-picking it', async () => {
  const transacted = mockTabColorSheets();
  render(<OfficeDocumentEditor documentId="word" name="工作表.xlsx" onClose={() => {}} />);

  // A fresh tab offers no clear entry; picking a color writes it.
  await openTabColorMenu();
  expect(screen.getByText('无颜色').closest('li')?.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(screen.getByText('红色'));
  await waitFor(() =>
    expect(transacted).toEqual([[{ type: 'setSheetTabColor', sheetId: 's1', color: '#DE3C36' }]])
  );
  const tab = screen.getByRole('tab', { name: '数据' });
  expect(tab.closest('.office-sheet-status-tabs-slot')).not.toBeNull();
  expect(tab.closest('.office-grid-editor')).toBeNull();
  await waitFor(() =>
    expect(
      tab.querySelector<HTMLElement>('.office-sheet-tab-indicator')?.style.backgroundColor
    ).toBe('rgb(222, 60, 54)')
  );
});

it('colors a worksheet tab when structured content makes cells read-only', async () => {
  const transacted = mockTabColorSheets();
  const inspect = view.result!.inspect!;
  view = {
    ...view,
    result: {
      inspect: {
        ...inspect,
        editable: false,
        sheetStructureEditable: false,
        sheetStructureConstraint: 'external_or_structured_references',
        sheets: inspect.sheets!.map((sheet) => ({ ...sheet, editable: false }))
      }
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="工作表.xlsx" onClose={() => {}} />);
  await openTabColorMenu();
  fireEvent.click(screen.getByText('红色'));
  await waitFor(() =>
    expect(transacted).toEqual([[{ type: 'setSheetTabColor', sheetId: 's1', color: '#DE3C36' }]])
  );
});

it('disables worksheet tab coloring when the workbook is protected', async () => {
  const transacted = mockTabColorSheets();
  view = {
    ...view,
    result: {
      inspect: {
        ...view.result!.inspect!,
        editable: false,
        sheetStructureEditable: false,
        sheetStructureConstraint: 'protected_workbook'
      }
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="工作表.xlsx" onClose={() => {}} />);
  fireEvent.contextMenu(await screen.findByRole('tab', { name: '数据' }));
  const menu = await screen.findByRole('menu');
  expect(
    within(menu).getByText('标签颜色').closest('[role="menuitem"]')?.getAttribute('aria-disabled')
  ).toBe('true');
  expect(transacted).toEqual([]);
});

it('states why a blocked worksheet cannot be deleted and keeps the plain tab deletable', async () => {
  const transacted: unknown[] = [];
  const sheets = [
    { sheetId: 's1', name: '数据', rowCount: 1, columnCount: 1, cells: [] },
    {
      sheetId: 's2',
      name: '汇总',
      rowCount: 1,
      columnCount: 1,
      cells: [],
      deleteBlocked: true,
      deleteReason: '该工作表拥有图表、表格或批注等对象，暂不支持随删除清理'
    }
  ];
  view = {
    ...view,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheetStructureEditable: false,
        sheetStructureReason: '当前文件受保护或含图表、透视表、外部链接，不能安全复制工作表',
        sheets
      }
    }
  };
  vi.mocked(fetchOfficeCapabilities).mockResolvedValue({
    formatCapabilities: [
      { format: 'xlsx', commands: ['renameSheet', 'deleteSheet', 'duplicateSheet'] }
    ]
  } as Awaited<ReturnType<typeof fetchOfficeCapabilities>>);
  vi.mocked(invokeOffice).mockImplementation(async (operation, input) => {
    if (operation === 'transact') transacted.push((input as { commands: unknown[] }).commands);
    return view;
  });

  // The tab that owns the objects states its own blocker instead of the
  // workbook-level duplicate reason.
  const blocked = render(
    <OfficeDocumentEditor documentId="word" name="台账.xlsx" onClose={() => {}} />
  );
  fireEvent.contextMenu(await screen.findByRole('tab', { name: '汇总' }));
  const blockedItem = await screen.findByRole('menuitem', { name: '删除工作表' });
  expect(blockedItem.getAttribute('aria-disabled')).toBe('true');
  expect(blockedItem.getAttribute('title')).toBe(sheets[1]!.deleteReason);
  const duplicateItem = screen.getByRole('menuitem', { name: '复制工作表' });
  expect(duplicateItem.getAttribute('aria-disabled')).toBe('true');
  expect(duplicateItem.getAttribute('title')).toBe(
    '当前文件受保护或含图表、透视表、外部链接，不能安全复制工作表'
  );
  blocked.unmount();

  // The plain tab deletes even though the workbook still carries charts,
  // tables and pivots that belong to other sheets.
  render(<OfficeDocumentEditor documentId="word" name="台账.xlsx" onClose={() => {}} />);
  fireEvent.contextMenu(await screen.findByRole('tab', { name: '数据' }));
  const openItem = await screen.findByRole('menuitem', { name: '删除工作表' });
  expect(openItem.getAttribute('aria-disabled')).not.toBe('true');
  expect(openItem.getAttribute('title') ?? '').toBe('');
  fireEvent.click(openItem);
  await waitFor(() => expect(transacted).toEqual([[{ type: 'deleteSheet', sheetId: 's1' }]]));
});

it('clears a colored worksheet tab and marks the active color', async () => {
  const transacted = mockTabColorSheets();
  // Start from an already colored tab, as if loaded from the document.
  view = {
    ...view,
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '数据',
            rowCount: 1,
            columnCount: 1,
            cells: [],
            tabColor: '#DE3C36',
            tabColored: true,
            window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 }
          }
        ]
      }
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="工作表.xlsx" onClose={() => {}} />);
  await openTabColorMenu();
  // The current color is marked, and clearing it is now offered.
  expect(screen.getByText('无颜色').closest('li')?.getAttribute('aria-disabled')).not.toBe('true');
  fireEvent.click(screen.getByText('无颜色'));
  await waitFor(() =>
    expect(transacted.at(-1)).toEqual([{ type: 'setSheetTabColor', sheetId: 's1' }])
  );
});

it('references a bounded Excel selection as one range, including cells outside the visible window', async () => {
  view = {
    ...view,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '数据',
            rowCount: 200,
            columnCount: 30,
            cells: [],
            window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 }
          }
        ]
      }
    }
  };
  vi.mocked(invokeOffice).mockImplementation(async (_operation, input) => {
    const target = input.target as
      | {
          sheetId: string;
          rowStart: number;
          columnStart: number;
          rowCount: number;
          columnCount: number;
        }
      | undefined;
    if (!target) return view;
    return {
      ...view,
      result: {
        inspect: {
          ...view.result!.inspect,
          sheets: view.result!.inspect!.sheets!.map((sheet) =>
            sheet.sheetId === target.sheetId ? { ...sheet, window: target } : sheet
          )
        }
      }
    };
  });
  const onRequestAgentEdits = vi.fn<(selections: OfficeSelection[]) => void>();
  render(
    <OfficeDocumentEditor
      documentId="word"
      name="数据.xlsx"
      onClose={() => {}}
      onRequestAgentEdits={onRequestAgentEdits}
    />
  );
  const selection = await screen.findByRole('textbox', { name: '跳转到单元格' });
  fireEvent.change(selection, { target: { value: 'A1:B2' } });
  fireEvent.submit(selection.closest('form')!);
  fireEvent.click(screen.getByRole('button', { name: '引用选中单元格' }));
  await waitFor(() =>
    expect(onRequestAgentEdits.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({ sheetId: 's1', range: 'A1:B2', version: 1, digest: 'word-1' })
    ])
  );
  expect(
    onRequestAgentEdits.mock.calls[0]?.[0].every(
      (item) => item.sheetId === 's1' && item.version === 1 && item.digest === 'word-1'
    )
  ).toBe(true);
  fireEvent.change(selection, { target: { value: 'AA100:AB101' } });
  fireEvent.submit(selection.closest('form')!);
  fireEvent.click(await screen.findByRole('button', { name: '引用选中单元格' }));
  await waitFor(() =>
    expect(onRequestAgentEdits.mock.calls[1]?.[0]).toEqual([
      expect.objectContaining({ sheetId: 's1', range: 'AA100:AB101', version: 1, digest: 'word-1' })
    ])
  );
  fireEvent.change(selection, { target: { value: 'A1:E4' } });
  fireEvent.submit(selection.closest('form')!);
  fireEvent.click(await screen.findByRole('button', { name: '引用选中单元格' }));
  await waitFor(() =>
    expect(onRequestAgentEdits.mock.calls[2]?.[0]).toEqual([
      expect.objectContaining({ sheetId: 's1', range: 'A1:E4', version: 1, digest: 'word-1' })
    ])
  );
  expect(screen.getByRole('button', { name: '引用选中单元格' }).getAttribute('title')).toContain(
    '20 格'
  );
  fireEvent.change(selection, { target: { value: 'A1:A5001' } });
  fireEvent.submit(selection.closest('form')!);
  fireEvent.click(screen.getByRole('button', { name: '引用选中单元格' }));
  await waitFor(() =>
    expect(onRequestAgentEdits.mock.calls[3]?.[0]).toEqual([
      expect.objectContaining({ sheetId: 's1', range: 'A1:A5001', version: 1, digest: 'word-1' })
    ])
  );
  expect(
    within(screen.getByRole('toolbar', { name: '选区编辑' })).getByRole('button', { name: '撤销' })
  ).toBeTruthy();
  fireEvent.change(selection, { target: { value: 'B3' } });
  fireEvent.submit(selection.closest('form')!);
  fireEvent.click(screen.getByRole('button', { name: '引用选中单元格' }));
  await waitFor(() =>
    expect(onRequestAgentEdits.mock.calls[4]?.[0]).toEqual([
      expect.objectContaining({ sheetId: 's1', cell: 'B3', version: 1, digest: 'word-1' })
    ])
  );
  expect(onRequestAgentEdits).toHaveBeenCalledTimes(5);
});

// These multi-step 1,000-cell jsdom checks take 5–6 seconds even in isolation.
it('loads a distant cell with the same baseline and preserves drafts across windows', async () => {
  view = {
    ...view,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        partial: true,
        sheets: [
          {
            sheetId: 's31',
            name: '末表',
            rowCount: 1,
            columnCount: 1,
            window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 },
            cells: [{ cell: 'A1', value: '首格' }]
          }
        ]
      }
    }
  };
  vi.mocked(invokeOffice).mockImplementation(async (operation, input) => {
    if (operation === 'inspect' && input.target) {
      const target = input.target as { rowStart: number; columnStart: number };
      return {
        ...view,
        result: {
          inspect: {
            ...view.result!.inspect,
            sheets: [
              {
                ...view.result!.inspect!.sheets![0],
                window: { ...target, rowCount: 50, columnCount: 20 },
                cells: [{ cell: 'AZ1200', value: '远端原文', rawValue: '远端原文' }]
              }
            ]
          }
        }
      };
    }
    return view;
  });
  render(<OfficeDocumentEditor documentId="word" name="长表.xlsx" onClose={() => {}} />);
  const firstCell = await screen.findByRole('textbox', { name: '末表 A1' });
  fireEvent.click(screen.getByRole('checkbox', { name: '自动保存' }));
  fireEvent.change(firstCell, {
    target: { value: '首格草稿' }
  });
  const address = screen.getByRole('textbox', { name: '跳转到单元格' });
  fireEvent.change(address, { target: { value: 'AZ1200' } });
  fireEvent.submit(address.closest('form')!);
  const far = await screen.findByRole('textbox', { name: '末表 AZ1200' });
  await waitFor(() => expect((far as HTMLInputElement).value).toBe('远端原文'));
  expect(invokeOffice).toHaveBeenCalledWith(
    'inspect',
    {
      documentId: 'word',
      target: { sheetId: 's31', rowStart: 1151, columnStart: 41, rowCount: 50, columnCount: 20 }
    },
    undefined,
    expect.any(AbortSignal)
  );
  fireEvent.change(far, { target: { value: '远端草稿' } });
  fireEvent.change(address, { target: { value: 'A1' } });
  fireEvent.submit(address.closest('form')!);
  expect((screen.getByRole('textbox', { name: '末表 A1' }) as HTMLInputElement).value).toBe(
    '首格草稿'
  );
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          { type: 'setTableCell', sheetId: 's31', cell: 'A1', value: '首格草稿' },
          { type: 'setTableCell', sheetId: 's31', cell: 'AZ1200', value: '远端草稿' }
        ]
      }),
      expect.any(String)
    )
  );
}, 60_000);

it('preserves paragraph format order and keeps the same paragraph selected after saving', async () => {
  render(<OfficeDocumentEditor documentId="word" name="原件.docx" onClose={() => {}} />);
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  await selectOption(screen.getByRole('combobox', { name: '段落样式' }), '标题 1');
  // Complete formatting is available after explicitly expanding the toolbar.
  await chooseWordToolbar('专业工具栏');
  await screen.findByRole('button', { name: '加粗' });
  const paragraph = screen.getByRole('textbox', { name: '编辑第 1 段' });
  restoreWordRange(paragraph, { start: 0, count: 2 });
  fireEvent.mouseUp(paragraph);
  fireEvent.click(await wordFormatControl('button', '加粗'));
  await selectOption(await wordFormatControl('combobox', '段落对齐'), '居中');
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          { type: 'setParagraphStyle', blockId: 'p1', style: 'Heading1' },
          { type: 'setRunStyle', blockId: 'p1', start: 0, count: 2, bold: true },
          { type: 'setParagraphStyle', blockId: 'p1', align: 'center' }
        ]
      }),
      expect.any(String)
    )
  );
  await waitFor(() =>
    expect(screen.getByRole('combobox', { name: '段落样式' }).hasAttribute('disabled')).toBe(false)
  );
  // deleteParagraph is wired now: the paragraph-scoped button stays available
  // after a save instead of being a dead placeholder.
  expect(screen.getByRole('button', { name: '删除段落' })).toBeTruthy();
});

it('deletes the selected paragraph through the deleteParagraph command', async () => {
  render(<OfficeDocumentEditor documentId="word" name="原件.docx" onClose={() => {}} />);
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  await chooseWordToolbar('专业工具栏');
  const remove = await wordFormatControl('button', '删除段落');
  expect((remove as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(remove);
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({ commands: [{ type: 'deleteParagraph', blockId: 'p1' }] }),
      expect.any(String)
    )
  );
});

it.each([{ editable: false }, { truncated: true }])(
  'disables paragraph deletion for unavailable blocks (%o)',
  async (availability) => {
    view = {
      ...view,
      result: {
        inspect: {
          kind: 'docx',
          blocks: [{ blockId: 'p1', type: 'paragraph', text: '正文', ...availability }]
        }
      }
    };
    render(<OfficeDocumentEditor documentId="word" name="只读.docx" onClose={() => {}} />);
    fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
    await chooseWordToolbar('专业工具栏');
    expect(((await wordFormatControl('button', '删除段落')) as HTMLButtonElement).disabled).toBe(
      true
    );
  }
);

it('toggles a paragraph bottom border through the 段落边框 button', async () => {
  render(<OfficeDocumentEditor documentId="word" name="边框.docx" onClose={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.focus(editor);
  restoreWordRange(editor, { start: 0, count: 0 });
  fireEvent.mouseUp(editor);
  await chooseWordToolbar('专业工具栏');
  const border = await wordFormatControl('button', '段落边框');
  fireEvent.click(border);
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setParagraphStyle', blockId: 'p1', border: 'horizontal' }]
      }),
      expect.any(String)
    )
  );
});

it('frames a paragraph on all four edges through the 段落方框 button', async () => {
  render(<OfficeDocumentEditor documentId="word" name="方框.docx" onClose={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.focus(editor);
  restoreWordRange(editor, { start: 0, count: 0 });
  fireEvent.mouseUp(editor);
  await chooseWordToolbar('专业工具栏');
  const box = await wordFormatControl('button', '段落方框');
  fireEvent.click(box);
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setParagraphStyle', blockId: 'p1', border: 'box' }]
      }),
      expect.any(String)
    )
  );
});

it('recolours a paragraph border through the 边框颜色 tool', async () => {
  render(<OfficeDocumentEditor documentId="word" name="边框色.docx" onClose={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.focus(editor);
  restoreWordRange(editor, { start: 0, count: 0 });
  fireEvent.mouseUp(editor);
  await chooseWordToolbar('专业工具栏');
  fireEvent.click(await wordFormatControl('button', '段落方框'));
  fireEvent.click(await wordFormatControl('button', '边框颜色 更多选项'));
  const palette = await screen.findByRole('listbox', { name: '边框颜色标准色' });
  fireEvent.click(within(palette).getByRole('option', { name: '#C00000' }));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          { type: 'setParagraphStyle', blockId: 'p1', border: 'box' },
          { type: 'setParagraphStyle', blockId: 'p1', border: 'box', borderColor: '#C00000' }
        ]
      }),
      expect.any(String)
    )
  );
});

it('raises a list paragraph one level through 增加缩进 and re-emits its numbering', async () => {
  view = {
    ...view,
    result: {
      inspect: {
        kind: 'docx',
        blocks: [
          {
            blockId: 'p1',
            type: 'paragraph',
            text: '列表项',
            editable: true,
            format: { numberingId: '1', listLevel: 0 }
          }
        ],
        numbering: [
          {
            numId: '1',
            levels: [
              { level: 0, format: 'decimal', text: '%1.' },
              { level: 1, format: 'decimal', text: '%2.' }
            ]
          }
        ]
      }
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="级别.docx" onClose={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.focus(editor);
  restoreWordRange(editor, { start: 0, count: 0 });
  fireEvent.mouseUp(editor);
  await chooseWordToolbar('专业工具栏');
  const increase = await wordFormatControl('button', '增加缩进');
  fireEvent.click(increase);
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setParagraphList', blockId: 'p1', format: 'decimal', level: 1 }]
      }),
      expect.any(String)
    )
  );
});

it('opens the style pane and applies a paragraph style from it', async () => {
  render(<OfficeDocumentEditor documentId="word" name="样式.docx" onClose={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.focus(editor);
  restoreWordRange(editor, { start: 0, count: 0 });
  fireEvent.mouseUp(editor);
  await chooseWordToolbar('专业工具栏');
  fireEvent.click(await screen.findByRole('button', { name: '样式窗格' }));
  const pane = await screen.findByRole('navigation', { name: '样式窗格' });
  expect(within(pane).getByText('样式')).toBeTruthy();
  fireEvent.click(within(pane).getByRole('button', { name: '标题 1' }));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setParagraphStyle', blockId: 'p1', style: 'Heading1' }]
      }),
      expect.any(String)
    )
  );
});

it('inserts a native table through the same transaction API', async () => {
  render(<OfficeDocumentEditor documentId="word" name="原件.docx" onClose={() => {}} />);
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  fireEvent.click(screen.getByRole('button', { name: '插入' }));
  await screen.findByText('表格', { exact: true });
  fireEvent.click(screen.getByText('表格', { exact: true }));
  fireEvent.change(screen.getByRole('spinbutton', { name: '插入表格行数' }), {
    target: { value: 2 }
  });
  fireEvent.change(screen.getByRole('spinbutton', { name: '插入表格列数' }), {
    target: { value: 4 }
  });
  fireEvent.click(screen.getByRole('button', { name: '插入表格' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'insertTable', rows: 2, columns: 4, afterBlockId: 'p1' }]
      }),
      expect.any(String)
    )
  );
});

it('tracks native text selection and toggles only the selected rich Word run', async () => {
  view.result!.inspect!.blocks = [
    {
      blockId: 'p1',
      type: 'paragraph',
      text: 'A😀重点结束',
      editable: true,
      format: { italic: false },
      runs: [
        { text: 'A😀', format: { italic: false } },
        { text: '重点', format: { italic: true } },
        { text: '结束', format: { italic: false } }
      ]
    }
  ];
  render(<OfficeDocumentEditor documentId="word" name="原件.docx" onClose={() => {}} />);
  const paragraph = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.focus(paragraph);
  const text = paragraph.querySelectorAll('span')[1]!.firstChild!;
  const range = document.createRange();
  range.setStart(text, 0);
  range.setEnd(text, 2);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  fireEvent(document, new Event('selectionchange'));
  // Complete formatting is available after explicitly expanding the toolbar.
  await chooseWordToolbar('专业工具栏');
  await screen.findByRole('button', { name: '斜体' });
  const italic = await wordFormatControl('button', '斜体');
  expect(italic.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(italic);
  expect(italic.getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(italic);
  expect(italic.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(italic);
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setRunStyle', blockId: 'p1', start: 2, count: 2, italic: false }]
      }),
      expect.any(String)
    )
  );
  window.getSelection()!.removeAllRanges();
});

it.each(['', '9'])(
  'edits resolved text rather than the OOXML shared-string index %j',
  async (rawValue) => {
    view = {
      ...view,
      format: 'xlsx',
      result: {
        inspect: {
          kind: 'xlsx',
          sheets: [
            {
              sheetId: 's1',
              name: '验证数据',
              rowCount: 1,
              cells: [{ cell: 'A1', value: '项目', rawValue }]
            }
          ]
        }
      }
    };
    render(<OfficeDocumentEditor documentId="word" name="数据.xlsx" onClose={() => {}} />);
    const cell = await screen.findByRole('textbox', { name: '验证数据 A1' });
    fireEvent.focus(cell);
    expect((cell as HTMLInputElement).value).toBe('项目');
    const bar = screen.getByRole('textbox', { name: '单元格值或公式' });
    expect((bar as HTMLInputElement).value).toBe('项目');
    fireEvent.change(bar, { target: { value: '项目名称' } });
    fireEvent.click(await screen.findByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(invokeOffice).toHaveBeenCalledWith(
        'transact',
        expect.objectContaining({
          commands: [{ type: 'setTableCell', sheetId: 's1', cell: 'A1', value: '项目名称' }]
        }),
        expect.any(String)
      )
    );
  }
);

it('edits calculated formulas while keeping unmounted cell styling disabled', async () => {
  view = {
    ...view,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's3',
            name: '数据',
            rowCount: 2,
            cells: [
              { cell: 'A1', value: '3', rawValue: '3' },
              {
                cell: 'B1',
                value: '6',
                formula: 'A1*2',
                calculation: 'calculated',
                format: { italic: true }
              }
            ]
          }
        ]
      }
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="台账.xlsx" onClose={() => {}} />);
  const resultCell = await screen.findByRole('textbox', { name: '数据 B1' });
  expect((resultCell as HTMLInputElement).value).toBe('6');
  fireEvent.focus(resultCell);
  expect((resultCell as HTMLInputElement).value).toBe('=A1*2');
  expect((screen.getByRole('textbox', { name: '单元格值或公式' }) as HTMLInputElement).value).toBe(
    '=A1*2'
  );
  fireEvent.change(screen.getByRole('textbox', { name: '单元格值或公式' }), {
    target: { value: '=A1*3' }
  });
  expect(screen.getByRole('button', { name: '单元格加粗' }).hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '更多表格工具' }));
  await screen.findByRole('combobox', { name: '单元格数字格式' });
  expect(screen.getByRole('combobox', { name: '单元格数字格式' }).hasAttribute('disabled')).toBe(
    true
  );
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setCellFormula', sheetId: 's3', cell: 'B1', formula: 'A1*3' }]
      }),
      expect.any(String)
    )
  );
});

it('keeps an XLSX cell editable and visible while the previous save is in flight', async () => {
  view = {
    ...view,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          { sheetId: 's1', name: '数据', rowCount: 1, cells: [{ cell: 'A1', value: '原值' }] }
        ]
      }
    }
  };
  let finishSave!: (saved: OfficeDocument) => void;
  const firstMutation = new Promise<OfficeDocument>((resolve) => {
    finishSave = resolve;
  });
  let writes = 0;
  vi.mocked(invokeOffice).mockImplementation(async (operation) => {
    if (operation === 'transact') {
      if (++writes === 1) return firstMutation;
      view = { ...view, version: 3, digest: 'word-3' };
    }
    return view;
  });
  render(<OfficeDocumentEditor documentId="word" name="台账.xlsx" onClose={() => {}} />);
  const cell = (await screen.findByRole('textbox', { name: '数据 A1' })) as HTMLInputElement;
  fireEvent.change(cell, { target: { value: '第一笔' } });
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() => expect(screen.getByRole('status').textContent).toContain('正在保存'));
  expect(cell.disabled).toBe(false);
  expect(
    (screen.getByRole('textbox', { name: '单元格值或公式' }) as HTMLInputElement).disabled
  ).toBe(false);
  fireEvent.change(cell, { target: { value: '第二笔' } });
  expect(cell.value).toBe('第二笔');
  await act(async () => {
    view = { ...view, version: 2, digest: 'word-2' };
    finishSave(view);
  });
  await waitFor(() => expect(cell.value).toBe('第二笔'));
  expect(screen.getByRole('status').textContent).toContain('等待保存');
});

it('does not present cached complex formulas as current or allow unsafe sheet renaming', async () => {
  view = {
    ...view,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheetStructureEditable: false,
        sheetStructureReason: '存在公式引用',
        sheets: [
          {
            sheetId: 's1',
            name: '数据',
            rowCount: 1,
            cells: [
              { cell: 'B1', value: '旧缓存', formula: "'其他表'!A1", calculation: 'deferred' }
            ]
          }
        ]
      }
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="台账.xlsx" onClose={() => {}} />);
  expect(
    ((await screen.findByRole('textbox', { name: '数据 B1' })) as HTMLInputElement).value
  ).toBe('待重算');
  expect(screen.getByRole('button', { name: '添加工作表' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '重命名工作表' })).toBeNull();
  expect(screen.queryByRole('button', { name: '删除工作表' })).toBeNull();
});

it('renames a worksheet from the tab menu while unrelated objects only lock delete', async () => {
  const sheetWindow = { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 };
  const deleteReason = '工作表含图表、表格或透视对象，暂不能安全删除';
  const sheets = [
    {
      sheetId: 's1',
      name: '数据',
      rowCount: 1,
      columnCount: 1,
      cells: [],
      window: sheetWindow,
      deleteBlocked: true,
      deleteReason
    },
    { sheetId: 's2', name: '汇总', rowCount: 1, columnCount: 1, cells: [], window: sheetWindow }
  ];
  const structureReason = '当前文件受保护或含图表、透视表、外部链接，不能安全删除或复制工作表';
  const inspect = (next: typeof sheets) => ({
    kind: 'xlsx' as const,
    sheetRenameEditable: true,
    sheetStructureEditable: false,
    sheetStructureReason: structureReason,
    sheetStructureConstraint: 'external_or_structured_references' as const,
    sheets: next
  });
  view = { ...view, format: 'xlsx', result: { inspect: inspect(sheets) } };
  vi.mocked(fetchOfficeCapabilities).mockResolvedValue({
    formatCapabilities: [{ format: 'xlsx', commands: ['renameSheet', 'deleteSheet'] }]
  } as Awaited<ReturnType<typeof fetchOfficeCapabilities>>);
  const transacted: unknown[] = [];
  vi.mocked(invokeOffice).mockImplementation(async (operation, input) => {
    if (operation === 'transact') {
      const commands = (input as { commands: Array<Record<string, unknown>> }).commands;
      transacted.push(commands);
      const rename = commands[0]!;
      // Mirror the engine: the name follows, ids and cells stay.
      view = {
        ...view,
        version: 2,
        digest: 'renamed',
        result: {
          inspect: inspect(
            sheets.map((sheet) =>
              sheet.sheetId === rename['sheetId']
                ? { ...sheet, name: String(rename['name']) }
                : sheet
            )
          )
        }
      };
    }
    return view;
  });
  render(<OfficeDocumentEditor documentId="word" name="台账.xlsx" onClose={() => {}} />);
  fireEvent.contextMenu(await screen.findByRole('tab', { name: '数据' }));
  const menu = await screen.findByRole('menu');
  const item = (label: string) => within(menu).getByText(label).closest('li');
  // A workbook full of charts, tables and pivots still offers a rename; only
  // delete stays locked, and it says why.
  expect(item('重命名工作表')?.getAttribute('aria-disabled')).not.toBe('true');
  expect(item('删除工作表')?.getAttribute('aria-disabled')).toBe('true');
  expect(item('删除工作表')?.closest('[title]')?.getAttribute('title')).toBe(deleteReason);

  fireEvent.click(within(menu).getByText('重命名工作表'));
  const field = (await screen.findByRole('textbox', { name: '工作表名称' })) as HTMLInputElement;
  expect(field.value).toBe('数据');
  // Both refusals keep the dialog open and the file untouched.
  fireEvent.change(field, { target: { value: '  ' } });
  fireEvent.keyDown(field, { key: 'Enter' });
  expect((await screen.findByRole('alert')).textContent).toContain('工作表名称不能为空');
  fireEvent.change(field, { target: { value: '汇总' } });
  fireEvent.keyDown(field, { key: 'Enter' });
  expect(screen.getByRole('alert').textContent).toContain('工作表名称已存在');
  expect(transacted).toEqual([]);
  // Enter submits exactly like 确定, and the refreshed tab shows the new name.
  fireEvent.change(field, { target: { value: '报表' } });
  fireEvent.keyDown(field, { key: 'Enter' });
  await waitFor(() =>
    expect(transacted).toEqual([[{ type: 'renameSheet', sheetId: 's1', name: '报表' }]])
  );
  await waitFor(() => expect(screen.getByRole('tab', { name: '报表' })).toBeTruthy());
  expect(screen.queryByRole('textbox', { name: '工作表名称' })).toBeNull();
}, 60_000);

it('announces slicer and timeline shapes a sheet delete cascaded off surviving sheets', async () => {
  const sheetWindow = { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 };
  const sheets = [
    { sheetId: 's1', name: '透视', rowCount: 1, columnCount: 1, cells: [], window: sheetWindow },
    { sheetId: 's2', name: '汇总', rowCount: 1, columnCount: 1, cells: [], window: sheetWindow }
  ];
  const inspect = (next: typeof sheets) => ({ kind: 'xlsx' as const, sheets: next });
  view = { ...view, format: 'xlsx', result: { inspect: inspect(sheets) } };
  vi.mocked(fetchOfficeCapabilities).mockResolvedValue({
    formatCapabilities: [{ format: 'xlsx', commands: ['deleteSheet'] }]
  } as Awaited<ReturnType<typeof fetchOfficeCapabilities>>);
  let deleted = false;
  vi.mocked(invokeOffice).mockImplementation(async (operation) => {
    if (operation === 'transact') {
      deleted = true;
      return {
        ...view,
        version: 2,
        digest: 'deleted',
        result: {
          ...view.result,
          sheetDeletionCascade: [{ sheet: '汇总', kind: 'slicer', name: '项目' }]
        }
      };
    }
    if (operation === 'inspect' && deleted) {
      return { ...view, version: 2, digest: 'deleted', result: { inspect: inspect([sheets[1]!]) } };
    }
    return view;
  });
  render(<OfficeDocumentEditor documentId="word" name="台账.xlsx" onClose={() => {}} />);
  fireEvent.contextMenu(await screen.findByRole('tab', { name: '透视' }));
  const menu = await screen.findByRole('menu');
  fireEvent.click(within(menu).getByText('删除工作表'));
  expect(
    await screen.findByText('已同时删除「汇总」上的切片器「项目」（其数据源透视表随工作表删除）')
  ).toBeTruthy();
});

/** A workbook whose 数据 tab is referenced by a legacy control the engine does
 * not maintain: the blocker is per sheet, so 汇总 stays renamable and delete —
 * an independent capability — stays available on both tabs. */
function mockUnsupportedRename() {
  const sheetWindow = { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 };
  const reason = '遗留 VML 控件（xl/drawings/vmlDrawing1.vml）仍引用该工作表，暂不支持安全重命名';
  view = {
    ...view,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheetRenameEditable: false,
        sheetStructureEditable: true,
        sheets: [
          {
            sheetId: 's1',
            name: '数据',
            rowCount: 1,
            columnCount: 1,
            cells: [],
            window: sheetWindow,
            renameBlocked: true,
            renameReason: reason
          },
          {
            sheetId: 's2',
            name: '汇总',
            rowCount: 1,
            columnCount: 1,
            cells: [],
            window: sheetWindow
          }
        ]
      }
    }
  };
  vi.mocked(fetchOfficeCapabilities).mockResolvedValue({
    formatCapabilities: [{ format: 'xlsx', commands: ['renameSheet', 'deleteSheet'] }]
  } as Awaited<ReturnType<typeof fetchOfficeCapabilities>>);
  const transacted: unknown[] = [];
  vi.mocked(invokeOffice).mockImplementation(async (operation, input) => {
    if (operation === 'transact') transacted.push((input as { commands: unknown[] }).commands);
    return view;
  });
  return { reason, transacted };
}

it('shows the unsupported dependency that blocks renaming one worksheet', async () => {
  const { reason } = mockUnsupportedRename();
  render(<OfficeDocumentEditor documentId="word" name="台账.xlsx" onClose={() => {}} />);
  fireEvent.contextMenu(await screen.findByRole('tab', { name: '数据' }));
  const menu = await screen.findByRole('menu');
  const blocked = within(menu).getByText('重命名工作表').closest('li');
  expect(blocked?.getAttribute('aria-disabled')).toBe('true');
  // The menu states the reason instead of failing after the click.
  expect(blocked?.closest('[title]')?.getAttribute('title')).toBe(reason);
  // Rename and delete are independent capabilities: the same workbook still
  // offers delete, whose objects the engine does maintain.
  expect(
    within(menu).getByText('删除工作表').closest('li')?.getAttribute('aria-disabled')
  ).not.toBe('true');
});

it('still renames a worksheet an unsupported dependency does not reference', async () => {
  const { transacted } = mockUnsupportedRename();
  render(<OfficeDocumentEditor documentId="word" name="台账.xlsx" onClose={() => {}} />);
  fireEvent.contextMenu(await screen.findByRole('tab', { name: '汇总' }));
  const menu = await screen.findByRole('menu');
  expect(
    within(menu).getByText('重命名工作表').closest('li')?.getAttribute('aria-disabled')
  ).not.toBe('true');
  fireEvent.click(within(menu).getByText('重命名工作表'));
  const field = (await screen.findByRole('textbox', { name: '工作表名称' })) as HTMLInputElement;
  fireEvent.change(field, { target: { value: '总表' } });
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  await waitFor(() =>
    expect(transacted).toEqual([[{ type: 'renameSheet', sheetId: 's2', name: '总表' }]])
  );
});

it('maps legacy Office extensions onto native editable formats', () => {
  expect(resolveOfficeDocumentFormat('论文.doc')).toBe('docx');
  expect(resolveOfficeDocumentFormat('台账.xls', 'xlsm')).toBe('xlsx');
  expect(resolveOfficeDocumentFormat('deck.pptm')).toBe('pptx');
  expect(resolveOfficeDocumentFormat('unknown.rtf')).toBeUndefined();
});

it('hides the active worksheet and keeps the visible fallback selected after unhiding', async () => {
  vi.mocked(fetchOfficeCapabilities).mockResolvedValue({
    formatCapabilities: [{ format: 'xlsx', commands: ['setSheetVisibility'] }]
  } as Awaited<ReturnType<typeof fetchOfficeCapabilities>>);
  const data = { sheetId: 's1', name: '数据', rowCount: 1, columnCount: 1, cells: [] };
  const summary = { sheetId: 's2', name: '汇总', rowCount: 1, columnCount: 1, cells: [] };
  const update = (visibility?: 'hidden') => {
    view = {
      ...view,
      format: 'xlsx',
      result: {
        inspect: {
          kind: 'xlsx',
          editable: false,
          sheetStructureEditable: true,
          sheets: [{ ...data, ...(visibility ? { visibility } : {}) }, summary]
        }
      }
    };
    return view;
  };
  update();
  vi.mocked(invokeOffice).mockImplementation(async (operation, args) => {
    if (operation !== 'transact') return view;
    const [command] = args.commands as Array<{ visibility: 'hidden' | 'visible' }>;
    if (!command) throw new Error('expected a worksheet command');
    view = { ...view, version: view.version + 1, digest: `book-${view.version + 1}` };
    return update(command.visibility === 'hidden' ? 'hidden' : undefined);
  });

  render(<OfficeDocumentEditor documentId="word" name="台账.xlsx" onClose={() => {}} />);
  fireEvent.contextMenu(await screen.findByRole('tab', { name: '数据' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '隐藏工作表' }));
  await waitFor(() => expect(screen.queryByRole('tab', { name: '数据' })).toBeNull());
  const fallback = screen.getByRole('tab', { name: '汇总' });
  expect(fallback.getAttribute('aria-selected')).toBe('true');
  fireEvent.contextMenu(fallback, { clientX: 20, clientY: 20 });
  fireEvent.mouseEnter(await screen.findByText('取消隐藏工作表'));
  fireEvent.click(await screen.findByRole('menuitem', { name: '数据' }));
  expect(await screen.findByRole('tab', { name: '数据' })).toBeTruthy();
  expect(screen.getByRole('tab', { name: '汇总' }).getAttribute('aria-selected')).toBe('true');
});

it('opens a converted .doc as Word and explains the layout may simplify', async () => {
  view = {
    ...view,
    format: 'docx',
    result: {
      inspect: {
        kind: 'docx',
        upgraded: true,
        sourceFormat: 'doc',
        blocks: [{ blockId: 'p1', type: 'paragraph', text: '旧文', editable: true }]
      }
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="论文.doc" onClose={() => {}} />);
  expect(await screen.findByText('已从旧版 .doc 升级为可编辑 DOCX，版式可能简化。')).toBeTruthy();
  expect(await screen.findByRole('textbox', { name: '编辑第 1 段' })).toBeTruthy();
});

function AnnotationHarness({
  name,
  onRequest
}: {
  name: string;
  onRequest: (selection: OfficeSelection, annotations?: OfficeModificationAnnotation[]) => void;
}) {
  const [notes, setNotes] = useState<OfficeModificationAnnotation[]>([]);
  return (
    <OfficeDocumentEditor
      documentId="word"
      name={name}
      onClose={() => {}}
      annotations={notes}
      onAddModificationAnnotation={(selection, text) => {
        const item: OfficeModificationAnnotation = {
          id: `note-${notes.length + 1}`,
          text,
          status: 'open',
          createdAt: 't',
          updatedAt: 't',
          selection
        };
        setNotes((current) => [...current, item]);
        return item;
      }}
      onRequestAgentEdit={onRequest}
    />
  );
}

it('opens the comment composer from Insert → 批注 using the live selection', async () => {
  render(<AnnotationHarness name="原件.docx" onRequest={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  selectWordText(editor);
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^插入/ }));
  fireEvent.click(await screen.findByRole('button', { name: '批注' }));
  const panel = await screen.findByRole('region', { name: '文档批注' });
  fireEvent.change(within(panel).getByRole('textbox', { name: '批注内容' }), {
    target: { value: '这里需要补充来源' }
  });
  fireEvent.click(within(panel).getByRole('button', { name: '保存批注' }));
  await waitFor(() =>
    expect(
      screen.getAllByRole('button', { name: '批注 第 1 段 · 正文 1 条' }).length
    ).toBeGreaterThan(0)
  );
});

it('keeps Insert → 批注 inactive without a text selection', async () => {
  render(<AnnotationHarness name="原件.docx" onRequest={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.focus(editor);
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^插入/ }));
  // The entry's label IS the command button, so its own disabled state gates it.
  const entry = (await screen.findByRole('button', { name: '批注' })) as HTMLButtonElement;
  expect(entry.disabled).toBe(true);
  fireEvent.click(entry);
  expect(screen.queryByRole('region', { name: '文档批注' })).toBeNull();
});

it('shows the Word ruler from the compact Page menu as a view-only aid', async () => {
  const { container } = render(
    <OfficeDocumentEditor documentId="word" name="原件.docx" onClose={() => {}} />
  );
  await screen.findByRole('textbox', { name: '编辑第 1 段' });
  expect(container.querySelector('.office-word-ruler')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^页面/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: /显示标尺/ }));
  await waitFor(() => expect(container.querySelector('.office-word-ruler')).not.toBeNull());

  const rulers = await screen.findAllByRole('menuitem', { name: /显示标尺/ });
  fireEvent.click(rulers.at(-1)!);
  await waitFor(() => expect(container.querySelector('.office-word-ruler')).toBeNull());
  // The ruler only mirrors page geometry; it never issues a document write.
  expect(vi.mocked(invokeOffice).mock.calls.some(([operation]) => operation === 'transact')).toBe(
    false
  );
});

it('lets a Word paragraph keep collaboration notes and only send them when asked', async () => {
  const onRequest = vi.fn();
  // Display position must not depend on an engine ID's spelling or number.
  const blockId = 'word-block-97f4c1';
  view.result!.inspect!.blocks![0]!.blockId = blockId;
  render(<AnnotationHarness name="原件.docx" onRequest={onRequest} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  expect(screen.queryByRole('button', { name: /添加批注/ })).toBeNull();
  selectWordText(editor);
  expect(screen.queryByRole('textbox', { name: new RegExp(blockId) })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '给 第 1 段 · 正文 添加批注' }));
  const panel = await screen.findByRole('region', { name: '文档批注' });
  fireEvent.change(within(panel).getByRole('textbox', { name: '批注内容' }), {
    target: { value: '这段再压缩一些' }
  });
  fireEvent.click(within(panel).getByRole('button', { name: '保存批注' }));
  await waitFor(() =>
    expect(
      screen.getAllByRole('button', { name: '批注 第 1 段 · 正文 1 条' }).length
    ).toBeGreaterThan(0)
  );
  expect(onRequest).not.toHaveBeenCalled();
  fireEvent.click(within(panel).getByRole('button', { name: '添加到对话' }));
  await waitFor(() => expect(onRequest).toHaveBeenCalled());
  expect(onRequest.mock.calls[0][0].blockId).toBe(blockId);
  expect(onRequest.mock.calls[0][0].format).toBe('docx');
  expect(
    onRequest.mock.calls[0][1]?.map((item: OfficeModificationAnnotation) => item.text)
  ).toEqual(['这段再压缩一些']);
});

it('toggles Word comment marks from the compact Page menu without touching the document', async () => {
  render(<AnnotationHarness name="原件.docx" onRequest={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  selectWordText(editor);
  fireEvent.click(screen.getByRole('button', { name: '给 第 1 段 · 正文 添加批注' }));
  const panel = await screen.findByRole('region', { name: '文档批注' });
  fireEvent.change(within(panel).getByRole('textbox', { name: '批注内容' }), {
    target: { value: '这段要保留批注' }
  });
  fireEvent.click(within(panel).getByRole('button', { name: '保存批注' }));
  await waitFor(() =>
    expect(
      screen.getAllByRole('button', { name: '批注 第 1 段 · 正文 1 条' }).length
    ).toBeGreaterThan(0)
  );

  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^页面/ }));
  const toggle = (await screen.findByRole('menuitem', { name: /显示批注/ })) as HTMLElement;
  fireEvent.click(toggle);
  await waitFor(() =>
    expect(screen.queryByRole('button', { name: '批注 第 1 段 · 正文 1 条' })).toBeNull()
  );

  // The menu stays open after a view toggle, so the second click re-shows marks.
  const pageMenus = await screen.findAllByRole('menuitem', { name: /^页面/ });
  fireEvent.mouseEnter(pageMenus.at(-1)!);
  const commentToggles = await screen.findAllByRole('menuitem', { name: /显示批注/ });
  fireEvent.click(commentToggles.at(-1)!);
  await waitFor(() =>
    expect(
      screen.getAllByRole('button', { name: '批注 第 1 段 · 正文 1 条' }).length
    ).toBeGreaterThan(0)
  );
  // Hiding marks is a reading preference: the toggle never writes the document.
  expect(vi.mocked(invokeOffice).mock.calls.some(([operation]) => operation === 'transact')).toBe(
    false
  );
});

it('shows Word collaboration only for a text selection and keeps an annotation draft tied to it', async () => {
  const request = vi.fn();
  render(<AnnotationHarness name="原件.docx" onRequest={request} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.focus(editor);
  expect(screen.queryByRole('toolbar', { name: '选中文字操作' })).toBeNull();
  expect(screen.queryByRole('button', { name: /添加批注/ })).toBeNull();
  selectWordText(editor);
  fireEvent.click(screen.getByRole('button', { name: '给 第 1 段 · 正文 添加批注' }));
  const panel = await screen.findByRole('region', { name: '文档批注' });
  const input = within(panel).getByRole('textbox', { name: '批注内容' });
  window.getSelection()!.removeAllRanges();
  fireEvent(document, new Event('selectionchange'));
  fireEvent.change(input, { target: { value: '保留这个选区的修改想法' } });
  fireEvent.keyDown(input, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('region', { name: '文档批注' })).toBeNull());
  expect(screen.queryByRole('toolbar', { name: '选中文字操作' })).toBeNull();
  fireEvent.pointerDown(editor);
  selectWordText(editor);
  fireEvent.pointerUp(editor);
  fireEvent.click(screen.getByRole('button', { name: '给 第 1 段 · 正文 添加批注' }));
  const restored = await screen.findByRole('region', { name: '文档批注' });
  expect(
    (within(restored).getByRole('textbox', { name: '批注内容' }) as HTMLTextAreaElement).value
  ).toBe('保留这个选区的修改想法');
  fireEvent.click(within(restored).getByRole('button', { name: '保存批注' }));
  fireEvent.click(within(restored).getByRole('button', { name: '关闭批注' }));
  window.getSelection()!.removeAllRanges();
  fireEvent(document, new Event('selectionchange'));
  expect(screen.getByRole('button', { name: '批注 第 1 段 · 正文 1 条' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '批注 第 1 段 · 正文 1 条' }));
  expect(
    within(await screen.findByRole('region', { name: '文档批注' })).getByText(
      '保留这个选区的修改想法'
    )
  ).toBeTruthy();
  expect(request).not.toHaveBeenCalled();
});

it.each([
  { key: 'm', code: 'KeyM', ctrlKey: true, altKey: true },
  { key: 'å', code: 'KeyA', metaKey: true, altKey: true }
])(
  'opens a selection comment by keyboard and returns to the selected text (%j)',
  async (shortcut) => {
    const request = vi.fn();
    render(<AnnotationHarness name="原件.docx" onRequest={request} />);
    const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
    editor.focus();
    selectWordText(editor);
    fireEvent.keyDown(editor, shortcut);
    const panel = await screen.findByRole('region', { name: '文档批注' });
    const input = within(panel).getByRole('textbox', { name: '批注内容' });
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: '键盘批注草稿' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('region', { name: '文档批注' })).toBeNull());
    expect(document.activeElement).toBe(editor);
    expect(window.getSelection()?.toString()).toBe('正文');
    fireEvent(document, new Event('selectionchange'));
    expect(screen.queryByRole('toolbar', { name: '选中文字操作' })).toBeNull();
    fireEvent.keyDown(editor, shortcut);
    const restored = await screen.findByRole('region', { name: '文档批注' });
    expect((within(restored).getByRole('textbox') as HTMLTextAreaElement).value).toBe(
      '键盘批注草稿'
    );
    expect(request).not.toHaveBeenCalled();
  }
);

it('opens the selected-text toolbar from the keyboard, navigates actions, and dismisses to the range', async () => {
  render(<AnnotationHarness name="原件.docx" onRequest={vi.fn()} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  editor.focus();
  selectWordText(editor);
  fireEvent.keyDown(editor, { key: 'F10', shiftKey: true });
  const toolbar = screen.getByRole('toolbar', { name: '选中文字操作' });
  const reference = within(toolbar).getByRole('button', { name: '引用选中文字' });
  const comment = within(toolbar).getByRole('button', { name: /添加批注/ });
  expect(document.activeElement).toBe(reference);
  fireEvent.keyDown(reference, { key: 'ArrowRight' });
  expect(document.activeElement).toBe(comment);
  fireEvent.keyDown(comment, { key: 'Home' });
  expect(document.activeElement).toBe(reference);
  fireEvent.keyDown(reference, { key: 'Escape' });
  expect(document.activeElement).toBe(editor);
  expect(window.getSelection()?.toString()).toBe('正文');
  fireEvent(document, new Event('selectionchange'));
  expect(screen.queryByRole('toolbar', { name: '选中文字操作' })).toBeNull();
});

it('keeps the single-paragraph comment target highlighted until selection is dismissed', async () => {
  const highlights = new Map<string, Set<Range>>();
  vi.stubGlobal('CSS', { ...CSS, highlights });
  vi.stubGlobal(
    'Highlight',
    class extends Set<Range> {
      constructor(...ranges: Range[]) {
        super(ranges);
      }
    }
  );
  try {
    render(<AnnotationHarness name="原件.docx" onRequest={vi.fn()} />);
    const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
    editor.focus();
    selectWordText(editor);
    fireEvent.keyDown(editor, { key: 'm', code: 'KeyM', ctrlKey: true, altKey: true });
    const panel = await screen.findByRole('region', { name: '文档批注' });
    const painted = highlights.get('office-word-cross-selection');
    expect([...(painted ?? [])].map((range) => range.toString())).toEqual(['正文']);
    window.getSelection()?.removeAllRanges();
    fireEvent(document, new Event('selectionchange'));
    expect(highlights.get('office-word-cross-selection')).toBe(painted);
    fireEvent.keyDown(within(panel).getByRole('textbox'), { key: 'Escape' });
    fireEvent.pointerDown(editor);
    expect(highlights.has('office-word-cross-selection')).toBe(false);
  } finally {
    cleanup();
    vi.unstubAllGlobals();
  }
});

it('does not consume comment shortcuts outside a valid active Word selection or during composition', async () => {
  const request = vi.fn();
  const workspace = (active: boolean) => (
    <OfficeViewActive.Provider value={active}>
      <AnnotationHarness name="原件.docx" onRequest={request} />
    </OfficeViewActive.Provider>
  );
  const mounted = render(workspace(true));
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  const shortcut = { key: 'm', code: 'KeyM', ctrlKey: true, altKey: true };
  editor.focus();
  window.getSelection()?.removeAllRanges();
  expect(fireEvent.keyDown(editor, shortcut)).toBe(true);
  selectWordText(editor);
  expect(fireEvent.keyDown(editor, { ...shortcut, isComposing: true })).toBe(true);
  expect(fireEvent.keyDown(editor, { ...shortcut, repeat: true })).toBe(true);
  expect(fireEvent.keyDown(document.body, shortcut)).toBe(true);
  expect(screen.queryByRole('region', { name: '文档批注' })).toBeNull();
  mounted.rerender(workspace(false));
  expect(editor.isConnected).toBe(true);
  expect(fireEvent.keyDown(editor, shortcut)).toBe(true);
  expect(screen.queryByRole('region', { name: '文档批注' })).toBeNull();
});

it('lets an Excel cell keep collaboration notes and highlight an AI proposal', async () => {
  view = {
    ...view,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's9',
            name: '明细',
            rowCount: 1,
            cells: [{ cell: 'A1', value: '1200', rawValue: '1200' }]
          }
        ]
      }
    }
  };
  const onRequest = vi.fn();
  render(<AnnotationHarness name="台账.xlsx" onRequest={onRequest} />);
  fireEvent.focus(await screen.findByRole('textbox', { name: '明细 A1' }));
  fireEvent.click(screen.getByRole('button', { name: '给 明细 · A1 添加批注' }));
  const panel = await screen.findByRole('region', { name: '文档批注' });
  fireEvent.change(within(panel).getByRole('textbox', { name: '批注内容' }), {
    target: { value: '改成百分比' }
  });
  fireEvent.click(within(panel).getByRole('button', { name: '添加到对话' }));
  await waitFor(() => expect(onRequest).toHaveBeenCalled());
  expect(onRequest.mock.calls[0][0].cell).toBe('A1');
  expect(onRequest.mock.calls[0][0].sheetId).toBe('s9');
  expect(
    onRequest.mock.calls[0][1]?.map((item: OfficeModificationAnnotation) => item.text)
  ).toEqual(['改成百分比']);
});

it('stages Word run fonts and paragraph spacing through the existing commands', async () => {
  render(<OfficeDocumentEditor documentId="word" name="原件.docx" onClose={() => {}} />);
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  const paragraph = screen.getByRole('textbox', { name: '编辑第 1 段' });
  restoreWordRange(paragraph, { start: 0, count: 2 });
  fireEvent.mouseUp(paragraph);
  await selectOption(screen.getByRole('combobox', { name: '中文字体' }), '宋体');
  // Complete formatting is available after explicitly expanding the toolbar.
  await chooseWordToolbar('专业工具栏');
  await screen.findByRole('combobox', { name: '段落行距' });
  await selectOption(await wordFormatControl('combobox', '段落行距'), '150 %');
  await selectOption(await wordFormatControl('combobox', '首行缩进'), '首行缩进 2 字');
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          { type: 'setRunStyle', blockId: 'p1', start: 0, count: 2, fontEa: '宋体' },
          { type: 'setParagraphStyle', blockId: 'p1', lineSpacingPercent: 150 },
          { type: 'setParagraphStyle', blockId: 'p1', firstLineChars: 2 }
        ]
      }),
      expect.any(String)
    )
  );
});

it('sets fixed Word line spacing in points through the paragraph line-spacing menu', async () => {
  render(<OfficeDocumentEditor documentId="word" name="行距.docx" onClose={() => {}} />);
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  await chooseWordToolbar('专业工具栏');
  await screen.findByRole('combobox', { name: '段落行距' });
  await selectOption(await wordFormatControl('combobox', '段落行距'), '固定值 18 磅');
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          {
            type: 'setParagraphStyle',
            blockId: 'p1',
            lineSpacingPt: 18,
            lineSpacingRule: 'exact',
            lineSpacingPercent: undefined
          }
        ]
      }),
      expect.any(String)
    )
  );
});

it('restores Word content without automatically committing the recovered draft', async () => {
  const { EditorDraftScope, editorDraftKey } =
    await import('@keeco/shared/pluginUI/editorDraftStorage');
  const key = editorDraftKey('word-recovery-test', 'office:word');
  localStorage.setItem(
    key,
    JSON.stringify({
      version: 1,
      data: {
        baseline: view,
        draft: {
          staged: { 'block:p1': [{ type: 'setTextBody', blockId: 'p1', text: 'recovered Word' }] },
          values: { 'block:p1': 'recovered Word' }
        },
        inFlight: { staged: {}, values: {} },
        sourceRebasePending: false
      }
    })
  );
  try {
    render(
      <EditorDraftScope.Provider value="word-recovery-test">
        <OfficeDocumentEditor documentId="word" name="a.docx" onClose={() => {}} />
      </EditorDraftScope.Provider>
    );
    await screen.findByText('已恢复未保存草稿');
    expect((await screen.findByRole('textbox', { name: '编辑第 1 段' })).textContent).toBe(
      'recovered Word'
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1400));
    });
    expect(vi.mocked(invokeOffice).mock.calls.some(([op]) => op === 'transact')).toBe(false);
  } finally {
    localStorage.removeItem(key);
  }
});

it('previews interleaved cell and range formatting in save order and keeps undo in the same toolbar', async () => {
  vi.mocked(fetchOfficeCapabilities).mockResolvedValue({
    formatCapabilities: [
      { format: 'xlsx', commands: ['setCellStyle', 'setRangeStyle', 'setCellFormula'] }
    ]
  } as Awaited<ReturnType<typeof fetchOfficeCapabilities>>);
  view = {
    ...view,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '数据',
            rowCount: 2,
            cells: [
              { cell: 'A1', value: '12' },
              { cell: 'B1', value: '8', format: { fontName: 'Arial', fontSizePt: 16 } }
            ]
          }
        ]
      }
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="格式.xlsx" onClose={() => {}} />);
  const bold = await screen.findByRole('button', { name: '单元格加粗' });
  const toolbar = screen.getByRole('toolbar', { name: '选区编辑' });
  expect(within(toolbar).getByRole('button', { name: '撤销' })).toBeTruthy();
  expect(within(toolbar).getByRole('combobox', { name: '单元格字体' })).toBeTruthy();
  const address = screen.getByRole('textbox', { name: '跳转到单元格' });
  const select = (value: string) => {
    fireEvent.change(address, { target: { value } });
    fireEvent.submit(address.closest('form')!);
  };
  select('A1');
  fireEvent.click(bold);
  expect(bold.getAttribute('aria-pressed')).toBe('true');
  select('A1:B1');
  fireEvent.click(bold);
  expect(bold.getAttribute('aria-pressed')).toBe('false');
  select('A1');
  fireEvent.click(screen.getByRole('button', { name: '更多单元格字体格式' }));
  fireEvent.click(await screen.findByRole('button', { name: '单元格斜体' }));
  expect(bold.getAttribute('aria-pressed')).toBe('false');
  expect(screen.getByRole('button', { name: '单元格斜体' }).getAttribute('aria-pressed')).toBe(
    'true'
  );
  // Extended formatting stays available in the overflow menu.
  fireEvent.keyDown(screen.getByRole('button', { name: '单元格斜体' }), { key: 'Escape' });
  expect(document.activeElement).toBe(screen.getByRole('button', { name: '更多单元格字体格式' }));
  fireEvent.click(screen.getByRole('button', { name: '更多表格工具' }));
  expect(await screen.findByRole('combobox', { name: '单元格数字格式' })).toBeTruthy();
  const thousands = screen.getByRole('button', { name: '千位分隔样式' });
  fireEvent.click(thousands);
  expect(thousands.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: '单元格自动换行' }));
  fireEvent.click(screen.getByRole('button', { name: '单元格填充颜色' }));
  fireEvent.click(await screen.findByRole('option', { name: '#FADB14' }));
  fireEvent.click(screen.getByRole('button', { name: '单元格边框' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '细边框' }));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          { type: 'setCellStyle', sheetId: 's1', cell: 'A1', bold: true },
          { type: 'setRangeStyle', sheetId: 's1', range: 'A1:B1', style: { bold: false } },
          { type: 'setCellStyle', sheetId: 's1', cell: 'A1', italic: true },
          { type: 'setCellStyle', sheetId: 's1', cell: 'A1', numberFormat: '#,##0.##' },
          { type: 'setCellStyle', sheetId: 's1', cell: 'A1', wrapText: true },
          { type: 'setCellStyle', sheetId: 's1', cell: 'A1', fillColor: '#FADB14' },
          { type: 'setCellStyle', sheetId: 's1', cell: 'A1', border: 'thin' }
        ]
      }),
      expect.any(String)
    )
  );
});

it('steps the decimal places of a numeric cell through the toolbar buttons', async () => {
  vi.mocked(fetchOfficeCapabilities).mockResolvedValue({
    formatCapabilities: [
      { format: 'xlsx', commands: ['setCellStyle', 'setRangeStyle', 'setCellFormula'] }
    ]
  } as Awaited<ReturnType<typeof fetchOfficeCapabilities>>);
  view = {
    ...view,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '数据', rowCount: 1, cells: [{ cell: 'A1', value: '12' }] }]
      }
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="小数.xlsx" onClose={() => {}} />);
  await screen.findByRole('button', { name: '单元格加粗' });
  const address = screen.getByRole('textbox', { name: '跳转到单元格' });
  fireEvent.change(address, { target: { value: 'A1' } });
  fireEvent.submit(address.closest('form')!);
  fireEvent.click(screen.getByRole('button', { name: '更多表格工具' }));
  const increase = await screen.findByRole('button', { name: '增加小数位数' });
  expect(screen.getByRole('button', { name: '减少小数位数' })).toBeTruthy();
  // General (no format) grows to one decimal.
  fireEvent.click(increase);
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setCellStyle', sheetId: 's1', cell: 'A1', numberFormat: '0.0' }]
      }),
      expect.any(String)
    )
  );
});

it('toggles a cell lock and hidden formula through the toolbar', async () => {
  vi.mocked(fetchOfficeCapabilities).mockResolvedValue({
    formatCapabilities: [
      { format: 'xlsx', commands: ['setCellStyle', 'setRangeStyle', 'setCellFormula'] }
    ]
  } as Awaited<ReturnType<typeof fetchOfficeCapabilities>>);
  view = {
    ...view,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '数据', rowCount: 1, cells: [{ cell: 'A1', value: '12' }] }]
      }
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="保护.xlsx" onClose={() => {}} />);
  await screen.findByRole('button', { name: '单元格加粗' });
  const address = screen.getByRole('textbox', { name: '跳转到单元格' });
  fireEvent.change(address, { target: { value: 'A1' } });
  fireEvent.submit(address.closest('form')!);
  fireEvent.click(screen.getByRole('button', { name: '更多表格工具' }));
  fireEvent.click(await screen.findByRole('button', { name: '隐藏公式' }));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setCellStyle', sheetId: 's1', cell: 'A1', formulaHidden: true }]
      }),
      expect.any(String)
    )
  );
});

it('sets a cell reading order from the toolbar and stages a setCellStyle', async () => {
  vi.mocked(fetchOfficeCapabilities).mockResolvedValue({
    formatCapabilities: [
      { format: 'xlsx', commands: ['setCellStyle', 'setRangeStyle', 'setCellFormula'] }
    ]
  } as Awaited<ReturnType<typeof fetchOfficeCapabilities>>);
  view = {
    ...view,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '数据', rowCount: 1, cells: [{ cell: 'A1', value: '12' }] }]
      }
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="顺序.xlsx" onClose={() => {}} />);
  await screen.findByRole('button', { name: '单元格加粗' });
  const address = screen.getByRole('textbox', { name: '跳转到单元格' });
  fireEvent.change(address, { target: { value: 'A1' } });
  fireEvent.submit(address.closest('form')!);
  fireEvent.click(screen.getByRole('button', { name: '更多表格工具' }));
  fireEvent.click(await screen.findByRole('button', { name: '文字阅读顺序' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '从右到左' }));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setCellStyle', sheetId: 's1', cell: 'A1', readingOrder: 2 }]
      }),
      expect.any(String)
    )
  );
});

it('increases a cell indent level through the toolbar and stages a setCellStyle', async () => {
  vi.mocked(fetchOfficeCapabilities).mockResolvedValue({
    formatCapabilities: [
      { format: 'xlsx', commands: ['setCellStyle', 'setRangeStyle', 'setCellFormula'] }
    ]
  } as Awaited<ReturnType<typeof fetchOfficeCapabilities>>);
  view = {
    ...view,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '数据', rowCount: 1, cells: [{ cell: 'A1', value: '12' }] }]
      }
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="缩进.xlsx" onClose={() => {}} />);
  await screen.findByRole('button', { name: '单元格加粗' });
  const address = screen.getByRole('textbox', { name: '跳转到单元格' });
  fireEvent.change(address, { target: { value: 'A1' } });
  fireEvent.submit(address.closest('form')!);
  fireEvent.click(screen.getByRole('button', { name: '更多表格工具' }));
  const increase = await screen.findByRole('button', { name: '增加单元格缩进' });
  expect(screen.getByRole('button', { name: '减少单元格缩进' })).toBeTruthy();
  fireEvent.click(increase);
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setCellStyle', sheetId: 's1', cell: 'A1', indent: 1 }]
      }),
      expect.any(String)
    )
  );
});

it('toggles cell shrink-to-fit through the toolbar and stages a setCellStyle', async () => {
  vi.mocked(fetchOfficeCapabilities).mockResolvedValue({
    formatCapabilities: [
      { format: 'xlsx', commands: ['setCellStyle', 'setRangeStyle', 'setCellFormula'] }
    ]
  } as Awaited<ReturnType<typeof fetchOfficeCapabilities>>);
  view = {
    ...view,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '数据', rowCount: 1, cells: [{ cell: 'A1', value: '12' }] }]
      }
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="收缩.xlsx" onClose={() => {}} />);
  await screen.findByRole('button', { name: '单元格加粗' });
  const address = screen.getByRole('textbox', { name: '跳转到单元格' });
  fireEvent.change(address, { target: { value: 'A1' } });
  fireEvent.submit(address.closest('form')!);
  fireEvent.click(screen.getByRole('button', { name: '更多表格工具' }));
  const shrink = await screen.findByRole('button', { name: '收缩以适合' });
  fireEvent.click(shrink);
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setCellStyle', sheetId: 's1', cell: 'A1', shrinkToFit: true }]
      }),
      expect.any(String)
    )
  );
});

it('toggles cell strikethrough as a live font style and stages a setCellStyle', async () => {
  vi.mocked(fetchOfficeCapabilities).mockResolvedValue({
    formatCapabilities: [
      { format: 'xlsx', commands: ['setCellStyle', 'setRangeStyle', 'setCellFormula'] }
    ]
  } as Awaited<ReturnType<typeof fetchOfficeCapabilities>>);
  view = {
    ...view,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '数据', rowCount: 2, cells: [{ cell: 'A1', value: '12' }] }]
      }
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="删除线.xlsx" onClose={() => {}} />);
  await screen.findByRole('button', { name: '单元格加粗' });
  fireEvent.click(screen.getByRole('button', { name: '更多单元格字体格式' }));
  const strike = await screen.findByRole('button', { name: '单元格删除线' });
  expect((strike as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(strike);
  expect(strike.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setCellStyle', sheetId: 's1', cell: 'A1', strike: true }]
      }),
      expect.any(String)
    )
  );
});

it('toggles a cell double underline as a live font style and stages a setCellStyle', async () => {
  vi.mocked(fetchOfficeCapabilities).mockResolvedValue({
    formatCapabilities: [
      { format: 'xlsx', commands: ['setCellStyle', 'setRangeStyle', 'setCellFormula'] }
    ]
  } as Awaited<ReturnType<typeof fetchOfficeCapabilities>>);
  view = {
    ...view,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '数据', rowCount: 2, cells: [{ cell: 'A1', value: '12' }] }]
      }
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="双下划线.xlsx" onClose={() => {}} />);
  await screen.findByRole('button', { name: '单元格加粗' });
  fireEvent.click(screen.getByRole('button', { name: '更多单元格字体格式' }));
  const double = await screen.findByRole('button', { name: '单元格双下划线' });
  fireEvent.click(double);
  expect(double.getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByRole('button', { name: '单元格下划线' }).getAttribute('aria-pressed')).toBe(
    'false'
  );
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          {
            type: 'setCellStyle',
            sheetId: 's1',
            cell: 'A1',
            doubleUnderline: true,
            underline: false
          }
        ]
      }),
      expect.any(String)
    )
  );
});

it('toggles a cell superscript as a live font style and stages a setCellStyle', async () => {
  vi.mocked(fetchOfficeCapabilities).mockResolvedValue({
    formatCapabilities: [
      { format: 'xlsx', commands: ['setCellStyle', 'setRangeStyle', 'setCellFormula'] }
    ]
  } as Awaited<ReturnType<typeof fetchOfficeCapabilities>>);
  view = {
    ...view,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '数据', rowCount: 2, cells: [{ cell: 'A1', value: '12' }] }]
      }
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="上标.xlsx" onClose={() => {}} />);
  await screen.findByRole('button', { name: '单元格加粗' });
  fireEvent.click(screen.getByRole('button', { name: '更多单元格字体格式' }));
  const superscript = await screen.findByRole('button', { name: '单元格上标' });
  fireEvent.click(superscript);
  expect(superscript.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setCellStyle', sheetId: 's1', cell: 'A1', vertAlign: 'superscript' }]
      }),
      expect.any(String)
    )
  );
});

it('applies a medium cell border style and stages a setCellStyle', async () => {
  vi.mocked(fetchOfficeCapabilities).mockResolvedValue({
    formatCapabilities: [
      { format: 'xlsx', commands: ['setCellStyle', 'setRangeStyle', 'setCellFormula'] }
    ]
  } as Awaited<ReturnType<typeof fetchOfficeCapabilities>>);
  view = {
    ...view,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '数据', rowCount: 2, cells: [{ cell: 'A1', value: '12' }] }]
      }
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="边框.xlsx" onClose={() => {}} />);
  await screen.findByRole('button', { name: '单元格加粗' });
  fireEvent.click(screen.getByRole('button', { name: '更多表格工具' }));
  fireEvent.click(await screen.findByRole('button', { name: '单元格边框' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '中等边框' }));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setCellStyle', sheetId: 's1', cell: 'A1', border: 'medium' }]
      }),
      expect.any(String)
    )
  );
});

it('applies a fill pattern and stages a setCellStyle', async () => {
  vi.mocked(fetchOfficeCapabilities).mockResolvedValue({
    formatCapabilities: [
      { format: 'xlsx', commands: ['setCellStyle', 'setRangeStyle', 'setCellFormula'] }
    ]
  } as Awaited<ReturnType<typeof fetchOfficeCapabilities>>);
  view = {
    ...view,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '数据', rowCount: 2, cells: [{ cell: 'A1', value: '12' }] }]
      }
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="图案.xlsx" onClose={() => {}} />);
  await screen.findByRole('button', { name: '单元格加粗' });
  fireEvent.click(screen.getByRole('button', { name: '更多表格工具' }));
  fireEvent.click(await screen.findByRole('button', { name: '单元格填充图案' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '12.5% 灰' }));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setCellStyle', sheetId: 's1', cell: 'A1', fillPattern: 'gray125' }]
      }),
      expect.any(String)
    )
  );
});

it('applies a cell diagonal border from the toolbar', async () => {
  vi.mocked(fetchOfficeCapabilities).mockResolvedValue({
    formatCapabilities: [
      { format: 'xlsx', commands: ['setCellStyle', 'setRangeStyle', 'setCellFormula'] }
    ]
  } as Awaited<ReturnType<typeof fetchOfficeCapabilities>>);
  view = {
    ...view,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '数据', rowCount: 2, cells: [{ cell: 'A1', value: '12' }] }]
      }
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="对角线.xlsx" onClose={() => {}} />);
  await screen.findByRole('button', { name: '单元格加粗' });
  fireEvent.click(screen.getByRole('button', { name: '更多表格工具' }));
  fireEvent.click(await screen.findByRole('button', { name: '单元格对角线' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '左上到右下' }));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setCellStyle', sheetId: 's1', cell: 'A1', diagonalBorder: 'up' }]
      }),
      expect.any(String)
    )
  );
});

it('keeps paragraph and selected-text formats in operation order and supports native shortcuts', async () => {
  view.result!.inspect!.blocks = [
    {
      blockId: 'p1',
      type: 'paragraph',
      text: 'abcDEFghi',
      editable: true,
      runs: [{ text: 'abcDEFghi', format: {} }]
    }
  ];
  render(<OfficeDocumentEditor documentId="word" name="选区格式.docx" onClose={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.focus(editor);
  const choose = (start: number, count: number) => {
    const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    while (walker.nextNode()) nodes.push(walker.currentNode as Text);
    const range = document.createRange();
    let offset = 0;
    let began = false;
    for (const node of nodes) {
      if (!began && offset + node.length >= start) {
        range.setStart(node, start - offset);
        began = true;
      }
      if (began && offset + node.length >= start + count) {
        range.setEnd(node, start + count - offset);
        break;
      }
      offset += node.length;
    }
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    fireEvent(document, new Event('selectionchange'));
  };
  choose(0, 9);
  fireEvent.click(await wordFormatControl('button', '加粗'));
  choose(3, 3);
  fireEvent.click(await wordFormatControl('button', '加粗'));
  choose(0, 9);
  fireEvent.keyDown(editor, { key: 'i', ctrlKey: true });
  choose(0, 9);
  expect((await wordFormatControl('button', '加粗')).getAttribute('aria-pressed')).toBe('mixed');
  choose(3, 3);
  expect((await wordFormatControl('button', '加粗')).getAttribute('aria-pressed')).toBe('false');
  expect(editor.querySelectorAll('span')[1]?.style.fontWeight).toBe('400');
  expect(editor.querySelectorAll('span')[1]?.style.fontStyle).toBe('italic');
  // Complete formatting is available after explicitly expanding the toolbar.
  expect(await screen.findByText('已选择 3 字')).toBeTruthy();
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          { type: 'setRunStyle', blockId: 'p1', start: 0, count: 9, bold: true },
          { type: 'setRunStyle', blockId: 'p1', start: 3, count: 3, bold: false },
          { type: 'setRunStyle', blockId: 'p1', start: 0, count: 9, italic: true }
        ]
      }),
      expect.any(String)
    )
  );
});

it('quotes exact Unicode Word text and restores that same range on repeated source navigation', async () => {
  view.result!.inspect!.blocks = [
    { blockId: 'p1', type: 'paragraph', text: 'A😀重点结束', editable: true }
  ];
  const request = vi.fn();
  const props = {
    documentId: 'word',
    name: '选区.docx',
    onClose: () => {},
    onRequestAgentEdit: request
  };
  const mounted = render(<OfficeDocumentEditor {...props} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.focus(editor);
  const node = editor.querySelector('span')!.firstChild!;
  const range = document.createRange();
  range.setStart(node, 3);
  range.setEnd(node, 5);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  fireEvent(document, new Event('selectionchange'));
  fireEvent.click(screen.getByRole('button', { name: '给 第 1 段 · 重点 添加批注' }));
  fireEvent.click(await screen.findByRole('button', { name: '仅引用选区' }));
  expect(request).toHaveBeenCalledWith(
    expect.objectContaining({
      blockId: 'p1',
      startCharacter: 2,
      endCharacter: 4,
      label: '第 1 段 · 重点',
      version: 1
    }),
    []
  );
  const selection = request.mock.calls[0]![0] as OfficeSelection;
  for (const id of ['first', 'again']) {
    window.getSelection()!.removeAllRanges();
    mounted.rerender(<OfficeDocumentEditor {...props} focusRequest={{ id, selection }} />);
    await waitFor(() => expect(window.getSelection()?.toString()).toBe('重点'));
  }
  expect(window.getSelection()?.toString()).toBe('重点');
  expect(editor.querySelector('.office-word-reference-highlight')).toBeNull();
  expect(
    vi.mocked(invokeOffice).mock.calls.filter(([operation]) => operation === 'transact')
  ).toHaveLength(0);
});

it('binds an Excel modification idea to the entire selected range, with one quote entry', async () => {
  view = {
    ...view,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 's1', name: '明细', rowCount: 8, columnCount: 4, cells: [] }]
      }
    }
  };
  const onRequest = vi.fn();
  render(<AnnotationHarness name="台账.xlsx" onRequest={onRequest} />);
  const address = await screen.findByRole('textbox', { name: '跳转到单元格' });
  fireEvent.change(address, { target: { value: 'A1:B3' } });
  fireEvent.submit(address.closest('form')!);
  expect(screen.getAllByRole('button', { name: '引用选中单元格' })).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: '给 明细 · A1:B3 添加批注' }));
  const panel = await screen.findByRole('region', { name: '文档批注' });
  fireEvent.change(within(panel).getByRole('textbox', { name: '批注内容' }), {
    target: { value: '统一这六格的数字格式' }
  });
  fireEvent.keyDown(within(panel).getByRole('textbox'), { key: 'Enter' });
  expect(onRequest).toHaveBeenCalledWith(
    expect.objectContaining({ sheetId: 's1', range: 'A1:B3', label: '明细 · A1:B3' }),
    [expect.objectContaining({ text: '统一这六格的数字格式' })]
  );
  expect(onRequest.mock.calls[0]![0].cell).toBeUndefined();
});

it('revisits an Excel range on another worksheet without collapsing it to the first cell', async () => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
  view = {
    ...view,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [1, 2].map((id) => ({
          sheetId: `s${id}`,
          name: `Sheet${id}`,
          rowCount: 8,
          columnCount: 4,
          cells: []
        }))
      }
    }
  };
  const props = { documentId: 'word', name: '台账.xlsx', onClose: () => {} };
  const mounted = render(<OfficeDocumentEditor {...props} />);
  await screen.findByLabelText('Sheet1 A1', { selector: 'input, textarea' });
  const selection: OfficeSelection = {
    documentId: 'word',
    version: 1,
    digest: 'word-1',
    format: 'xlsx',
    name: '台账.xlsx',
    label: 'Sheet2 · B2:C3',
    sheetId: 's2',
    range: 'B2:C3'
  };
  for (const id of ['first', 'again']) {
    mounted.rerender(<OfficeDocumentEditor {...props} focusRequest={{ id, selection }} />);
    await waitFor(() => expect(document.activeElement?.getAttribute('data-focus-cell')).toBe('B2'));
    expect(
      (screen.getByLabelText('跳转到单元格', { selector: 'input' }) as HTMLInputElement).value
    ).toBe('B2:C3');
    expect(mounted.container.querySelectorAll('td[data-in-range="true"]')).toHaveLength(4);
    fireEvent.focus(screen.getByLabelText('Sheet2 D4', { selector: 'input, textarea' }));
  }
  expect(vi.mocked(invokeOffice).mock.calls.some(([operation]) => operation === 'transact')).toBe(
    false
  );
});

it('pins the format controls without losing a Unicode range and applies successive changes to that range', async () => {
  view.result!.inspect!.blocks = [
    { blockId: 'p1', type: 'paragraph', text: 'A😀重点结束', editable: true }
  ];
  render(<OfficeDocumentEditor documentId="word" name="格式.docx" onClose={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.focus(editor);
  const range = document.createRange();
  const textNode = editor.querySelector('span')?.firstChild ?? editor.firstChild!;
  range.setStart(textNode, 3);
  range.setEnd(textNode, 5);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  fireEvent.mouseUp(editor);
  expect(screen.queryByRole('tablist', { name: 'Word 工具栏' })).toBeNull();
  await chooseWordToolbar('专业工具栏');
  const toolbar = screen.getByRole('toolbar', { name: '展开的格式工具栏' });
  expect(within(toolbar).getByText('已选择 2 字')).toBeTruthy();
  const collapse = screen.getByRole('button', { name: '工具栏切换' });
  expect(document.getElementById(collapse.getAttribute('aria-controls')!)?.contains(toolbar)).toBe(
    true
  );
  expect(vi.mocked(invokeOffice).mock.calls.some(([op]) => op === 'transact')).toBe(false);
  fireEvent.click(within(toolbar).getByRole('button', { name: '斜体' }));
  fireEvent.click(within(toolbar).getByRole('button', { name: '下划线' }));
  await chooseWordToolbar('简约工具栏');
  expect(screen.queryByRole('toolbar', { name: '展开的格式工具栏' })).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: '工具栏切换' }));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          { type: 'setRunStyle', blockId: 'p1', start: 2, count: 2, italic: true },
          { type: 'setRunStyle', blockId: 'p1', start: 2, count: 2, underline: true }
        ]
      }),
      expect.any(String)
    )
  );
});

it('stages clear-format for exactly the selected Unicode text and supports undo before saving', async () => {
  view.result!.inspect!.blocks = [
    {
      blockId: 'p1',
      type: 'paragraph',
      text: 'A😀重点结束',
      editable: true,
      textBaseFormat: { bold: false, textColor: '#223344' },
      format: { bold: true, textColor: '#ff0000' },
      runs: [{ text: 'A😀重点结束', format: { bold: true, textColor: '#ff0000' } }]
    }
  ];
  render(<OfficeDocumentEditor documentId="word" name="清除格式.docx" onClose={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.focus(editor);
  const range = document.createRange();
  range.setStart(editor.querySelector('span')!.firstChild!, 3);
  range.setEnd(editor.querySelector('span')!.firstChild!, 5);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  fireEvent.mouseUp(editor);
  fireEvent.click(screen.getByRole('button', { name: '清除格式' }));
  expect(editor.querySelectorAll('span')[1]?.style.fontWeight).toBe('400');
  fireEvent.click(screen.getByRole('button', { name: '撤销' }));
  expect(editor.querySelector('span')?.style.fontWeight).toBe('700');
  fireEvent.click(screen.getByRole('button', { name: '重做' }));
  expect(editor.querySelectorAll('span')[1]?.style.fontWeight).toBe('400');
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          { type: 'setRunStyle', blockId: 'p1', start: 2, count: 2, clearFormatting: true }
        ]
      }),
      expect.any(String)
    )
  );
});

it('keeps the default three rows compact and remembers expansion only in its document and task', async () => {
  const mount = (scope: string, documentId = 'word') =>
    render(
      <EditorDraftScope.Provider value={scope}>
        <OfficeDocumentEditor documentId={documentId} name="格式.docx" onClose={() => {}} />
      </EditorDraftScope.Provider>
    );
  let mounted = mount('format:a');
  await chooseWordToolbar('专业工具栏');
  expect(screen.getByRole('toolbar', { name: '展开的格式工具栏' })).toBeTruthy();
  mounted.unmount();
  mounted = mount('format:b');
  await screen.findByRole('button', { name: '工具栏切换' });
  expect(screen.queryByRole('toolbar', { name: '展开的格式工具栏' })).toBeNull();
  expect(screen.queryByRole('tablist', { name: 'Word 工具栏' })).toBeNull();
  mounted.unmount();
  view = { ...view, documentId: 'other-word' };
  mounted = mount('format:a', 'other-word');
  await screen.findByRole('button', { name: '工具栏切换' });
  mounted.unmount();
  view = { ...view, documentId: 'word' };
  mount('format:a');
  await screen.findByRole('toolbar', { name: '展开的格式工具栏' });
  expect(vi.mocked(invokeOffice).mock.calls.some(([op]) => op === 'transact')).toBe(false);
});

it.each(['Backspace', 'Delete', 'cut'])(
  'merges a native multi-paragraph selection with %s and restores the caret',
  async (action) => {
    view.result!.inspect!.blocks = ['前😀删除', '', '删除后文'].map((text, index) => ({
      blockId: `p${index + 1}`,
      type: 'paragraph' as const,
      text,
      editable: true
    }));
    const initial = view;
    vi.mocked(invokeOffice).mockImplementation(async (operation) => {
      if (operation === 'transact')
        view = {
          ...view,
          version: 2,
          digest: 'word-2',
          result: {
            inspect: {
              kind: 'docx',
              blocks: [{ blockId: 'p1', type: 'paragraph', text: '前😀后文', editable: true }]
            }
          }
        };
      if (operation === 'undo') view = { ...initial, version: 3, digest: 'word-3' };
      return view;
    });
    render(<OfficeDocumentEditor documentId="word" name="跨段.docx" onClose={() => {}} />);
    const first = await screen.findByRole('textbox', { name: '编辑第 1 段' });
    const last = screen.getByRole('textbox', { name: '编辑第 3 段' });
    first.focus();
    const range = document.createRange();
    range.setStart(first.querySelector('span')!.firstChild!, 3);
    range.setEnd(last.querySelector('span')!.firstChild!, 2);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    fireEvent(document, new Event('selectionchange'));
    const setData = vi.fn();
    if (action === 'cut') fireEvent.cut(first, { clipboardData: { setData } });
    else fireEvent.keyDown(first, { key: action });
    await waitFor(() =>
      expect(invokeOffice).toHaveBeenCalledWith(
        'transact',
        expect.objectContaining({
          commands: [
            {
              type: 'deleteParagraphRange',
              ranges: [
                { blockId: 'p1', start: 2, end: 4, expectedText: '前😀删除' },
                { blockId: 'p2', start: 0, end: 0, expectedText: '' },
                { blockId: 'p3', start: 0, end: 2, expectedText: '删除后文' }
              ]
            }
          ]
        }),
        expect.any(String)
      )
    );
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: '编辑第 1 段' }).textContent).toBe('前😀后文')
    );
    expect(screen.queryByRole('textbox', { name: '编辑第 2 段' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: '编辑第 1 段' }));
    expect(window.getSelection()!.isCollapsed).toBe(true);
    expect(window.getSelection()!.anchorOffset).toBe(3);
    if (action === 'cut') expect(setData).toHaveBeenCalledWith('text/plain', '删除\n\n删除');
    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    await screen.findByRole('textbox', { name: '编辑第 3 段' });
    expect(invokeOffice).toHaveBeenCalledWith('undo', expect.anything(), expect.any(String));
  }
);

it('does not delete a cross-paragraph selection containing a read-only paragraph', async () => {
  view.result!.inspect!.blocks = ['前文', '受保护', '后文'].map((text, index) => ({
    blockId: `p${index + 1}`,
    type: 'paragraph' as const,
    text,
    editable: index !== 1
  }));
  render(<OfficeDocumentEditor documentId="word" name="跨段.docx" onClose={() => {}} />);
  const first = await screen.findByRole('textbox', { name: '编辑第 1 段' }),
    last = screen.getByRole('textbox', { name: '编辑第 3 段' });
  first.focus();
  const range = document.createRange();
  range.setStart(first.querySelector('span')!.firstChild!, 1);
  range.setEnd(last.querySelector('span')!.firstChild!, 1);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  fireEvent.keyDown(first, { key: 'Delete' });
  expect(
    screen.getByText('此选区包含表格、图片或不可编辑内容，请分别选择文字后操作。')
  ).toBeTruthy();
  expect(vi.mocked(invokeOffice).mock.calls.some(([operation]) => operation === 'transact')).toBe(
    false
  );
});

it('does not steal focus from the conversation when a delayed paragraph deletion completes', async () => {
  view.result!.inspect!.blocks = ['前删', '删后'].map((text, index) => ({
    blockId: `p${index + 1}`,
    type: 'paragraph' as const,
    text,
    editable: true
  }));
  let finish!: (value: OfficeDocument) => void;
  vi.mocked(invokeOffice).mockImplementation(async (operation) =>
    operation === 'transact'
      ? new Promise<OfficeDocument>((resolve) => {
          finish = resolve;
        })
      : view
  );
  render(
    <>
      <input aria-label="对话输入" />
      <OfficeDocumentEditor documentId="word" name="跨段.docx" onClose={() => {}} />
    </>
  );
  const first = await screen.findByRole('textbox', { name: '编辑第 1 段' }),
    last = screen.getByRole('textbox', { name: '编辑第 2 段' });
  first.focus();
  const range = document.createRange();
  range.setStart(first.querySelector('span')!.firstChild!, 1);
  range.setEnd(last.querySelector('span')!.firstChild!, 1);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  fireEvent.keyDown(first, { key: 'Delete' });
  await waitFor(() => expect(finish).toBeTypeOf('function'));
  const input = screen.getByRole('textbox', { name: '对话输入' });
  input.focus();
  await act(async () => {
    view = {
      ...view,
      version: 2,
      digest: 'word-2',
      result: {
        inspect: {
          kind: 'docx',
          blocks: [{ blockId: 'p1', type: 'paragraph', text: '前后', editable: true }]
        }
      }
    };
    finish(view);
  });
  await waitFor(() =>
    expect(screen.getByRole('textbox', { name: '编辑第 1 段' }).textContent).toBe('前后')
  );
  expect(document.activeElement).toBe(input);
});

it.each([
  ['新😀', ['前😀新😀后文'], 4],
  ['新😀\r\n\r\n末行', ['前😀新😀', '', '末行后文'], 2],
  ['新\n', ['前😀新', '后文'], 0]
])(
  'replaces a cross-paragraph selection with pasted text %j and restores its scalar caret',
  async (pasted, expected, caret) => {
    view.result!.inspect!.blocks = ['前😀删除', '', '删除后文'].map((text, index) => ({
      blockId: `p${index + 1}`,
      type: 'paragraph' as const,
      text,
      editable: true
    }));
    const initial = view;
    vi.mocked(invokeOffice).mockImplementation(async (operation) => {
      if (operation === 'transact')
        view = {
          ...view,
          version: 2,
          digest: 'word-2',
          result: {
            inspect: {
              kind: 'docx',
              blocks: expected.map((text, index) => ({
                blockId: index ? `p${index + 3}` : 'p1',
                type: 'paragraph' as const,
                text,
                editable: true
              }))
            }
          }
        };
      if (operation === 'undo') view = { ...initial, version: 3, digest: 'word-3' };
      return view;
    });
    render(<OfficeDocumentEditor documentId="word" name="跨段粘贴.docx" onClose={() => {}} />);
    const first = await screen.findByRole('textbox', { name: '编辑第 1 段' }),
      last = screen.getByRole('textbox', { name: '编辑第 3 段' });
    first.focus();
    const range = document.createRange();
    range.setStart(first.querySelector('span')!.firstChild!, 3);
    range.setEnd(last.querySelector('span')!.firstChild!, 2);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    fireEvent(document, new Event('selectionchange'));
    const getData = vi.fn((type) => (type === 'text/plain' ? pasted : ''));
    fireEvent.paste(first, { clipboardData: { getData } });
    await waitFor(() =>
      expect(invokeOffice).toHaveBeenCalledWith(
        'transact',
        expect.objectContaining({
          commands: [
            {
              type: 'replaceParagraphRange',
              text: pasted.replace(/\r\n?/g, '\n'),
              ranges: [
                { blockId: 'p1', start: 2, end: 4, expectedText: '前😀删除' },
                { blockId: 'p2', start: 0, end: 0, expectedText: '' },
                { blockId: 'p3', start: 0, end: 2, expectedText: '删除后文' }
              ]
            }
          ]
        }),
        expect.any(String)
      )
    );
    await waitFor(() =>
      expect(
        screen.getAllByRole('textbox', { name: /编辑第 .* 段/ }).map((e) => e.textContent)
      ).toEqual(expected)
    );
    expect(document.activeElement).toBe(
      screen.getByRole('textbox', { name: `编辑第 ${expected.length} 段` })
    );
    const selection = window.getSelection()!;
    const before = document.createRange();
    before.selectNodeContents(document.activeElement!);
    before.setEnd(selection.anchorNode!, selection.anchorOffset);
    expect([...before.toString()].length).toBe(caret);
    fireEvent.keyDown(document.activeElement!, { key: 'z', metaKey: true });
    await waitFor(() =>
      expect(
        screen.getAllByRole('textbox', { name: /编辑第 .* 段/ }).map((e) => e.textContent)
      ).toEqual(['前😀删除', '', '删除后文'])
    );
  }
);

it('does not treat an image-only clipboard as a request to erase selected paragraphs', async () => {
  view.result!.inspect!.blocks = ['前文', '后文'].map((text, index) => ({
    blockId: `p${index + 1}`,
    type: 'paragraph' as const,
    text,
    editable: true
  }));
  render(<OfficeDocumentEditor documentId="word" name="跨段粘贴.docx" onClose={() => {}} />);
  const first = await screen.findByRole('textbox', { name: '编辑第 1 段' }),
    last = screen.getByRole('textbox', { name: '编辑第 2 段' });
  first.focus();
  const range = document.createRange();
  range.setStart(first.querySelector('span')!.firstChild!, 1);
  range.setEnd(last.querySelector('span')!.firstChild!, 1);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  fireEvent.paste(first, { clipboardData: { getData: () => '' } });
  expect(vi.mocked(invokeOffice).mock.calls.some(([operation]) => operation === 'transact')).toBe(
    false
  );
  expect(first.textContent).toBe('前文');
  expect(last.textContent).toBe('后文');
});

it('replaces a cross-paragraph selection with one native paragraph boundary on Enter', async () => {
  view.result!.inspect!.blocks = ['前删', '删后'].map((text, index) => ({
    blockId: `p${index + 1}`,
    type: 'paragraph' as const,
    text,
    editable: true
  }));
  vi.mocked(invokeOffice).mockImplementation(async (operation) => {
    if (operation === 'transact')
      view = {
        ...view,
        version: 2,
        digest: 'word-2',
        result: {
          inspect: {
            kind: 'docx',
            blocks: [
              { blockId: 'p1', type: 'paragraph', text: '前', editable: true },
              { blockId: 'p3', type: 'paragraph', text: '后', editable: true }
            ]
          }
        }
      };
    return view;
  });
  render(<OfficeDocumentEditor documentId="word" name="跨段.docx" onClose={() => {}} />);
  const first = await screen.findByRole('textbox', { name: '编辑第 1 段' }),
    last = screen.getByRole('textbox', { name: '编辑第 2 段' });
  first.focus();
  const range = document.createRange();
  range.setStart(first.querySelector('span')!.firstChild!, 1);
  range.setEnd(last.querySelector('span')!.firstChild!, 1);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  fireEvent.keyDown(first, { key: 'Enter' });
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          {
            type: 'replaceParagraphRange',
            text: '\n',
            ranges: [
              { blockId: 'p1', start: 1, end: 2, expectedText: '前删' },
              { blockId: 'p2', start: 0, end: 1, expectedText: '删后' }
            ]
          }
        ]
      }),
      expect.any(String)
    )
  );
  await waitFor(() =>
    expect(
      screen.getAllByRole('textbox', { name: /编辑第 .* 段/ }).map((e) => e.textContent)
    ).toEqual(['前', '后'])
  );
  expect(document.activeElement).toBe(screen.getByRole('textbox', { name: '编辑第 2 段' }));
  expect(window.getSelection()!.anchorOffset).toBe(0);
});

function selectParagraphRange(first: HTMLElement, last: HTMLElement) {
  first.focus();
  const range = document.createRange();
  range.setStart(first.querySelector('span')!.firstChild!, 3);
  range.setEnd(last.querySelector('span')!.firstChild!, 2);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  fireEvent(document, new Event('selectionchange'));
}

it('stages cross-paragraph typing immediately and retains subsequent keystrokes without a network round trip', async () => {
  view.result!.inspect!.blocks = ['前😀删除', '删除后文'].map((text, index) => ({
    blockId: `p${index + 1}`,
    type: 'paragraph',
    text,
    editable: true
  }));
  render(<OfficeDocumentEditor documentId="word" name="选区输入.docx" onClose={() => {}} />);
  const first = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.click(screen.getByRole('checkbox', { name: '自动保存' }));
  selectParagraphRange(first, screen.getByRole('textbox', { name: '编辑第 2 段' }));
  const input = new InputEvent('beforeinput', {
    bubbles: true,
    cancelable: true,
    inputType: 'insertText',
    data: '新😀'
  });
  fireEvent(first, input);
  expect(input.defaultPrevented).toBe(true);
  expect(
    screen.getAllByRole('textbox', { name: /编辑第 .* 段/ }).map((e) => e.textContent)
  ).toEqual(['前😀新😀后文']);
  const caret = document.createRange();
  caret.selectNodeContents(first);
  caret.setEnd(window.getSelection()!.anchorNode!, window.getSelection()!.anchorOffset);
  expect([...caret.toString()].length).toBe(4);
  first.textContent = '前😀新😀续写后文';
  restoreWordRange(first, { start: 6, count: 0 });
  fireEvent.input(first);
  expect(first.textContent).toBe('前😀新😀续写后文');
  expect(within(screen.getByLabelText('文档状态栏')).getByText('8 字')).toBeTruthy();
  expect(invokeOffice).not.toHaveBeenCalledWith('transact', expect.anything(), expect.anything());
  fireEvent.keyDown(first, { key: 'z', metaKey: true });
  await waitFor(() => expect(first.textContent).toBe('前😀新😀后文'));
  fireEvent.keyDown(first, { key: 'z', metaKey: true });
  await waitFor(() =>
    expect(
      screen.getAllByRole('textbox', { name: /编辑第 .* 段/ }).map((e) => e.textContent)
    ).toEqual(['前😀删除', '删除后文'])
  );
});

it.each(['中文😀', ''])(
  'commits a cross-paragraph IME session once, or cancels without changing the document (%s)',
  async (committed) => {
    view.result!.inspect!.blocks = ['前😀删除', '删除后文'].map((text, index) => ({
      blockId: `p${index + 1}`,
      type: 'paragraph',
      text,
      editable: true
    }));
    render(
      <OfficeDocumentEditor
        documentId="word"
        name="选区输入.docx"
        onClose={() => {}}
        onRequestAgentEdits={vi.fn()}
      />
    );
    const first = await screen.findByRole('textbox', { name: '编辑第 1 段' });
    fireEvent.click(screen.getByRole('checkbox', { name: '自动保存' }));
    selectParagraphRange(first, screen.getByRole('textbox', { name: '编辑第 2 段' }));
    expect(screen.getByRole('toolbar', { name: '选中文字操作' })).toBeTruthy();
    fireEvent.compositionStart(first);
    fireEvent(document, new Event('selectionchange'));
    expect(screen.queryByRole('toolbar', { name: '选中文字操作' })).toBeNull();
    first.textContent = '前😀zhongwen';
    fireEvent.input(first, {
      inputType: 'insertCompositionText',
      data: 'zhongwen',
      isComposing: true
    });
    expect(screen.getByRole('textbox', { name: '编辑第 2 段' }).textContent).toBe('删除后文');
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
    fireEvent.compositionEnd(first, { data: committed });
    if (committed) {
      expect(
        screen.getAllByRole('textbox', { name: /编辑第 .* 段/ }).map((e) => e.textContent)
      ).toEqual(['前😀中文😀后文']);
      fireEvent.input(first, { inputType: 'insertFromComposition', data: committed });
      fireEvent.click(await screen.findByRole('button', { name: '保存' }));
      await waitFor(() =>
        expect(invokeOffice).toHaveBeenCalledWith(
          'transact',
          expect.objectContaining({
            commands: [
              {
                type: 'replaceParagraphRange',
                text: committed,
                ranges: [
                  { blockId: 'p1', start: 2, end: 4, expectedText: '前😀删除' },
                  { blockId: 'p2', start: 0, end: 2, expectedText: '删除后文' }
                ]
              }
            ]
          }),
          expect.any(String)
        )
      );
    } else {
      expect(
        screen.getAllByRole('textbox', { name: /编辑第 .* 段/ }).map((e) => e.textContent)
      ).toEqual(['前😀删除', '删除后文']);
      expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
    }
  }
);

function gridFixture() {
  view = {
    ...view,
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 's1',
            name: '数据',
            rowCount: 60,
            columnCount: 5,
            cells: [
              { cell: 'A1', value: '原值' },
              { cell: 'B1', value: '6', formula: '3*2', calculation: 'calculated' }
            ]
          }
        ]
      }
    }
  };
}

it('renders fill across merged spreadsheet cells with vertical alignment', async () => {
  gridFixture();
  const sheet = view.result!.inspect!.sheets![0]!;
  sheet.rowCount = 2;
  sheet.columnCount = 2;
  sheet.mergedCells = ['B1:B2'];
  sheet.cells = [
    {
      cell: 'B1',
      value: '合并内容',
      format: { vertical: 'center', fillColor: '#ff0000' }
    },
    { cell: 'B2', value: '', format: { fillColor: '#ff0000' } }
  ];
  render(<OfficeDocumentEditor documentId="word" name="合并单元格.xlsx" onClose={() => {}} />);
  const cell = await screen.findByRole('gridcell', { name: '数据 B1 单元格' });
  expect((cell as HTMLElement).style.verticalAlign).toBe('middle');
  expect((cell as HTMLElement).style.backgroundColor).toMatch(/#ff0000|255,\s*0,\s*0/i);
  expect(cell.querySelector('[data-cell]')?.getAttribute('style')).not.toContain('background');
  expect(cell.getAttribute('rowspan')).toBe('2');
  expect(cell.getAttribute('colspan')).toBe('1');
});

it('spans a merged cell only over the visible rows', async () => {
  // Row 2 is hidden, so the grid never renders it; a merge down A1:A3 must
  // span the two visible rows, not the three in the stored range.
  gridFixture();
  const sheet = view.result!.inspect!.sheets![0]!;
  sheet.rowCount = 3;
  sheet.columnCount = 1;
  sheet.mergedCells = ['A1:A3'];
  sheet.hiddenRows = [2];
  sheet.cells = [{ cell: 'A1', value: '合并内容' }];
  render(<OfficeDocumentEditor documentId="word" name="合并单元格.xlsx" onClose={() => {}} />);
  const cell = await screen.findByRole('gridcell', { name: '数据 A1 单元格' });
  expect(cell.getAttribute('rowspan')).toBe('2');
});

it('flags a partially loaded grid cell with a title so the editor explains why it is locked', async () => {
  gridFixture();
  const sheet = view.result!.inspect!.sheets![0]!;
  sheet.rowCount = 1;
  sheet.columnCount = 1;
  sheet.cells = [{ cell: 'A1', value: '长文本', truncated: true }];
  render(<OfficeDocumentEditor documentId="word" name="截断.xlsx" onClose={() => {}} />);
  const cell = await screen.findByRole('gridcell', { name: '数据 A1 单元格' });
  // The disabled input cannot show a tooltip, so the cell carries the reason.
  expect(cell.getAttribute('title')).toBe('内容未完整载入');
});

it('anchors a merged cell on the first visible row when its top row is hidden', async () => {
  // The merge's stored top-left (A1) sits on a hidden row, so the value must
  // render on the first visible row (A2) instead of vanishing.
  gridFixture();
  const sheet = view.result!.inspect!.sheets![0]!;
  sheet.rowCount = 3;
  sheet.columnCount = 1;
  sheet.mergedCells = ['A1:A3'];
  sheet.hiddenRows = [1];
  sheet.cells = [{ cell: 'A1', value: '合并内容' }];
  render(<OfficeDocumentEditor documentId="word" name="合并单元格.xlsx" onClose={() => {}} />);
  const cell = await screen.findByRole('gridcell', { name: '数据 A2 单元格' });
  expect(cell.getAttribute('rowspan')).toBe('2');
});

it('strikes through a cell whose font carries the strike style', async () => {
  gridFixture();
  const sheet = view.result!.inspect!.sheets![0]!;
  sheet.rowCount = 1;
  sheet.columnCount = 1;
  sheet.cells = [{ cell: 'A1', value: '已作废', format: { strike: true } }];
  render(<OfficeDocumentEditor documentId="word" name="删除线.xlsx" onClose={() => {}} />);
  const cell = await screen.findByRole('gridcell', { name: '数据 A1 单元格' });
  expect(cell.querySelector('[data-cell]')?.getAttribute('style')).toContain('line-through');
});

it('shrinks a shrinkToFit cell onto one line at a smaller size', async () => {
  gridFixture();
  const sheet = view.result!.inspect!.sheets![0]!;
  sheet.rowCount = 1;
  sheet.columnCount = 1;
  sheet.cells = [
    { cell: 'A1', value: '一段很长的文字', format: { shrinkToFit: true, fontSizePt: 20 } }
  ];
  render(<OfficeDocumentEditor documentId="word" name="收缩.xlsx" onClose={() => {}} />);
  const cell = await screen.findByRole('gridcell', { name: '数据 A1 单元格' });
  const input = cell.querySelector('[data-cell]') as HTMLInputElement;
  // The stored 20pt font scales a step down and stays single-line.
  expect(input.style.fontSize).toBe('17pt');
  expect(input.style.whiteSpace).toBe('nowrap');
  expect(input.tagName).toBe('INPUT');
});

it('indents a cell whose alignment carries an indent level', async () => {
  gridFixture();
  const sheet = view.result!.inspect!.sheets![0]!;
  sheet.rowCount = 1;
  sheet.columnCount = 1;
  sheet.cells = [{ cell: 'A1', value: '缩进', format: { indent: 2 } }];
  render(<OfficeDocumentEditor documentId="word" name="缩进.xlsx" onClose={() => {}} />);
  const cell = await screen.findByRole('gridcell', { name: '数据 A1 单元格' });
  expect(cell.querySelector('[data-cell]')?.getAttribute('style')).toContain(
    'padding-inline-start'
  );
});

it('double-underlines a cell whose font carries the double underline', async () => {
  gridFixture();
  const sheet = view.result!.inspect!.sheets![0]!;
  sheet.rowCount = 1;
  sheet.columnCount = 1;
  sheet.cells = [{ cell: 'A1', value: '合计', format: { doubleUnderline: true } }];
  render(<OfficeDocumentEditor documentId="word" name="双下划线.xlsx" onClose={() => {}} />);
  const cell = await screen.findByRole('gridcell', { name: '数据 A1 单元格' });
  expect(cell.querySelector('[data-cell]')?.getAttribute('style')).toContain('underline double');
});

it('lays a cell out right-to-left when its reading order is RTL', async () => {
  gridFixture();
  const sheet = view.result!.inspect!.sheets![0]!;
  sheet.rowCount = 1;
  sheet.columnCount = 1;
  sheet.cells = [{ cell: 'A1', value: 'שלום', format: { readingOrder: 2 } }];
  render(<OfficeDocumentEditor documentId="word" name="阅读顺序.xlsx" onClose={() => {}} />);
  const cell = await screen.findByRole('gridcell', { name: '数据 A1 单元格' });
  expect(cell.querySelector('[data-cell]')?.getAttribute('style')).toContain('direction: rtl');
});

it('draws a cell diagonal rule on the cell surface', async () => {
  gridFixture();
  const sheet = view.result!.inspect!.sheets![0]!;
  sheet.rowCount = 1;
  sheet.columnCount = 1;
  sheet.cells = [{ cell: 'A1', value: '斜线', format: { diagonalBorder: 'up' } }];
  render(<OfficeDocumentEditor documentId="word" name="对角边框.xlsx" onClose={() => {}} />);
  const cell = await screen.findByRole('gridcell', { name: '数据 A1 单元格' });
  expect((cell as HTMLElement).style.backgroundImage).toContain('linear-gradient');
});

it('paints a cell fill pattern over its background colour', async () => {
  gridFixture();
  const sheet = view.result!.inspect!.sheets![0]!;
  sheet.rowCount = 1;
  sheet.columnCount = 1;
  sheet.cells = [
    { cell: 'A1', value: '条纹', format: { fillColor: '#ffeeaa', fillPattern: 'lightDown' } }
  ];
  render(<OfficeDocumentEditor documentId="word" name="图案填充.xlsx" onClose={() => {}} />);
  const cell = await screen.findByRole('gridcell', { name: '数据 A1 单元格' });
  expect((cell as HTMLElement).style.backgroundColor).toMatch(/#ffeeaa|255,\s*238,\s*170/i);
  expect((cell as HTMLElement).style.backgroundImage).toContain('repeating-linear-gradient');
});

it('blanks zero-valued cells when the sheet hides zeros', async () => {
  gridFixture();
  const sheet = view.result!.inspect!.sheets![0]!;
  sheet.rowCount = 1;
  sheet.columnCount = 2;
  sheet.showZeros = false;
  sheet.cells = [
    { cell: 'A1', value: '0', rawValue: '0', displayValue: '0' },
    { cell: 'B1', value: '5', rawValue: '5', displayValue: '5' }
  ];
  render(<OfficeDocumentEditor documentId="word" name="隐藏零值.xlsx" onClose={() => {}} />);
  const zero = await screen.findByRole('gridcell', { name: '数据 A1 单元格' });
  const five = screen.getByRole('gridcell', { name: '数据 B1 单元格' });
  expect((zero.querySelector('[data-cell]') as HTMLInputElement).value).toBe('');
  expect((five.querySelector('[data-cell]') as HTMLInputElement).value).toBe('5');
});

it('shows a cell formula instead of its result when the sheet shows formulas', async () => {
  gridFixture();
  const sheet = view.result!.inspect!.sheets![0]!;
  sheet.rowCount = 1;
  sheet.columnCount = 1;
  sheet.showFormulas = true;
  sheet.cells = [
    { cell: 'A1', value: '6', displayValue: '6', formula: '3*2', calculation: 'calculated' }
  ];
  render(<OfficeDocumentEditor documentId="word" name="显示公式.xlsx" onClose={() => {}} />);
  const cell = await screen.findByRole('gridcell', { name: '数据 A1 单元格' });
  expect((cell.querySelector('[data-cell]') as HTMLInputElement).value).toBe('=3*2');
});

it('drops the row and column headers when the sheet hides them', async () => {
  gridFixture();
  const sheet = view.result!.inspect!.sheets![0]!;
  sheet.rowCount = 1;
  sheet.columnCount = 1;
  sheet.showRowColHeaders = false;
  sheet.cells = [{ cell: 'A1', value: '无表头' }];
  render(<OfficeDocumentEditor documentId="word" name="隐藏表头.xlsx" onClose={() => {}} />);
  await screen.findByRole('gridcell', { name: '数据 A1 单元格' });
  expect(document.querySelector('.office-grid-column-head')).toBeNull();
  expect(document.querySelector('th[scope="row"]')).toBeNull();
});

it('lays the whole sheet out right-to-left when the sheet is right-to-left', async () => {
  gridFixture();
  const sheet = view.result!.inspect!.sheets![0]!;
  sheet.rowCount = 1;
  sheet.columnCount = 1;
  sheet.rightToLeft = true;
  sheet.cells = [{ cell: 'A1', value: 'RTL' }];
  render(<OfficeDocumentEditor documentId="word" name="从右到左.xlsx" onClose={() => {}} />);
  const grid = await screen.findByRole('grid', { name: '数据 工作表' });
  expect((grid as HTMLElement).style.direction).toBe('rtl');
});

it('starts the grid at the zoom the sheet saved', async () => {
  gridFixture();
  const sheet = view.result!.inspect!.sheets![0]!;
  sheet.rowCount = 1;
  sheet.columnCount = 1;
  sheet.zoomScale = 150;
  sheet.cells = [{ cell: 'A1', value: '放大' }];
  render(<OfficeDocumentEditor documentId="word" name="缩放.xlsx" onClose={() => {}} />);
  const canvas = (await screen.findByRole('grid', { name: '数据 工作表' })).closest(
    '.office-sheet-canvas'
  ) as HTMLElement;
  expect(canvas.style.zoom).toBe('1.5');
});

it('shows the engine read-only reason for a sheet that carries a pivot table', async () => {
  gridFixture();
  const sheet = view.result!.inspect!.sheets![0]!;
  sheet.editable = false;
  sheet.readOnlyCode = 'structured_workbook';
  sheet.readOnlyReason = '此工作表含数据透视表，暂为只读。';
  sheet.pivots = [
    { name: 'PivotTable1', ref: 'A3:B6', cacheId: 'xl/pivotCache/pivotCacheDefinition1.xml' }
  ];
  render(<OfficeDocumentEditor documentId="word" name="透视表.xlsx" onClose={() => {}} />);
  expect(await screen.findByText('此工作表含数据透视表，暂为只读。')).toBeTruthy();
});

it('keeps a pivot-only sheet editable outside the pivot output range', async () => {
  gridFixture();
  const sheet = view.result!.inspect!.sheets![0]!;
  sheet.editable = true;
  sheet.pivotReadOnly = true;
  sheet.pivotRanges = ['A3:B6'];
  sheet.pivots = [
    { name: 'PivotTable1', ref: 'A3:B6', cacheId: 'xl/pivotCache/pivotCacheDefinition1.xml' }
  ];
  render(<OfficeDocumentEditor documentId="word" name="透视表.xlsx" onClose={() => {}} />);
  await screen.findByRole('gridcell', { name: '数据 A1 单元格' });
  // A1 is outside the pivot output: the cell input is enabled.
  expect((gridCell('A1').querySelector('input') as HTMLInputElement | null)?.disabled).toBe(false);
  // A3 is inside A3:B6: the cell input is disabled.
  expect((gridCell('A3').querySelector('input') as HTMLInputElement | null)?.disabled).toBe(true);
  expect(await screen.findByText('透视表的输出区域为只读，其余单元格可正常编辑。')).toBeTruthy();
});

it('summarises a pivot table source and fields above the grid', async () => {
  gridFixture();
  const sheet = view.result!.inspect!.sheets![0]!;
  sheet.editable = false;
  sheet.readOnlyCode = 'structured_workbook';
  sheet.readOnlyReason = '此工作表含数据透视表，暂为只读。';
  sheet.pivots = [
    {
      name: 'PivotTable1',
      ref: 'A3:B6',
      cacheId: 'xl/pivotCache/pivotCacheDefinition1.xml',
      summary: {
        source: 'Data!A1:C20',
        rows: [{ name: '地区', field: 0 }],
        columns: [{ name: '季度', field: 1 }],
        values: [{ name: '求和项:金额', field: 2 }]
      }
    }
  ];
  render(<OfficeDocumentEditor documentId="word" name="透视表.xlsx" onClose={() => {}} />);
  const summary = await screen.findByLabelText('数据透视表');
  expect(within(summary).getByText('Data!A1:C20')).toBeTruthy();
  expect(within(summary).getByText('地区')).toBeTruthy();
  expect(within(summary).getByText('季度')).toBeTruthy();
  expect(within(summary).getByText('求和项:金额')).toBeTruthy();
});

function gridCell(address: string) {
  return screen.getByLabelText(`数据 ${address} 单元格`, { selector: '[role="gridcell"]' });
}
function pointCell(address: string) {
  fireEvent.pointerDown(gridCell(address), { pointerId: 1, button: 0, buttons: 1 });
  fireEvent.pointerUp(gridCell(address), { pointerId: 1, button: 0, buttons: 0 });
}

it('applies a conditional format from the Data menu dialog', async () => {
  gridFixture();
  vi.mocked(fetchOfficeCapabilities).mockResolvedValue({
    formatCapabilities: [{ format: 'xlsx', commands: ['setConditionalFormat'] }]
  } as Awaited<ReturnType<typeof fetchOfficeCapabilities>>);
  render(<OfficeDocumentEditor documentId="word" name="条件格式.xlsx" onClose={() => {}} />);
  await screen.findByRole('gridcell', { name: '数据 A1 单元格' });
  pointCell('A1');
  fireEvent.click(screen.getByRole('button', { name: '表格菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '数据' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '条件格式' }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.change(within(dialog).getByRole('textbox', { name: '值' }), {
    target: { value: '100' }
  });
  fireEvent.change(within(dialog).getByRole('textbox', { name: '填充色' }), {
    target: { value: '#FF0000' }
  });
  fireEvent.click(within(dialog).getByRole('button', { name: '确定' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          {
            type: 'setConditionalFormat',
            sheetId: 's1',
            range: 'A1:A1',
            rule: { operator: 'greaterThan', value1: '100', fill: '#FF0000' }
          }
        ]
      }),
      expect.anything()
    )
  );
});
it('selects and drags Excel cells without entering text editors, and annotates the canonical region', async () => {
  gridFixture();
  const request = vi.fn();
  render(<AnnotationHarness name="台账.xlsx" onRequest={request} />);
  await screen.findByRole('gridcell', { name: '数据 A1 单元格' });
  expect(screen.queryByRole('button', { name: /给 数据.*添加批注/ })).toBeNull();
  pointCell('B3');
  expect(document.activeElement).toBe(gridCell('B3'));
  expect((screen.getByRole('textbox', { name: '数据 B3' }) as HTMLInputElement).readOnly).toBe(
    true
  );
  fireEvent.pointerDown(gridCell('B3'), { pointerId: 1, button: 0, buttons: 1 });
  fireEvent.pointerEnter(gridCell('A1'), { pointerId: 1, buttons: 1 });
  fireEvent.pointerUp(gridCell('A1'), { pointerId: 1 });
  expect((screen.getByRole('textbox', { name: '跳转到单元格' }) as HTMLInputElement).value).toBe(
    'A1:B3'
  );
  expect(
    screen.getAllByRole('gridcell').filter((cell) => cell.getAttribute('aria-selected') === 'true')
  ).toHaveLength(6);
  fireEvent.click(screen.getByRole('button', { name: '给 数据 · A1:B3 添加批注' }));
  const panel = await screen.findByRole('region', { name: '文档批注' });
  fireEvent.change(within(panel).getByRole('textbox'), { target: { value: '核对这六格' } });
  fireEvent.click(within(panel).getByRole('button', { name: '添加到对话' }));
  expect(request).toHaveBeenCalledWith(
    expect.objectContaining({ sheetId: 's1', range: 'A1:B3' }),
    expect.any(Array)
  );
  expect(vi.mocked(invokeOffice).mock.calls.some(([operation]) => operation === 'transact')).toBe(
    false
  );
});
it('extends and shrinks an Excel range on consecutive Shift arrows while retaining the anchor', async () => {
  gridFixture();
  render(<OfficeDocumentEditor documentId="word" name="台账.xlsx" onClose={() => {}} />);
  await screen.findByRole('gridcell', { name: '数据 A1 单元格' });
  pointCell('A1');
  for (const key of ['ArrowRight', 'ArrowRight', 'ArrowDown'])
    fireEvent.keyDown(document.activeElement!, { key, shiftKey: true });
  expect(document.activeElement).toBe(gridCell('C2'));
  expect((screen.getByRole('textbox', { name: '跳转到单元格' }) as HTMLInputElement).value).toBe(
    'A1:C2'
  );
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowLeft', shiftKey: true });
  expect(document.activeElement).toBe(gridCell('B2'));
  expect((screen.getByRole('textbox', { name: '跳转到单元格' }) as HTMLInputElement).value).toBe(
    'A1:B2'
  );
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(document.activeElement).toBe(gridCell('A1'));
  expect((screen.getByRole('textbox', { name: '跳转到单元格' }) as HTMLInputElement).value).toBe(
    'A1'
  );
}, 60_000);
it('skips hidden Excel rows when extending a selection or leaving a cell editor', async () => {
  gridFixture();
  view.result!.inspect!.sheets![0]!.hiddenRows = [2, 3];
  render(<OfficeDocumentEditor documentId="word" name="台账.xlsx" onClose={() => {}} />);
  await screen.findByRole('gridcell', { name: '数据 A1 单元格' });
  pointCell('A1');

  fireEvent.keyDown(gridCell('A1'), { key: 'ArrowDown', shiftKey: true });
  expect(document.activeElement).toBe(gridCell('A4'));
  expect(screen.getByRole('textbox', { name: '跳转到单元格' })).toHaveProperty('value', 'A1:A4');
  fireEvent.keyDown(gridCell('A4'), { key: 'ArrowUp', shiftKey: true });
  expect(document.activeElement).toBe(gridCell('A1'));

  fireEvent.keyDown(gridCell('A1'), { key: 'F2' });
  const editor = screen.getByRole('textbox', { name: '数据 A1' });
  expect(document.activeElement).toBe(editor);
  fireEvent.keyDown(editor, { key: 'Enter' });
  expect(document.activeElement).toBe(gridCell('A4'));
  fireEvent.keyDown(gridCell('A4'), { key: 'Enter', shiftKey: true });
  expect(document.activeElement).toBe(gridCell('A1'));
}, 60_000);
it('uses F2 for editing, leaves caret arrows native, and cancels edits back to the selected cell', async () => {
  gridFixture();
  render(<OfficeDocumentEditor documentId="word" name="台账.xlsx" onClose={() => {}} />);
  const input = (await screen.findByRole('textbox', { name: '数据 B1' })) as HTMLInputElement;
  pointCell('B1');
  expect(input.value).toBe('6');
  fireEvent.keyDown(gridCell('B1'), { key: 'F2' });
  expect(document.activeElement).toBe(input);
  expect(input.readOnly).toBe(false);
  expect(input.value).toBe('=3*2');
  expect(fireEvent.keyDown(input, { key: 'ArrowLeft' })).toBe(true);
  expect(document.activeElement).toBe(input);
  fireEvent.change(input, { target: { value: '=3*4' } });
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(document.activeElement).toBe(gridCell('B1'));
  expect((screen.getByRole('textbox', { name: '单元格值或公式' }) as HTMLInputElement).value).toBe(
    '=3*2'
  );
  expect(input.readOnly).toBe(true);
  fireEvent.keyDown(gridCell('B1'), { key: '9' });
  expect(input.value).toBe('9');
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(document.activeElement).toBe(gridCell('B2'));
});
it('copies a selected rectangle as TSV and leaves native text paste alone in cell editing mode', async () => {
  gridFixture();
  render(<OfficeDocumentEditor documentId="word" name="台账.xlsx" onClose={() => {}} />);
  await screen.findByRole('gridcell', { name: '数据 A1 单元格' });
  pointCell('A1');
  fireEvent.keyDown(gridCell('A1'), { key: 'ArrowRight', shiftKey: true });
  const setData = vi.fn();
  fireEvent.copy(document.activeElement!, { clipboardData: { setData } });
  expect(setData).toHaveBeenCalledWith('text/plain', '原值\t=3*2\n');
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  fireEvent.paste(gridCell('A1'), { clipboardData: { getData: () => '粘贴值' } });
  expect((screen.getByRole('textbox', { name: '数据 A1' }) as HTMLInputElement).value).toBe(
    '粘贴值'
  );
  fireEvent.doubleClick(gridCell('A1'));
  expect(
    fireEvent.paste(document.activeElement!, { clipboardData: { getData: () => '单格\n换行' } })
  ).toBe(true);
});
it('moves keyboard focus through an Excel window boundary after the next cells load', async () => {
  gridFixture();
  vi.mocked(invokeOffice).mockImplementation(async (_operation, input) =>
    input.target
      ? {
          ...view,
          result: {
            inspect: {
              ...view.result!.inspect,
              sheets: [
                { ...view.result!.inspect!.sheets![0], window: input.target as never, cells: [] }
              ]
            }
          }
        }
      : view
  );
  render(<OfficeDocumentEditor documentId="word" name="台账.xlsx" onClose={() => {}} />);
  const address = await screen.findByRole('textbox', { name: '跳转到单元格' });
  fireEvent.change(address, { target: { value: 'A50' } });
  fireEvent.submit(address.closest('form')!);
  expect(document.activeElement).toBe(gridCell('A50'));
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
  await waitFor(() => expect(document.activeElement?.getAttribute('data-focus-cell')).toBe('A51'));
  expect((screen.getByRole('textbox', { name: '跳转到单元格' }) as HTMLInputElement).value).toBe(
    'A51'
  );
});

it('keeps a loaded partial sheet mounted while editing unsaved cells', async () => {
  gridFixture();
  const sheet = view.result!.inspect!.sheets![0]!;
  view.result!.inspect!.partial = true;
  const requests: unknown[] = [];
  vi.mocked(invokeOffice).mockImplementation(async (_operation, input) => {
    requests.push(input);
    return input.target
      ? {
          ...view,
          result: {
            inspect: {
              ...view.result!.inspect,
              sheets: [{ ...sheet, window: input.target as never }]
            }
          }
        }
      : view;
  });
  render(<OfficeDocumentEditor documentId="word" name="台账.xlsx" onClose={() => {}} />);
  await waitFor(() => expect(screen.queryByText('正在加载此区域…')).toBeNull());
  const input = await screen.findByRole('textbox', { name: '数据 B1' });
  const count = requests.length;
  pointCell('B1');
  fireEvent.keyDown(gridCell('B1'), { key: 'F2' });
  fireEvent.change(input, { target: { value: '' } });
  expect(screen.queryByText('正在加载此区域…')).toBeNull();
  fireEvent.change(screen.getByRole('textbox', { name: '数据 B1' }), { target: { value: '42' } });
  expect(screen.queryByText('正在加载此区域…')).toBeNull();
  expect(requests).toHaveLength(count);
  expect(screen.getByRole('textbox', { name: '数据 B1' })).toBe(input);
}, 60_000);

it('clears a selected Excel rectangle as one saved operation without entering text edit mode', async () => {
  gridFixture();
  render(<OfficeDocumentEditor documentId="word" name="台账.xlsx" onClose={() => {}} />);
  await screen.findByRole('gridcell', { name: '数据 A1 单元格' });
  pointCell('A1');
  fireEvent.keyDown(gridCell('A1'), { key: 'ArrowRight', shiftKey: true });
  fireEvent.keyDown(document.activeElement!, { key: 'Delete' });
  expect((screen.getByRole('textbox', { name: '数据 A1' }) as HTMLInputElement).value).toBe('');
  expect((screen.getByRole('textbox', { name: '数据 B1' }) as HTMLInputElement).value).toBe('');
  expect(document.activeElement).toBe(gridCell('B1'));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          { type: 'setRangeValues', sheetId: 's1', range: 'A1:B1', values: [[null, null]] }
        ]
      }),
      expect.any(String)
    )
  );
});

it.each(['Delete', 'Backspace', 'edit'])(
  'clears a formula cell using %s without writing a text value',
  async (method) => {
    gridFixture();
    render(<OfficeDocumentEditor documentId="word" name="台账.xlsx" onClose={() => {}} />);
    await screen.findByRole('gridcell', { name: '数据 B1 单元格' });
    pointCell('B1');
    if (method === 'edit') {
      fireEvent.doubleClick(gridCell('B1'));
      fireEvent.change(screen.getByRole('textbox', { name: '数据 B1' }), { target: { value: '' } });
    } else {
      fireEvent.keyDown(gridCell('B1'), { key: method });
    }
    expect((screen.getByRole('textbox', { name: '数据 B1' }) as HTMLInputElement).value).toBe('');
    fireEvent.click(await screen.findByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(invokeOffice).toHaveBeenCalledWith(
        'transact',
        expect.objectContaining({
          commands: [
            {
              type: 'setRangeValues',
              sheetId: 's1',
              range: method === 'Delete' ? 'B1:B1' : 'B1',
              values: [[null]]
            }
          ]
        }),
        expect.any(String)
      )
    );
  }
);

it('retains an Excel annotation draft when switching through an unselected worksheet', async () => {
  gridFixture();
  view.result!.inspect!.sheets!.push({ sheetId: 's2', name: '第二张', rowCount: 1, cells: [] });
  render(<AnnotationHarness name="台账.xlsx" onRequest={vi.fn()} />);
  await screen.findByRole('gridcell', { name: '数据 A1 单元格' });
  pointCell('A1');
  fireEvent.click(screen.getByRole('button', { name: '给 数据 · A1 添加批注' }));
  let panel = await screen.findByRole('region', { name: '文档批注' });
  fireEvent.change(within(panel).getByRole('textbox'), { target: { value: '返回后继续核对' } });
  fireEvent.click(screen.getByRole('tab', { name: '第二张' }));
  await waitFor(() => expect(screen.queryByRole('region', { name: '文档批注' })).toBeNull());
  fireEvent.click(screen.getByRole('tab', { name: '数据' }));
  fireEvent.click(screen.getByRole('button', { name: '给 数据 · A1 添加批注' }));
  panel = await screen.findByRole('region', { name: '文档批注' });
  expect((within(panel).getByRole('textbox') as HTMLTextAreaElement).value).toBe('返回后继续核对');
}, 60_000);

it('preserves embedded cell newlines while editing through the cell and formula bar', async () => {
  gridFixture();
  view.result!.inspect!.sheets![0].cells[0].value = 'first\nsecond';
  render(<OfficeDocumentEditor documentId="word" name="台账.xlsx" onClose={() => {}} />);
  await screen.findByRole('gridcell', { name: '数据 A1 单元格' });
  pointCell('A1');
  const cell = within(gridCell('A1')).getByRole('textbox', {
    name: '数据 A1'
  }) as HTMLTextAreaElement;
  expect(cell.tagName).toBe('TEXTAREA');
  expect(cell.value).toBe('first\nsecond');
  fireEvent.keyDown(gridCell('A1'), { key: 'F2' });
  fireEvent.change(cell, { target: { value: 'first\nsecond!' } });
  fireEvent.keyDown(cell, { key: 'Enter' });
  pointCell('A1');
  const formula = screen.getByRole('textbox', { name: '单元格值或公式' }) as HTMLTextAreaElement;
  expect(formula.tagName).toBe('TEXTAREA');
  expect(formula.value).toBe('first\nsecond!');
  fireEvent.change(formula, { target: { value: 'first!\nsecond!' } });
  fireEvent.keyDown(formula, { key: 'Enter' });
  expect(document.activeElement).toBe(gridCell('A1'));
  const setData = vi.fn();
  fireEvent.copy(gridCell('A1'), { clipboardData: { setData } });
  expect(setData).toHaveBeenCalledWith('text/plain', '"first!\nsecond!"\n');
}, 60_000);
it('does not erase selected Excel cells when an image-only clipboard is pasted', async () => {
  gridFixture();
  render(<OfficeDocumentEditor documentId="word" name="台账.xlsx" onClose={() => {}} />);
  await screen.findByRole('gridcell', { name: '数据 A1 单元格' });
  pointCell('A1');
  expect(
    fireEvent.paste(gridCell('A1'), { clipboardData: { getData: () => '', types: ['image/png'] } })
  ).toBe(true);
  expect((screen.getByRole('textbox', { name: '数据 A1' }) as HTMLInputElement).value).toBe('原值');
});
it('routes CR-only clipboard payloads through sheetPaste and preserves quoted CR values', async () => {
  gridFixture();
  render(<OfficeDocumentEditor documentId="word" name="台账.xlsx" onClose={() => {}} />);
  await screen.findByRole('gridcell', { name: '数据 A1 单元格' });
  pointCell('A1');
  fireEvent.paste(gridCell('A1'), { clipboardData: { getData: () => '"first\rsecond"\r""' } });
  expect((screen.getByRole('textbox', { name: '跳转到单元格' }) as HTMLInputElement).value).toBe(
    'A1:A2'
  );
  expect((screen.getByRole('textbox', { name: '数据 A1' }) as HTMLTextAreaElement).value).toBe(
    'first\nsecond'
  );
  expect((screen.getByRole('textbox', { name: '数据 A2' }) as HTMLInputElement).value).toBe('');
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(vi.mocked(invokeOffice).mock.calls.some(([operation]) => operation === 'transact')).toBe(
      true
    )
  );
  const transactCall = vi
    .mocked(invokeOffice)
    .mock.calls.find(([operation]) => operation === 'transact');
  expect(transactCall?.[1]).toMatchObject({
    commands: [
      {
        type: 'setRangeValues',
        sheetId: 's1',
        range: 'A1:A2',
        values: [['first\rsecond'], ['']]
      }
    ]
  });
});
it('excludes restored cells from earlier staged pastes without rewriting their original type', async () => {
  gridFixture();
  render(<OfficeDocumentEditor documentId="word" name="台账.xlsx" onClose={() => {}} />);
  await screen.findByRole('gridcell', { name: '数据 A1 单元格' });
  pointCell('A1');
  fireEvent.paste(gridCell('A1'), { clipboardData: { getData: () => '=1+1\r""' } });
  fireEvent.paste(gridCell('A1'), { clipboardData: { getData: () => '原值' } });
  expect((screen.getByRole('textbox', { name: '数据 A1' }) as HTMLInputElement).value).toBe('原值');
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(vi.mocked(invokeOffice).mock.calls.some(([operation]) => operation === 'transact')).toBe(
      true
    )
  );
  const transactCall = vi
    .mocked(invokeOffice)
    .mock.calls.find(([operation]) => operation === 'transact');
  expect(transactCall?.[1]).toMatchObject({
    commands: [
      {
        type: 'setRangeValues',
        sheetId: 's1',
        range: 'A2:A2',
        values: [['']],
        parseFormulas: true
      }
    ]
  });
}, 60_000);
it('saves 15-significant-digit decimals as numbers in 1x1 pastes just like multi-cell pastes', async () => {
  gridFixture();
  render(<OfficeDocumentEditor documentId="word" name="台账.xlsx" onClose={() => {}} />);
  await screen.findByRole('gridcell', { name: '数据 A1 单元格' });
  pointCell('A1');
  fireEvent.paste(gridCell('A1'), { clipboardData: { getData: () => '12345678901234.5\n' } });
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(vi.mocked(invokeOffice).mock.calls.some(([operation]) => operation === 'transact')).toBe(
      true
    )
  );
  const transactCall = vi
    .mocked(invokeOffice)
    .mock.calls.find(([operation]) => operation === 'transact');
  expect(transactCall?.[1]).toMatchObject({
    commands: [
      {
        type: 'setTableCell',
        sheetId: 's1',
        cell: 'A1',
        number: 12345678901234.5
      }
    ]
  });
});
it('routes 1x1 quoted CR clipboard payloads through single-cell change so merged anchors save cleanly', async () => {
  gridFixture();
  view.result!.inspect!.sheets![0].mergedCells = ['A1:B1'];
  render(<OfficeDocumentEditor documentId="word" name="合并单元格.xlsx" onClose={() => {}} />);
  await screen.findByRole('gridcell', { name: '数据 A1 单元格' });
  pointCell('A1');
  fireEvent.paste(gridCell('A1'), { clipboardData: { getData: () => '"first\rsecond"' } });
  expect((screen.getByRole('textbox', { name: '跳转到单元格' }) as HTMLInputElement).value).toBe(
    'A1'
  );
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(vi.mocked(invokeOffice).mock.calls.some(([operation]) => operation === 'transact')).toBe(
      true
    )
  );
  const transactCall = vi
    .mocked(invokeOffice)
    .mock.calls.find(([operation]) => operation === 'transact');
  expect(transactCall?.[1]).toMatchObject({
    commands: [
      {
        type: 'setTableCell',
        sheetId: 's1',
        cell: 'A1',
        value: 'first\rsecond'
      }
    ]
  });
});
it('preserves staged clear commands ahead of pasted values so cleared formulas can be overwritten', async () => {
  gridFixture();
  render(<OfficeDocumentEditor documentId="word" name="公式清除.xlsx" onClose={() => {}} />);
  await screen.findByRole('gridcell', { name: '数据 B1 单元格' });
  pointCell('B1');
  fireEvent.keyDown(gridCell('B1'), { key: 'Delete' });
  fireEvent.paste(gridCell('B1'), { clipboardData: { getData: () => 'plain' } });
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(vi.mocked(invokeOffice).mock.calls.some(([operation]) => operation === 'transact')).toBe(
      true
    )
  );
  const transactCall = vi
    .mocked(invokeOffice)
    .mock.calls.find(([operation]) => operation === 'transact');
  expect(transactCall?.[1]).toMatchObject({
    commands: [
      { type: 'setRangeValues', sheetId: 's1', range: 'B1:B1', values: [[null]] },
      { type: 'setTableCell', sheetId: 's1', cell: 'B1', value: 'plain' }
    ]
  });
});

function painterFixture() {
  view.result!.inspect!.blocks = [
    {
      blockId: 'p1',
      type: 'paragraph',
      editable: true,
      text: '样式来源',
      textBaseFormat: { fontEa: '宋体', fontLatin: 'Calibri', fontSizePt: 12 },
      runs: [
        {
          text: '样式',
          format: {
            bold: true,
            italic: false,
            underline: false,
            textColor: '#cc2244',
            fontSizePt: 18
          }
        },
        { text: '来源', format: { bold: false, italic: true, textColor: '#123456' } }
      ]
    },
    {
      blockId: 'p2',
      type: 'paragraph',
      editable: true,
      text: '前😀目标后',
      textBaseFormat: { italic: true, fontSizePt: 12 }
    },
    { blockId: 'p3', type: 'paragraph', editable: true, text: '第二段末尾' }
  ];
}
function painterSelect(editor: HTMLElement, start: number, count: number) {
  fireEvent.focus(editor);
  restoreWordRange(editor, { start, count });
  fireEvent.mouseUp(editor, { button: 0 });
}
it('paints the source starting run onto only a Unicode target range as one undoable action', async () => {
  painterFixture();
  render(<OfficeDocumentEditor documentId="word" name="格式刷.docx" onClose={() => {}} />);
  const source = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  const target = screen.getByRole('textbox', { name: '编辑第 2 段' });
  fireEvent.click(screen.getByRole('checkbox', { name: '自动保存' }));
  painterSelect(source, 0, 4);
  fireEvent.click(screen.getByRole('button', { name: '格式刷' }));
  expect(screen.getByRole('button', { name: '格式刷' }).getAttribute('aria-pressed')).toBe('true');
  painterSelect(target, 2, 2);
  expect(screen.getByRole('button', { name: '格式刷' }).getAttribute('aria-pressed')).toBe('false');
  expect(target.textContent).toBe('前😀目标后');
  expect(target.querySelectorAll('span')[1]?.style.fontWeight).toBe('700');
  expect(target.querySelectorAll('span')[1]?.style.fontStyle).toBe('normal');
  fireEvent.click(screen.getByRole('button', { name: '撤销' }));
  expect(target.querySelectorAll('span')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: '重做' }));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          {
            type: 'setRunStyle',
            blockId: 'p2',
            start: 2,
            count: 2,
            bold: true,
            italic: false,
            underline: false,
            fontSizePt: 18,
            fontLatin: 'Calibri',
            fontEa: '宋体',
            textColor: '#cc2244'
          }
        ]
      }),
      expect.any(String)
    )
  );
});
it('keeps the painter armed for a caret, supports repeated painting, and cancels on Escape or composition', async () => {
  painterFixture();
  render(<OfficeDocumentEditor documentId="word" name="格式刷.docx" onClose={() => {}} />);
  const source = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  const target = screen.getByRole('textbox', { name: '编辑第 2 段' });
  fireEvent.click(screen.getByRole('checkbox', { name: '自动保存' }));
  painterSelect(source, 0, 2);
  fireEvent.doubleClick(screen.getByRole('button', { name: '格式刷' }));
  painterSelect(target, 1, 0);
  expect(screen.getByRole('button', { name: '格式刷' }).getAttribute('aria-pressed')).toBe('true');
  expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
  painterSelect(target, 1, 1);
  painterSelect(screen.getByRole('textbox', { name: '编辑第 3 段' }), 0, 2);
  expect(screen.getByRole('button', { name: '格式刷' }).getAttribute('aria-pressed')).toBe('true');
  fireEvent.keyDown(target, { key: 'Escape' });
  expect(screen.getByRole('button', { name: '格式刷' }).getAttribute('aria-pressed')).toBe('false');
  painterSelect(source, 0, 2);
  fireEvent.click(screen.getByRole('button', { name: '格式刷' }));
  fireEvent.compositionStart(target);
  expect(screen.getByRole('button', { name: '格式刷' }).getAttribute('aria-pressed')).toBe('false');
  fireEvent.compositionEnd(target);
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          expect.objectContaining({ blockId: 'p2', start: 1, count: 1 }),
          expect.objectContaining({ blockId: 'p3', start: 0, count: 2 })
        ]
      }),
      expect.any(String)
    )
  );
});
it('refuses painter ranges containing locked text without partially editing the writable paragraph', async () => {
  painterFixture();
  view.result!.inspect!.blocks![2]!.editable = false;
  render(<OfficeDocumentEditor documentId="word" name="格式刷.docx" onClose={() => {}} />);
  const source = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  const target = screen.getByRole('textbox', { name: '编辑第 2 段' });
  const last = screen.getByRole('textbox', { name: '编辑第 3 段' });
  fireEvent.click(screen.getByRole('checkbox', { name: '自动保存' }));
  painterSelect(source, 0, 2);
  fireEvent.click(screen.getByRole('button', { name: '格式刷' }));
  const range = document.createRange();
  range.setStart(target.querySelector('span')!.firstChild!, 3);
  range.setEnd(last.querySelector('span')!.firstChild!, 2);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  fireEvent.mouseUp(target, { button: 0 });
  expect(
    screen.getByText('选区包含不可编辑或未完整读取的文字，请重新选择格式刷目标。')
  ).toBeTruthy();
  expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
  expect(vi.mocked(invokeOffice).mock.calls.some(([op]) => op === 'transact')).toBe(false);
});
it('applies keyboard-selected target text only when Shift is released', async () => {
  painterFixture();
  render(<OfficeDocumentEditor documentId="word" name="格式刷.docx" onClose={() => {}} />);
  const source = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  const target = screen.getByRole('textbox', { name: '编辑第 2 段' });
  fireEvent.click(screen.getByRole('checkbox', { name: '自动保存' }));
  painterSelect(source, 0, 2);
  fireEvent.click(screen.getByRole('button', { name: '格式刷' }));
  fireEvent.focus(target);
  restoreWordRange(target, { start: 2, count: 1 });
  fireEvent.keyUp(target, { key: 'ArrowRight', shiftKey: true });
  expect(screen.getByRole('button', { name: '格式刷' }).getAttribute('aria-pressed')).toBe('true');
  restoreWordRange(target, { start: 2, count: 2 });
  fireEvent.keyUp(target, { key: 'Shift' });
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [expect.objectContaining({ blockId: 'p2', start: 2, count: 2 })]
      }),
      expect.any(String)
    )
  );
});

it('paints partial first and last paragraphs as a single transaction and cancels on task hiding', async () => {
  painterFixture();
  const mount = (active: boolean) => (
    <OfficeViewActive.Provider value={active}>
      <OfficeDocumentEditor documentId="word" name="格式刷.docx" onClose={() => {}} />
    </OfficeViewActive.Provider>
  );
  const { rerender } = render(mount(true));
  const source = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  const target = screen.getByRole('textbox', { name: '编辑第 2 段' });
  const last = screen.getByRole('textbox', { name: '编辑第 3 段' });
  fireEvent.click(screen.getByRole('checkbox', { name: '自动保存' }));
  painterSelect(source, 0, 2);
  fireEvent.doubleClick(screen.getByRole('button', { name: '格式刷' }));
  const range = document.createRange();
  range.setStart(target.querySelector('span')!.firstChild!, 3);
  range.setEnd(last.querySelector('span')!.firstChild!, 2);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  fireEvent.mouseUp(target, { button: 0 });
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          expect.objectContaining({ blockId: 'p2', start: 2, count: 3 }),
          expect.objectContaining({ blockId: 'p3', start: 0, count: 2 })
        ]
      }),
      expect.any(String)
    )
  );
  rerender(mount(false));
  rerender(mount(true));
  expect(screen.getByRole('button', { name: '格式刷' }).getAttribute('aria-pressed')).toBe('false');
});

it('adds a hyperlink to the exact selected text after switching to the insert toolbar', async () => {
  painterFixture();
  render(<OfficeDocumentEditor documentId="word" name="链接.docx" onClose={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 2 段' });
  painterSelect(editor, 1, 3);
  fireEvent.mouseDown(screen.getByRole('button', { name: '插入' }));
  fireEvent.click(screen.getByRole('button', { name: '插入' }));
  fireEvent.mouseDown(screen.getByRole('button', { name: '链接' }));
  fireEvent.click(screen.getByRole('button', { name: '链接' }));
  const dialog = await screen.findByRole('dialog', { name: '插入链接' });
  expect(
    (within(dialog).getByRole('textbox', { name: '链接显示文字' }) as HTMLInputElement).value
  ).toBe('😀目标');
  fireEvent.change(within(dialog).getByRole('textbox', { name: '链接地址' }), {
    target: { value: 'https://example.com/docs?a=1&b=2' }
  });
  fireEvent.click(within(dialog).getByRole('button', { name: '应用' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          {
            type: 'setHyperlink',
            blockId: 'p2',
            start: 1,
            count: 3,
            expectedText: '😀目标',
            url: 'https://example.com/docs?a=1&b=2'
          }
        ]
      }),
      expect.any(String)
    )
  );
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it('opens existing hyperlinks from a caret with the shortcut and removes the link without replacing text', async () => {
  view.result!.inspect!.blocks = [
    {
      blockId: 'p1',
      type: 'paragraph',
      text: '前链接后',
      editable: true,
      hasHyperlinks: true,
      runs: [
        { text: '前' },
        { text: '链', link: 'https://example.com', format: { bold: true } },
        { text: '接', link: 'https://example.com' },
        { text: '后' }
      ]
    }
  ];
  render(<OfficeDocumentEditor documentId="word" name="链接.docx" onClose={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  painterSelect(editor, 2, 0);
  fireEvent.keyDown(editor, { key: 'k', metaKey: true });
  const dialog = await screen.findByRole('dialog', { name: '编辑链接' });
  expect(
    (within(dialog).getByRole('textbox', { name: '链接显示文字' }) as HTMLInputElement).value
  ).toBe('链接');
  expect(within(dialog).getByRole('link', { name: '打开链接' }).getAttribute('href')).toBe(
    'https://example.com'
  );
  expect(editor.querySelector('.office-word-hyperlink')).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button', { name: '移除链接' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          {
            type: 'setHyperlink',
            blockId: 'p1',
            start: 1,
            count: 2,
            expectedText: '链接',
            url: null
          }
        ]
      }),
      expect.any(String)
    )
  );
});

it('inserts link text at a caret in the same transaction and rejects an unsafe destination', async () => {
  render(<OfficeDocumentEditor documentId="word" name="链接.docx" onClose={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  painterSelect(editor, 1, 0);
  fireEvent.keyDown(editor, { key: 'k', ctrlKey: true });
  const dialog = await screen.findByRole('dialog', { name: '插入链接' });
  fireEvent.change(within(dialog).getByRole('textbox', { name: '链接地址' }), {
    target: { value: 'javascript:alert(1)' }
  });
  fireEvent.click(within(dialog).getByRole('button', { name: '应用' }));
  expect((await within(dialog).findByRole('alert')).textContent).toContain('请输入完整');
  expect(vi.mocked(invokeOffice).mock.calls.filter(([op]) => op === 'transact')).toHaveLength(0);
  expect(within(dialog).queryByRole('link', { name: '打开链接' })).toBeNull();
  fireEvent.change(within(dialog).getByRole('textbox', { name: '链接地址' }), {
    target: { value: 'https://example.com' }
  });
  fireEvent.change(within(dialog).getByRole('textbox', { name: '链接显示文字' }), {
    target: { value: '官网😀' }
  });
  fireEvent.click(within(dialog).getByRole('button', { name: '应用' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          { type: 'replaceTextRange', blockId: 'p1', start: 1, count: 0, text: '官网😀' },
          {
            type: 'setHyperlink',
            blockId: 'p1',
            start: 1,
            count: 3,
            expectedText: '官网😀',
            url: 'https://example.com'
          }
        ]
      }),
      expect.any(String)
    )
  );
});

it('cancels link editing without modifying the document and restores the selected text', async () => {
  render(<OfficeDocumentEditor documentId="word" name="链接.docx" onClose={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  painterSelect(editor, 0, 2);
  fireEvent.keyDown(editor, { key: 'k', ctrlKey: true });
  const dialog = await screen.findByRole('dialog', { name: '插入链接' });
  fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
  await waitFor(() => expect(window.getSelection()?.toString()).toBe('正文'));
  expect(vi.mocked(invokeOffice).mock.calls.filter(([op]) => op === 'transact')).toHaveLength(0);
});

it('locks the old paragraph during a native split so in-flight input cannot restore the moved tail', async () => {
  let finish: ((document: OfficeDocument) => void) | undefined;
  vi.mocked(invokeOffice).mockImplementation(async (operation) =>
    operation === 'transact'
      ? new Promise<OfficeDocument>((resolve) => {
          finish = resolve;
        }).then((saved) => {
          view = saved;
          return saved;
        })
      : view
  );
  render(<OfficeDocumentEditor documentId="word" name="拆段.docx" onClose={() => {}} />);
  const first = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.focus(first);
  restoreWordRange(first, { start: 1, count: 0 });
  fireEvent.keyDown(first, { key: 'Enter' });
  await waitFor(() => expect(first.getAttribute('contenteditable')).toBe('false'));
  await waitFor(() => expect(finish).toBeTypeOf('function'));
  first.textContent = '正正文';
  fireEvent.input(first);
  await act(async () =>
    finish?.({
      ...view,
      version: 2,
      digest: 'word-2',
      result: {
        inspect: {
          kind: 'docx',
          blocks: [
            { blockId: 'p1', type: 'paragraph', text: '正', editable: true },
            { blockId: 'p2', type: 'paragraph', text: '文', editable: true }
          ]
        }
      }
    })
  );
  const next = await screen.findByRole('textbox', { name: '编辑第 2 段' });
  await waitFor(() => expect(document.activeElement).toBe(next));
  expect(first.textContent).toBe('正');
  expect(next.textContent).toBe('文');
  expect(
    vi.mocked(invokeOffice).mock.calls.filter(([operation]) => operation === 'transact')
  ).toHaveLength(1);
});

it('applies strike, script and highlight to exactly the selected Unicode range through native commands', async () => {
  view.result = {
    inspect: {
      kind: 'docx',
      blocks: [
        {
          blockId: 'p1',
          type: 'paragraph',
          text: 'A😀BC',
          editable: true,
          textBaseFormat: { fontSizePt: 12 },
          runs: [{ text: 'A😀BC', format: {} }]
        }
      ]
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="字符格式.docx" onClose={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.click(screen.getByRole('checkbox', { name: '自动保存' }));
  fireEvent.focus(editor);
  restoreWordRange(editor, { start: 1, count: 1 });
  fireEvent.mouseUp(editor);
  fireEvent.click(await wordFormatControl('button', '删除线'));
  fireEvent.click(await wordFormatControl('button', '下标'));
  expect((await wordFormatControl('button', '下标')).getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(await wordFormatControl('button', '上标'));
  expect((await wordFormatControl('button', '上标')).getAttribute('aria-pressed')).toBe('true');
  expect((await wordFormatControl('button', '下标')).getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(await wordFormatControl('button', '文本高亮'));
  fireEvent.click(await screen.findByRole('menuitem', { name: '黄色' }));
  const changed = [...editor.querySelectorAll('span')].find((e) => e.textContent === '😀')!;
  expect(changed.style.textDecorationLine).toBe('line-through');
  expect(changed.style.verticalAlign).toBe('super');
  expect(changed.style.backgroundColor).toBe('rgb(255, 255, 0)');
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: expect.arrayContaining([
          { type: 'setRunStyle', blockId: 'p1', start: 1, count: 1, strike: true },
          {
            type: 'setRunStyle',
            blockId: 'p1',
            start: 1,
            count: 1,
            verticalAlign: 'superscript'
          },
          { type: 'setRunStyle', blockId: 'p1', start: 1, count: 1, highlight: 'yellow' }
        ])
      }),
      expect.any(String)
    )
  );
  const commands = vi
    .mocked(invokeOffice)
    .mock.calls.find(([operation]) => operation === 'transact')![1]!.commands;
  expect(commands).toHaveLength(3);
});

it('opens Word settings from compact More, discards preview drafts, and dismisses dialogs when the document becomes inactive', async () => {
  const editorView = (active: boolean) => (
    <OfficeViewActive.Provider value={active}>
      <OfficeDocumentEditor documentId="word" name="设置.docx" onClose={() => {}} />
    </OfficeViewActive.Provider>
  );
  const { rerender } = render(editorView(true));
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  selectWordText(editor);
  fireEvent.click(screen.getByRole('button', { name: '更多段落格式' }));
  fireEvent.click(await screen.findByRole('button', { name: '字体设置' }));
  const font = await screen.findByRole('dialog', { name: '字体' });
  expect(screen.getByRole('button', { name: '更多段落格式' }).getAttribute('aria-expanded')).toBe(
    'false'
  );
  fireEvent.click(within(font).getByRole('checkbox', { name: '双删除线' }));
  fireEvent.click(within(font).getByRole('button', { name: '取消' }));
  fireEvent.click(screen.getByRole('button', { name: '更多段落格式' }));
  fireEvent.click(await screen.findByRole('button', { name: '字体设置' }));
  expect(
    (
      within(await screen.findByRole('dialog', { name: '字体' })).getByRole('checkbox', {
        name: '双删除线'
      }) as HTMLInputElement
    ).checked
  ).toBe(false);
  rerender(editorView(false));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  rerender(editorView(true));
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '更多段落格式' }));
  fireEvent.click(await screen.findByRole('button', { name: '段落设置' }));
  expect(await screen.findByRole('dialog', { name: '段落' })).toBeTruthy();
  expect(vi.mocked(invokeOffice).mock.calls.some(([operation]) => operation === 'transact')).toBe(
    false
  );
});

it('keeps nested Word table settings mounted while editing dimensions from the root insert menu', async () => {
  render(<OfficeDocumentEditor documentId="word" name="插入.docx" onClose={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.focus(editor);
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^插入/ }));
  fireEvent.click(await screen.findByRole('button', { name: '表格' }));
  const rows = await screen.findByRole('spinbutton', { name: '插入表格行数' });
  fireEvent.change(rows, { target: { value: '4' } });
  expect(screen.getByRole('button', { name: '菜单' }).getAttribute('aria-expanded')).toBe('true');
  expect((screen.getByRole('spinbutton', { name: '插入表格行数' }) as HTMLInputElement).value).toBe(
    '4'
  );
  expect(vi.mocked(invokeOffice).mock.calls.some(([operation]) => operation === 'transact')).toBe(
    false
  );
});

it('keeps OfficeSheetEditor hook order stable when transitioning between zero and loaded sheets', () => {
  type SheetEntry = {
    sheetId: string;
    name: string;
    rowCount: number;
    cells: Array<{ cell: string; value: string }>;
  };
  const sessionFor = (sheets: SheetEntry[]) =>
    ({
      document: {
        documentId: 'sheet-hooks',
        version: 1,
        digest: 'sheet-1',
        format: 'xlsx',
        result: { inspect: { kind: 'xlsx', sheets } }
      },
      values: {},
      staged: {},
      dirty: false,
      busy: false,
      conflict: false,
      uncertain: false,
      awaitingRefresh: false,
      capabilities: { formatCapabilities: [{ format: 'xlsx', commands: ['setRangeValues'] }] },
      stage: vi.fn(),
      run: vi.fn(async () => true)
    }) as unknown as Parameters<typeof OfficeSheetEditor>[0]['session'];

  const renderSheet = (sheets: SheetEntry[]) => (
    <OfficeSheetEditor
      session={sessionFor(sheets)}
      onSelection={vi.fn()}
      annotations={[]}
      submittedAnnotationIds={[]}
      proposalReviewScopes={[]}
      selectionForTarget={() => undefined}
      onAddAnnotation={vi.fn()}
      onUpdateAnnotation={vi.fn()}
      onRebindAnnotation={vi.fn()}
      onDeleteAnnotation={vi.fn()}
    />
  );

  const { rerender } = render(renderSheet([]));
  expect(screen.getByText('暂无工作表')).toBeTruthy();
  rerender(
    renderSheet([
      { sheetId: 's1', name: 'Sheet1', rowCount: 1, cells: [{ cell: 'A1', value: 'Σ' }] }
    ])
  );
  expect(screen.getByRole('gridcell', { name: 'Sheet1 A1 单元格' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '查找和替换' }));
  fireEvent.change(screen.getByRole('textbox', { name: '查找内容' }), { target: { value: 'ς' } });
  expect(screen.getByText('找到 1 个单元格')).toBeTruthy();
  rerender(renderSheet([]));
  expect(screen.getByText('暂无工作表')).toBeTruthy();
});

it('inserts a table of contents at the document start when it opens with a heading', async () => {
  view = {
    ...view,
    result: {
      inspect: {
        kind: 'docx',
        blocks: [
          { blockId: 'p1', type: 'paragraph', text: '标题', style: 'Heading1', editable: true },
          { blockId: 'p2', type: 'paragraph', text: '正文', editable: true }
        ]
      }
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="目录.docx" onClose={() => {}} />);
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^插入/ }));
  const toc = (await screen.findByRole('button', { name: '文档目录' })) as HTMLButtonElement;
  expect(toc.disabled).toBe(false);
  fireEvent.click(toc);
  // A document that opens with a heading gets its TOC at the very top, not
  // wedged between that heading and its body text.
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'insertTableOfContents', position: 'start' }]
      }),
      expect.anything()
    )
  );
});

it('inserts a table of contents after a leading title paragraph', async () => {
  view = {
    ...view,
    result: {
      inspect: {
        kind: 'docx',
        blocks: [
          { blockId: 'p1', type: 'paragraph', text: '封面', style: 'Title', editable: true },
          { blockId: 'p2', type: 'paragraph', text: '标题', style: 'Heading1', editable: true }
        ]
      }
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="目录.docx" onClose={() => {}} />);
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^插入/ }));
  const toc = (await screen.findByRole('button', { name: '文档目录' })) as HTMLButtonElement;
  fireEvent.click(toc);
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'insertTableOfContents', afterBlockId: 'p1' }]
      }),
      expect.anything()
    )
  );
});

it('pulls grid header and footer to their edge distances', async () => {
  view.result!.inspect = {
    ...view.result!.inspect,
    pageLayout: {
      pageSize: 'A4',
      orientation: 'portrait',
      widthPt: 595.3,
      heightPt: 841.9,
      marginTopPt: 72,
      marginBottomPt: 72,
      marginLeftPt: 90,
      marginRightPt: 90,
      headerDistancePt: 36,
      footerDistancePt: 40
    },
    pageStories: [
      { header: [{ runs: [{ text: '页眉' }] }], footer: [{ runs: [{ text: '页脚' }] }] }
    ],
    blocks: [{ blockId: 'p1', type: 'paragraph', text: '正文', editable: true }]
  };
  render(<OfficeDocumentEditor documentId="word" name="距离.docx" onClose={() => {}} />);
  await screen.findByRole('textbox', { name: '编辑第 1 段' });
  const header = document.querySelector('.office-word-story.is-header') as HTMLElement;
  const footer = document.querySelector('.office-word-story.is-footer') as HTMLElement;
  expect(header.style.marginTop).toBe('-36pt');
  expect(footer.style.marginBottom).toBe('-32pt');
});

it('widens the inside margin for a gutter and mirrors it on even grid pages', async () => {
  view.result!.inspect = {
    ...view.result!.inspect,
    pageLayout: {
      pageSize: 'A4',
      orientation: 'portrait',
      widthPt: 595.3,
      heightPt: 841.9,
      marginTopPt: 72,
      marginBottomPt: 72,
      marginLeftPt: 90,
      marginRightPt: 60,
      gutterPt: 10,
      mirrorMargins: true
    },
    blocks: [
      { blockId: 'p1', type: 'paragraph', text: '第一页', editable: true },
      { blockId: 'p2', type: 'paragraph', text: '第二页', pageBreakBefore: true, editable: true }
    ]
  };
  render(<OfficeDocumentEditor documentId="word" name="装订.docx" onClose={() => {}} />);
  await screen.findByRole('textbox', { name: '编辑第 1 段' });
  const pages = [...document.querySelectorAll('article.office-word-paper')] as HTMLElement[];
  // Odd page: inside (left) margin gains the gutter.
  expect(pages[0]!.style.paddingLeft).toBe('100pt');
  expect(pages[0]!.style.paddingRight).toBe('60pt');
  // Even page mirrors: inside (right) margin gains the gutter.
  expect(pages[1]!.style.paddingLeft).toBe('60pt');
  expect(pages[1]!.style.paddingRight).toBe('100pt');
});

it('frames each grid page when the section sets a page border', async () => {
  view.result!.inspect = {
    ...view.result!.inspect,
    pageLayout: {
      ...(view.result!.inspect!.pageLayout ?? {
        pageSize: 'A4',
        orientation: 'portrait',
        widthPt: 595.3,
        heightPt: 841.9,
        marginTopPt: 72,
        marginBottomPt: 72,
        marginLeftPt: 90,
        marginRightPt: 90
      }),
      pageBorder: 'box'
    },
    blocks: [{ blockId: 'p1', type: 'paragraph', text: '正文', editable: true }]
  };
  render(<OfficeDocumentEditor documentId="word" name="边框.docx" onClose={() => {}} />);
  await screen.findByRole('textbox', { name: '编辑第 1 段' });
  const paper = document.querySelector('article.office-word-paper') as HTMLElement;
  expect(paper.style.outline).toBe('1px solid currentColor');
});

it('shows the even-page header on the second grid page', async () => {
  view.result!.inspect = {
    ...view.result!.inspect,
    blocks: [
      { blockId: 'p1', type: 'paragraph', text: '第一页', editable: true },
      { blockId: 'p2', type: 'paragraph', text: '第二页', pageBreakBefore: true, editable: true }
    ],
    pageStories: [
      {
        header: [{ runs: [{ text: '默认页眉' }] }],
        evenHeader: [{ runs: [{ text: '偶数页眉' }] }]
      }
    ]
  };
  render(<OfficeDocumentEditor documentId="word" name="页眉.docx" onClose={() => {}} />);
  await screen.findByRole('textbox', { name: '编辑第 1 段' });
  const headers = [...document.querySelectorAll('.office-word-story.is-header')];
  expect(headers[0]?.textContent).toBe('默认页眉');
  expect(headers[1]?.textContent).toBe('偶数页眉');
});

it('reads the grid footer from the page opening section across a section break', async () => {
  view.result!.inspect = {
    ...view.result!.inspect,
    pageStories: [
      { header: [{ runs: [{ text: '一节页眉' }] }], footer: [{ runs: [{ text: '一节页脚' }] }] },
      { header: [{ runs: [{ text: '二节页眉' }] }], footer: [{ runs: [{ text: '二节页脚' }] }] }
    ],
    blocks: [
      { blockId: 'p1', type: 'paragraph', text: '一节正文', sectionIndex: 0, editable: true },
      { blockId: 'p2', type: 'paragraph', text: '二节正文', sectionIndex: 1, editable: true }
    ]
  };
  render(<OfficeDocumentEditor documentId="word" name="跨节.docx" onClose={() => {}} />);
  await screen.findByRole('textbox', { name: '编辑第 1 段' });
  // Both paragraphs share one page; its opening section is the first, so the
  // footer shows the first section's story, agreeing with the header.
  const footer = document.querySelector('.office-word-story.is-footer') as HTMLElement;
  expect(footer.textContent).toBe('一节页脚');
});

it('opens the read-only slideshow from the ribbon View menu and pages through it', async () => {
  view.result!.inspect = {
    ...view.result!.inspect,
    blocks: [
      { blockId: 'p1', type: 'paragraph', text: '第一页', editable: true },
      { blockId: 'p2', type: 'paragraph', text: '第二页', pageBreakBefore: true, editable: true }
    ]
  };
  render(<OfficeDocumentEditor documentId="word" name="演示.docx" onClose={() => {}} />);
  await screen.findByRole('textbox', { name: '编辑第 1 段' });
  await chooseWordToolbar('专业工具栏');
  fireEvent.click(screen.getByRole('tab', { name: '视图' }));
  fireEvent.click(await screen.findByRole('button', { name: '开始演示' }));
  const dialog = await screen.findByRole('dialog', { name: '文档演示' });
  expect(within(dialog).getByText('第一页')).toBeTruthy();
  expect(within(dialog).getByText('1 / 2')).toBeTruthy();
  const exit = within(dialog).getByRole('button', { name: '退出演示' });
  expect(fireEvent.keyDown(exit, { key: ' ' })).toBe(true);
  fireEvent.keyDown(document, { key: 'ArrowRight' });
  await waitFor(() => expect(within(dialog).getByText('第二页')).toBeTruthy());
  expect(within(dialog).getByText('2 / 2')).toBeTruthy();
  fireEvent.keyDown(document, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '文档演示' })).toBeNull());
});

it('shows live word, paragraph and table counts from the ribbon View menu', async () => {
  view.result!.inspect = {
    ...view.result!.inspect,
    blocks: [
      { blockId: 'p1', type: 'paragraph', text: '第一段文字', editable: true },
      { blockId: 'p2', type: 'paragraph', text: '第二段 ab', editable: true },
      { blockId: 't1', type: 'table', editable: false },
      { blockId: 'c1', type: 'cell', text: '单元格', editable: true }
    ]
  };
  render(<OfficeDocumentEditor documentId="word" name="字数.docx" onClose={() => {}} />);
  await screen.findByRole('textbox', { name: '编辑第 1 段' });
  await chooseWordToolbar('专业工具栏');
  fireEvent.click(screen.getByRole('tab', { name: '视图' }));
  fireEvent.click(await screen.findByRole('button', { name: '字数统计' }));
  const dialog = await screen.findByRole('dialog');
  // Paragraph and table-cell text is included; whitespace is removed for the second count.
  expect(within(dialog).getByText('14')).toBeTruthy();
  expect(within(dialog).getByText('13')).toBeTruthy();
  expect(within(dialog).getByText('段落数')).toBeTruthy();
  expect(within(dialog).getByText('3')).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it('keeps the Insert menu 目录 entry inactive when the document has no headings', async () => {
  // The default view has only a plain body paragraph.
  render(<OfficeDocumentEditor documentId="word" name="无标题.docx" onClose={() => {}} />);
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^插入/ }));
  const toc = (await screen.findByRole('button', { name: '文档目录' })) as HTMLButtonElement;
  expect(toc.disabled).toBe(true);
  fireEvent.click(toc);
  expect(invokeOffice).not.toHaveBeenCalledWith('transact', expect.anything(), expect.anything());
});

it.each(['compact', 'professional', 'quick'])(
  'inserts a horizontal line through the %s Word insert menu',
  async (entry) => {
    render(<OfficeDocumentEditor documentId="word" name="分隔线.docx" onClose={() => {}} />);
    const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
    fireEvent.focus(editor);
    if (entry === 'professional') {
      await chooseWordToolbar('专业工具栏');
      fireEvent.click(screen.getByRole('tab', { name: '插入' }));
    } else if (entry === 'compact') {
      fireEvent.click(screen.getByRole('button', { name: '菜单' }));
      fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^插入/ }));
    } else {
      fireEvent.click(screen.getByRole('button', { name: '插入' }));
    }
    const divider = await screen.findByRole('button', { name: '分隔线' });
    expect((divider as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(divider);
    await waitFor(() =>
      expect(invokeOffice).toHaveBeenCalledWith(
        'transact',
        expect.objectContaining({
          commands: [
            { type: 'insertParagraph', text: '', afterBlockId: 'p1', border: 'horizontal' }
          ]
        }),
        expect.anything()
      )
    );
  }
);

it('inserts a preset shape through the compact Insert menu', async () => {
  render(<OfficeDocumentEditor documentId="word" name="形状.docx" onClose={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.focus(editor);
  fireEvent.click(screen.getByRole('button', { name: '插入' }));
  fireEvent.click(await screen.findByRole('button', { name: '形状' }));
  const gallery = await screen.findByRole('region', { name: '形状库' });
  // Pick the plain rectangle from the gallery.
  fireEvent.click(within(gallery).getByRole('button', { name: '矩形' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          expect.objectContaining({
            type: 'insertShape',
            afterBlockId: 'p1',
            preset: 'rect'
          })
        ]
      }),
      expect.anything()
    )
  );
});

it('inserts a text box through the compact Insert menu after collecting its text', async () => {
  render(<OfficeDocumentEditor documentId="word" name="文本框.docx" onClose={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.focus(editor);
  fireEvent.click(screen.getByRole('button', { name: '插入' }));
  fireEvent.click(await screen.findByRole('button', { name: '文本框' }));
  const input = (await screen.findByRole('textbox', { name: '文本框内容' })) as HTMLInputElement;
  fireEvent.change(input, { target: { value: '重点提示' } });
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '插入' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          expect.objectContaining({
            type: 'insertTextBox',
            afterBlockId: 'p1',
            text: '重点提示'
          })
        ]
      }),
      expect.anything()
    )
  );
});

it.each(['header', 'footer'] as const)(
  'inserts a %s page number through the compact Insert menu',
  async (target) => {
    const label = target === 'header' ? '设置页眉' : '设置页脚';
    vi.mocked(invokeOffice).mockImplementation(async (operation, input) => {
      if (operation === 'transact') {
        const removing = (input.commands as { type: string }[])[0]?.type === 'removePageNumber';
        view = {
          ...view,
          version: view.version + 1,
          digest: `word-${view.version + 1}`,
          result: {
            inspect: {
              ...view.result?.inspect,
              pageStories: [
                {
                  [target]: removing
                    ? [{ runs: [{ text: '原有内容' }] }]
                    : [
                        { runs: [{ text: '原有内容' }] },
                        { align: 'center', runs: [{ field: 'page' }] }
                      ]
                }
              ]
            }
          }
        };
      }
      return view;
    });
    render(<OfficeDocumentEditor documentId="word" name="页码.docx" onClose={() => {}} />);
    fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
    fireEvent.click(screen.getByRole('button', { name: '菜单' }));
    fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^插入/ }));
    fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^页码/ }));
    const entry = (await screen.findByRole('button', { name: label })) as HTMLButtonElement;
    expect(entry.disabled).toBe(false);
    fireEvent.click(entry);
    await waitFor(() =>
      expect(invokeOffice).toHaveBeenCalledWith(
        'transact',
        expect.objectContaining({
          commands: [{ type: 'insertPageNumber', target }]
        }),
        expect.anything()
      )
    );
    const story = await waitFor(() => {
      const node = document.querySelector(`.office-word-story.is-${target}`);
      expect(node).not.toBeNull();
      return node!;
    });
    expect(story.textContent).toBe('原有内容1');
    expect(story.querySelector('[data-word-page-field]')?.textContent).toBe('1');
    // Reopen the menu after the saved inspect response: the same entry now
    // removes the page field rather than issuing another insert.
    fireEvent.click(screen.getByRole('button', { name: '菜单' }));
    fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^插入/ }));
    fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^页码/ }));
    fireEvent.click(
      await screen.findByRole('button', { name: target === 'header' ? '取消页眉' : '取消页脚' })
    );
    await waitFor(() =>
      expect(invokeOffice).toHaveBeenCalledWith(
        'transact',
        expect.objectContaining({ commands: [{ type: 'removePageNumber', target }] }),
        expect.anything()
      )
    );
    await waitFor(() =>
      expect(
        document.querySelector(`.office-word-story.is-${target} [data-word-page-field]`)
      ).toBeNull()
    );
    expect(document.querySelector(`.office-word-story.is-${target}`)?.textContent).toBe('原有内容');
    expect(document.querySelector('.office-word-page-number')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '菜单' }));
    fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^插入/ }));
    fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^页码/ }));
    expect(await screen.findByRole('button', { name: label })).toBeDefined();
  }
);

it('applies the reading layout picked from the View menu to the page canvas', async () => {
  render(<OfficeDocumentEditor documentId="word" name="视图.docx" onClose={() => {}} />);
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  const pages = document.querySelector('.office-word-pages')!;
  expect(pages.classList.contains('is-pages')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^视图/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '连页视图' }));
  await waitFor(() => expect(pages.classList.contains('is-continuous')).toBe(true));
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^视图/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Web版式' }));
  await waitFor(() => expect(pages.classList.contains('is-web')).toBe(true));
  // Switching layout is a reading preference: no document write happens.
  expect(vi.mocked(invokeOffice).mock.calls.every(([operation]) => operation === 'inspect')).toBe(
    true
  );
});

it('puts the page canvas in fullscreen from the View menu and leaves it on toggle', async () => {
  let fullscreenElement: Element | null = null;
  const request = vi.fn(async function (this: HTMLElement) {
    fullscreenElement = this as Element;
    document.dispatchEvent(new Event('fullscreenchange'));
  });
  const exit = vi.fn(async () => {
    fullscreenElement = null;
    document.dispatchEvent(new Event('fullscreenchange'));
  });
  const requestDescriptor = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    'requestFullscreen'
  );
  const exitDescriptor = Object.getOwnPropertyDescriptor(document, 'exitFullscreen');
  const elementDescriptor = Object.getOwnPropertyDescriptor(document, 'fullscreenElement');
  Object.defineProperty(HTMLElement.prototype, 'requestFullscreen', {
    configurable: true,
    value: request
  });
  Object.defineProperty(document, 'exitFullscreen', { configurable: true, value: exit });
  Object.defineProperty(document, 'fullscreenElement', {
    configurable: true,
    get: () => fullscreenElement
  });
  const restore = (target: object, key: string, descriptor?: PropertyDescriptor) => {
    if (descriptor) Object.defineProperty(target, key, descriptor);
    else delete (target as Record<string, unknown>)[key];
  };
  try {
    render(<OfficeDocumentEditor documentId="word" name="全屏.docx" onClose={() => {}} />);
    fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
    fireEvent.click(screen.getByRole('button', { name: '菜单' }));
    fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^视图/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '全屏模式' }));
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    // The page canvas itself is the fullscreen target, not the whole app shell.
    expect(request.mock.contexts[0]).toBe(document.querySelector('.office-word-pages'));
    fireEvent.click(screen.getByRole('button', { name: '菜单' }));
    fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^视图/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '退出全屏' }));
    await waitFor(() => expect(exit).toHaveBeenCalledTimes(1));
  } finally {
    restore(HTMLElement.prototype, 'requestFullscreen', requestDescriptor);
    restore(document, 'exitFullscreen', exitDescriptor);
    restore(document, 'fullscreenElement', elementDescriptor);
  }
});

it.each(['header', 'footer'] as const)(
  'appends free text to the %s story through the compact Insert menu',
  async (target) => {
    vi.mocked(invokeOffice).mockImplementation(async (operation, input) => {
      if (operation === 'transact') {
        const command = (input.commands as { type: string; text?: string }[])[0];
        if (command?.type === 'insertHeaderFooter') {
          view = {
            ...view,
            version: view.version + 1,
            digest: `word-${view.version + 1}`,
            result: {
              inspect: {
                ...view.result?.inspect,
                pageStories: [{ [target]: [{ align: 'center', runs: [{ text: command.text! }] }] }]
              }
            }
          };
        }
      }
      return view;
    });
    render(<OfficeDocumentEditor documentId="word" name="页眉.docx" onClose={() => {}} />);
    fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
    fireEvent.click(screen.getByRole('button', { name: '菜单' }));
    fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^插入/ }));
    fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^页眉页脚/ }));
    const label = target === 'header' ? '插入页眉' : '插入页脚';
    const entry = (await screen.findByRole('button', { name: label })) as HTMLButtonElement;
    expect(entry.disabled).toBe(false);
    fireEvent.click(entry);
    const input = (await screen.findByRole('textbox', { name: '文字内容' })) as HTMLInputElement;
    fireEvent.change(input, { target: { value: '机密文件' } });
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '插入' }));
    await waitFor(() =>
      expect(invokeOffice).toHaveBeenCalledWith(
        'transact',
        expect.objectContaining({
          commands: [{ type: 'insertHeaderFooter', target, text: '机密文件' }]
        }),
        expect.anything()
      )
    );
    const story = await waitFor(() => {
      const node = document.querySelector(`.office-word-story.is-${target}`);
      expect(node).not.toBeNull();
      return node!;
    });
    expect(story.textContent).toBe('机密文件');
  }
);

it('applies a zoom picked from the View menu to the document surface', async () => {
  const rendered = render(
    <OfficeDocumentEditor documentId="word" name="缩放.docx" onClose={() => {}} />
  );
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^视图/ }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^显示比例/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '150%' }));
  await waitFor(() =>
    expect(
      rendered.container
        .querySelector<HTMLElement>('.office-document-editor')
        ?.style.getPropertyValue('--office-document-zoom')
    ).toBe('1.5')
  );
  expect(selectedOption(screen.getByRole('combobox', { name: '文档缩放' }))).toBe('150%');
});

it('resets to 100% from the View menu', async () => {
  const rendered = render(
    <OfficeDocumentEditor documentId="word" name="缩放.docx" onClose={() => {}} />
  );
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  const zoom = screen.getByRole('combobox', { name: '文档缩放' });
  await selectOption(zoom, '125%');
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^视图/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '显示100%' }));
  await waitFor(() =>
    expect(
      rendered.container
        .querySelector<HTMLElement>('.office-document-editor')
        ?.style.getPropertyValue('--office-document-zoom')
    ).toBe('1')
  );
  expect(selectedOption(screen.getByRole('combobox', { name: '文档缩放' }))).toBe('100%');
});

it('blocks a second table of contents and points at the update entry', async () => {
  view.result!.inspect!.blocks = [
    { blockId: 'p1', type: 'paragraph', text: '第一章', style: 'Heading1', editable: true },
    {
      blockId: 'p2',
      type: 'paragraph',
      text: '第一章',
      editable: true,
      runs: [{ text: '第一章', link: '#_Toc_1' }]
    },
    {
      blockId: 'p3',
      type: 'paragraph',
      text: '第二章',
      editable: true,
      runs: [{ text: '第二章', link: '#_Toc_2' }]
    }
  ];
  render(<OfficeDocumentEditor documentId="word" name="目录.docx" onClose={() => {}} />);
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  await chooseWordToolbar('专业工具栏');
  fireEvent.click(screen.getByRole('tab', { name: '引用' }));
  const insert = screen.getByRole('button', { name: '文档目录' }) as HTMLButtonElement;
  expect(insert.disabled).toBe(true);
  expect(insert.getAttribute('title')).toContain('更新目录');
});

it('updates an existing table of contents through the compact Reference menu', async () => {
  vi.mocked(invokeOffice).mockImplementation(async (operation) => {
    if (operation === 'transact')
      view = { ...view, version: view.version + 1, digest: `word-${view.version + 1}` };
    return view;
  });
  view.result!.inspect!.blocks = [
    { blockId: 'p1', type: 'paragraph', text: '第一章', style: 'Heading1', editable: true },
    { blockId: 'p2', type: 'paragraph', text: '正文', editable: true },
    {
      blockId: 'p3',
      type: 'paragraph',
      text: '第一章',
      editable: true,
      runs: [{ text: '第一章', link: '#_Toc_1' }]
    },
    {
      blockId: 'p4',
      type: 'paragraph',
      text: '第二章',
      editable: true,
      runs: [{ text: '第二章', link: '#_Toc_2' }]
    }
  ];
  render(<OfficeDocumentEditor documentId="word" name="目录.docx" onClose={() => {}} />);
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^引用/ }));
  const entry = (await screen.findByRole('button', { name: '更新目录' })) as HTMLButtonElement;
  expect(entry.disabled).toBe(false);
  expect(
    within(entry.closest('[role="menu"]') as HTMLElement)
      .getAllByRole('menuitem')
      .map((item) => item.textContent)
  ).toEqual(['更新目录', '插入脚注', '插入尾注', '题注', '定位到脚注尾注']);
  fireEvent.click(entry);
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({ commands: [{ type: 'updateTableOfContents' }] }),
      expect.anything()
    )
  );
});

it('keeps 更新目录 disabled when the document has no table of contents', async () => {
  render(<OfficeDocumentEditor documentId="word" name="目录.docx" onClose={() => {}} />);
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  await chooseWordToolbar('专业工具栏');
  fireEvent.click(screen.getByRole('tab', { name: '引用' }));
  const entry = (await screen.findByRole('button', { name: '更新目录' })) as HTMLButtonElement;
  expect(entry.disabled).toBe(true);
});

it('focuses the normal paragraph after a terminal divider and never queues another divider on Enter', async () => {
  vi.mocked(invokeOffice).mockImplementation(async (operation, input) => {
    if (operation !== 'transact') return view;
    const commands = input.commands as { type: string }[];
    if (commands[0]?.type === 'insertParagraph') {
      view = {
        ...view,
        version: 2,
        digest: 'word-2',
        result: {
          inspect: {
            kind: 'docx',
            blocks: [
              { blockId: 'p1', type: 'paragraph', text: '正文', editable: true },
              {
                blockId: 'p2',
                type: 'paragraph',
                text: '',
                editable: true,
                format: { border: 'horizontal' }
              },
              { blockId: 'p3', type: 'paragraph', text: '', editable: true }
            ]
          }
        }
      };
    } else if (commands[0]?.type === 'splitParagraph') {
      view = {
        ...view,
        version: 3,
        digest: 'word-3',
        result: {
          inspect: {
            kind: 'docx',
            blocks: [
              view.result!.inspect!.blocks![0]!,
              { blockId: 'p4', type: 'paragraph', text: '', editable: true },
              ...view.result!.inspect!.blocks!.slice(1)
            ]
          }
        }
      };
    }
    return view;
  });
  render(<OfficeDocumentEditor documentId="word" name="末尾分隔线.docx" onClose={() => {}} />);
  const first = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.focus(first);
  fireEvent.click(screen.getByRole('button', { name: '插入' }));
  fireEvent.click(await screen.findByRole('button', { name: '分隔线' }));
  const tail = await screen.findByRole('textbox', { name: '编辑第 3 段' });
  await waitFor(() => expect(document.activeElement).toBe(tail));
  expect(tail.closest('.office-word-paragraph')?.classList.contains('is-divider')).toBe(false);
  fireEvent.focus(first);
  restoreWordRange(first, { start: 2, count: 0 });
  fireEvent.keyDown(first, { key: 'Enter' });
  await waitFor(() =>
    expect(vi.mocked(invokeOffice).mock.calls.filter(([op]) => op === 'transact')).toHaveLength(2)
  );
  const savedCommands = vi
    .mocked(invokeOffice)
    .mock.calls.filter(([op]) => op === 'transact')
    .map(([, input]) => input.commands);
  expect(savedCommands[0]).toEqual([
    { type: 'insertParagraph', text: '', afterBlockId: 'p1', border: 'horizontal' }
  ]);
  expect(savedCommands[1]).toEqual([
    expect.objectContaining({ type: 'splitParagraph', blockId: 'p1' })
  ]);
  expect(document.querySelectorAll('.is-divider')).toHaveLength(1);
});

it('keeps the symbol window open for repeated inserts and follows a new document caret', async () => {
  view.result!.inspect!.blocks = [
    { blockId: 'p1', type: 'paragraph', text: '正文', editable: true },
    { blockId: 'p2', type: 'paragraph', text: '另一段', editable: true }
  ];
  vi.mocked(invokeOffice).mockImplementation(async (operation, input) => {
    if (operation !== 'transact') return view;
    const commands = input.commands as {
      type: string;
      blockId: string;
      start: number;
      count: number;
      text: string;
    }[];
    view = {
      ...view,
      version: view.version + 1,
      digest: `word-${view.version + 1}`,
      result: {
        inspect: {
          kind: 'docx',
          blocks: view.result!.inspect!.blocks!.map((block) => {
            const command = commands.find(
              (item) => item.type === 'replaceTextRange' && item.blockId === block.blockId
            );
            if (!command) return block;
            const text = [...(block.text ?? '')];
            text.splice(command.start, command.count, command.text);
            return { ...block, text: text.join('') };
          })
        }
      }
    };
    return view;
  });
  render(<OfficeDocumentEditor documentId="word" name="符号.docx" onClose={() => {}} />);
  const first = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  painterSelect(first, 2, 0);
  fireEvent.click(screen.getByRole('button', { name: '插入' }));
  fireEvent.mouseDown(screen.getByRole('button', { name: '符号' }));
  fireEvent.click(screen.getByRole('button', { name: '符号' }));
  const dialog = await screen.findByRole('dialog', { name: '插入符号' });
  fireEvent.click(within(dialog).getByRole('button', { name: '插入符号 ©' }));
  await waitFor(() => expect(first.textContent).toBe('正文©'));
  await waitFor(() =>
    expect(
      within(dialog).getByRole('button', { name: '插入符号 →' }).hasAttribute('disabled')
    ).toBe(false)
  );
  fireEvent.click(within(dialog).getByRole('button', { name: '插入符号 →' }));
  await waitFor(() => expect(first.textContent).toBe('正文©→'));
  const second = screen.getByRole('textbox', { name: '编辑第 2 段' });
  painterSelect(second, 1, 0);
  await waitFor(() =>
    expect(
      within(dialog).getByRole('button', { name: '插入符号 Ω' }).hasAttribute('disabled')
    ).toBe(false)
  );
  fireEvent.click(within(dialog).getByRole('button', { name: '插入符号 Ω' }));
  await waitFor(() => expect(second.textContent).toBe('另Ω一段'));
  expect(screen.getByRole('dialog', { name: '插入符号' })).toBe(dialog);
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
  expect(screen.queryByRole('dialog', { name: '插入符号' })).toBeNull();
});

it('toggles a character border on the selected text from the toolbar', async () => {
  view.result = {
    inspect: {
      kind: 'docx',
      blocks: [{ blockId: 'p1', type: 'paragraph', text: '正文', editable: true }]
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="边框.docx" onClose={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  selectWordText(editor);
  fireEvent.click(screen.getByRole('button', { name: '更多段落格式' }));
  fireEvent.click(await screen.findByRole('button', { name: '字符边框' }));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          { type: 'setRunStyle', blockId: 'p1', start: 0, count: 2, characterBorder: true }
        ]
      }),
      expect.any(String)
    )
  );
});

it('raises the selected text baseline from the character position menu', async () => {
  render(<OfficeDocumentEditor documentId="word" name="字符位置.docx" onClose={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  selectWordText(editor);
  fireEvent.click(screen.getByRole('button', { name: '更多段落格式' }));
  fireEvent.click(await screen.findByRole('button', { name: '字符位置' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '提升 2 磅' }));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setRunStyle', blockId: 'p1', start: 0, count: 2, positionPt: 2 }]
      }),
      expect.any(String)
    )
  );
});

it('applies a hollow outline effect to the selected text from the character menu', async () => {
  render(<OfficeDocumentEditor documentId="word" name="文字效果.docx" onClose={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  selectWordText(editor);
  fireEvent.click(screen.getByRole('button', { name: '更多段落格式' }));
  fireEvent.click(await screen.findByRole('button', { name: '文字效果' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '空心字' }));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setRunStyle', blockId: 'p1', start: 0, count: 2, outline: true }]
      }),
      expect.any(String)
    )
  );
});

it('clears the other raised/engraved effect when the opposite one is chosen', async () => {
  view.result = {
    inspect: {
      kind: 'docx',
      blocks: [
        {
          blockId: 'p1',
          type: 'paragraph',
          text: '正文',
          editable: true,
          runs: [{ text: '正文', format: { emboss: true } }]
        }
      ]
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="文字效果.docx" onClose={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  selectWordText(editor);
  fireEvent.click(screen.getByRole('button', { name: '更多段落格式' }));
  fireEvent.click(await screen.findByRole('button', { name: '文字效果' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '阴文' }));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          { type: 'setRunStyle', blockId: 'p1', start: 0, count: 2, imprint: true, emboss: false }
        ]
      }),
      expect.any(String)
    )
  );
});

it('applies a double strikethrough to the selected text from the toolbar', async () => {
  view.result = {
    inspect: {
      kind: 'docx',
      blocks: [{ blockId: 'p1', type: 'paragraph', text: 'Hello', editable: true }]
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="双删除线.docx" onClose={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  selectWordText(editor);
  fireEvent.click(screen.getByRole('button', { name: '更多段落格式' }));
  fireEvent.click(await screen.findByRole('button', { name: '双删除线' }));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setRunStyle', blockId: 'p1', start: 0, count: 5, doubleStrike: true }]
      }),
      expect.any(String)
    )
  );
});

it('toggles specVanish run formatting from the toolbar', async () => {
  render(<OfficeDocumentEditor documentId="word" name="大纲隐藏.docx" onClose={() => {}} />);
  const first = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.focus(first);
  restoreWordRange(first, { start: 0, count: 2 });
  fireEvent.mouseUp(first);
  fireEvent.click(await wordFormatControl('button', '大纲视图隐藏'));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setRunStyle', blockId: 'p1', start: 0, count: 2, specVanish: true }]
      }),
      expect.any(String)
    )
  );
});

it('toggles complex-script run formatting from the toolbar', async () => {
  render(<OfficeDocumentEditor documentId="word" name="复杂文字.docx" onClose={() => {}} />);
  const first = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.focus(first);
  restoreWordRange(first, { start: 0, count: 2 });
  fireEvent.mouseUp(first);
  fireEvent.click(await wordFormatControl('button', '复杂文字'));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setRunStyle', blockId: 'p1', start: 0, count: 2, complexScript: true }]
      }),
      expect.any(String)
    )
  );
});

it('increases the paragraph right indent in characters from the toolbar', async () => {
  render(<OfficeDocumentEditor documentId="word" name="右缩进.docx" onClose={() => {}} />);
  const first = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.focus(first);
  fireEvent.click(await wordFormatControl('button', '增加右缩进'));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setParagraphStyle', blockId: 'p1', rightChars: 1 }]
      }),
      expect.any(String)
    )
  );
});

it('toggles a todo checkbox control on the selected paragraph from the toolbar', async () => {
  view.result = {
    inspect: {
      kind: 'docx',
      blocks: [{ blockId: 'p1', type: 'paragraph', text: '买牛奶', editable: true }]
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="待办.docx" onClose={() => {}} />);
  const first = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.click(screen.getByRole('checkbox', { name: '自动保存' }));
  fireEvent.focus(first);
  restoreWordRange(first, { start: 0, count: 0 });
  fireEvent.mouseUp(first);
  fireEvent.click(screen.getByRole('button', { name: '更多段落格式' }));
  const todo = await screen.findByRole('button', { name: '待办事项' });
  fireEvent.click(todo);
  expect(screen.getByRole('checkbox', { name: '待办事项' })).toBeTruthy();
  fireEvent.click(todo);
  expect(screen.queryByRole('checkbox', { name: '待办事项' })).toBeNull();
  expect(todo.getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(todo);
  expect(todo.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setTodo', blockId: 'p1', present: true, checked: false }]
      }),
      expect.any(String)
    )
  );
});

it('applies a 着重号 emphasis mark to the selected text from the toolbar', async () => {
  view.result = {
    inspect: {
      kind: 'docx',
      blocks: [{ blockId: 'p1', type: 'paragraph', text: '正文', editable: true }]
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="着重号.docx" onClose={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  selectWordText(editor);
  fireEvent.click(screen.getByRole('button', { name: '更多段落格式' }));
  fireEvent.click(await screen.findByRole('button', { name: '着重号' }));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setRunStyle', blockId: 'p1', start: 0, count: 2, emphasisMark: true }]
      }),
      expect.any(String)
    )
  );
});

it('applies an underline colour to the selected text from the toolbar', async () => {
  view.result = {
    inspect: {
      kind: 'docx',
      blocks: [{ blockId: 'p1', type: 'paragraph', text: '正文', editable: true }]
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="下划线颜色.docx" onClose={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  selectWordText(editor);
  fireEvent.click(screen.getByRole('button', { name: '更多段落格式' }));
  fireEvent.click(await screen.findByRole('button', { name: '下划线颜色 更多选项' }));
  const palette = await screen.findByRole('listbox', { name: '下划线颜色分级色' });
  fireEvent.click(within(palette).getByRole('option', { name: '#2972F4' }));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          { type: 'setRunStyle', blockId: 'p1', start: 0, count: 2, underlineColor: '#2972F4' }
        ]
      }),
      expect.any(String)
    )
  );
});

it('toggles an inline Word checkbox repeatedly before saving', async () => {
  view.result = {
    inspect: {
      kind: 'docx',
      blocks: [
        {
          blockId: 'p1',
          type: 'paragraph',
          text: '买牛奶',
          editable: true,
          checkbox: { checked: false }
        }
      ]
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="待办.docx" onClose={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.click(screen.getByRole('checkbox', { name: '自动保存' }));
  fireEvent.focus(editor);
  const box = await screen.findByRole('checkbox', { name: '待办事项' });
  expect(box.getAttribute('aria-checked')).toBe('false');
  fireEvent.keyDown(box, { key: 'Enter' });
  expect(box.getAttribute('aria-checked')).toBe('true');
  fireEvent.keyDown(box, { key: 'Enter' });
  expect(box.getAttribute('aria-checked')).toBe('false');
  fireEvent.click(box);
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setTodo', blockId: 'p1', present: true, checked: true }]
      }),
      expect.any(String)
    )
  );
});

it('marks the selected text hidden from the character menu', async () => {
  render(<OfficeDocumentEditor documentId="word" name="隐藏文字.docx" onClose={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  selectWordText(editor);
  fireEvent.click(screen.getByRole('button', { name: '更多段落格式' }));
  fireEvent.click(await screen.findByRole('button', { name: '隐藏文字' }));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setRunStyle', blockId: 'p1', start: 0, count: 2, hidden: true }]
      }),
      expect.any(String)
    )
  );
});

it('toggles paragraph pagination flags from the toolbar', async () => {
  render(<OfficeDocumentEditor documentId="word" name="分页.docx" onClose={() => {}} />);
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  await chooseWordToolbar('专业工具栏');
  fireEvent.click(await wordFormatControl('button', '与下段同页'));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setParagraphStyle', blockId: 'p1', keepNext: true }]
      }),
      expect.any(String)
    )
  );
});

it('toggles page-break-before on the selected paragraph from the toolbar', async () => {
  render(<OfficeDocumentEditor documentId="word" name="段前分页.docx" onClose={() => {}} />);
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  await chooseWordToolbar('专业工具栏');
  fireEvent.click(await wordFormatControl('button', '段前分页'));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setParagraphStyle', blockId: 'p1', pageBreakBefore: true }]
      }),
      expect.any(String)
    )
  );
});

it('toggles contextual spacing on the selected paragraph from the toolbar', async () => {
  render(<OfficeDocumentEditor documentId="word" name="间距.docx" onClose={() => {}} />);
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  await chooseWordToolbar('专业工具栏');
  fireEvent.click(await wordFormatControl('button', '相同样式间不增加间距'));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setParagraphStyle', blockId: 'p1', contextualSpacing: true }]
      }),
      expect.any(String)
    )
  );
});

it('enables character kerning from the character menu', async () => {
  render(<OfficeDocumentEditor documentId="word" name="字距.docx" onClose={() => {}} />);
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  selectWordText(editor);
  fireEvent.click(screen.getByRole('button', { name: '更多段落格式' }));
  fireEvent.click(await screen.findByRole('button', { name: '字符间距调整' }));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setRunStyle', blockId: 'p1', start: 0, count: 2, kerningPt: 12 }]
      }),
      expect.any(String)
    )
  );
});

it('toggles snap to grid on the selected paragraph from the toolbar', async () => {
  render(<OfficeDocumentEditor documentId="word" name="网格.docx" onClose={() => {}} />);
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  await chooseWordToolbar('专业工具栏');
  fireEvent.click(await wordFormatControl('button', '对齐文档网格'));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setParagraphStyle', blockId: 'p1', snapToGrid: true }]
      }),
      expect.any(String)
    )
  );
});

it('toggles auto spacing between East Asian and Latin text from the toolbar', async () => {
  render(<OfficeDocumentEditor documentId="word" name="间距.docx" onClose={() => {}} />);
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  await chooseWordToolbar('专业工具栏');
  fireEvent.click(await wordFormatControl('button', '自动调整中文与西文的间距'));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setParagraphStyle', blockId: 'p1', autoSpaceDE: true }]
      }),
      expect.any(String)
    )
  );
});

it('toggles CJK punctuation overflow from the paragraph toolbar', async () => {
  render(<OfficeDocumentEditor documentId="word" name="版式.docx" onClose={() => {}} />);
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  await chooseWordToolbar('专业工具栏');
  fireEvent.click(await wordFormatControl('button', '允许标点溢出边界'));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setParagraphStyle', blockId: 'p1', overflowPunct: true }]
      }),
      expect.any(String)
    )
  );
});

it('toggles right-to-left paragraph direction from the toolbar', async () => {
  render(<OfficeDocumentEditor documentId="word" name="方向.docx" onClose={() => {}} />);
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  await chooseWordToolbar('专业工具栏');
  fireEvent.click(await wordFormatControl('button', '从右到左文字方向'));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setParagraphStyle', blockId: 'p1', rightToLeft: true }]
      }),
      expect.any(String)
    )
  );
});

it('sets a hanging indent on the selected paragraph from the toolbar', async () => {
  render(<OfficeDocumentEditor documentId="word" name="缩进.docx" onClose={() => {}} />);
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  await chooseWordToolbar('专业工具栏');
  await selectOption(await wordFormatControl('combobox', '悬挂缩进'), '悬挂缩进 2 字');
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setParagraphStyle', blockId: 'p1', hangingChars: 2 }]
      }),
      expect.any(String)
    )
  );
});

it('toggles automatic hyphenation suppression from the paragraph toolbar', async () => {
  render(<OfficeDocumentEditor documentId="word" name="断字.docx" onClose={() => {}} />);
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  await chooseWordToolbar('专业工具栏');
  fireEvent.click(await wordFormatControl('button', '禁止自动断字'));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setParagraphStyle', blockId: 'p1', suppressAutoHyphens: true }]
      }),
      expect.any(String)
    )
  );
});

it('excludes a paragraph from line numbering from the toolbar', async () => {
  render(<OfficeDocumentEditor documentId="word" name="行号.docx" onClose={() => {}} />);
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  await chooseWordToolbar('专业工具栏');
  fireEvent.click(await wordFormatControl('button', '禁止行号'));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setParagraphStyle', blockId: 'p1', suppressLineNumbers: true }]
      }),
      expect.any(String)
    )
  );
});

it('sets line-based paragraph spacing from the toolbar', async () => {
  render(<OfficeDocumentEditor documentId="word" name="间距.docx" onClose={() => {}} />);
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  await chooseWordToolbar('专业工具栏');
  await selectOption(await wordFormatControl('combobox', '段前段后间距'), '1 行');
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          { type: 'setParagraphStyle', blockId: 'p1', spaceBeforeLines: 1, spaceAfterLines: 1 }
        ]
      }),
      expect.any(String)
    )
  );
});

it('toggles mirrored indents from the paragraph toolbar', async () => {
  render(<OfficeDocumentEditor documentId="word" name="镜像.docx" onClose={() => {}} />);
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  await chooseWordToolbar('专业工具栏');
  fireEvent.click(await wordFormatControl('button', '镜像缩进'));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setParagraphStyle', blockId: 'p1', mirrorIndents: true }]
      }),
      expect.any(String)
    )
  );
});

it('toggles East Asian line-breaking rules from the paragraph toolbar', async () => {
  render(<OfficeDocumentEditor documentId="word" name="禁则.docx" onClose={() => {}} />);
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  await chooseWordToolbar('专业工具栏');
  fireEvent.click(await wordFormatControl('button', '东亚换行规则'));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setParagraphStyle', blockId: 'p1', kinsoku: true }]
      }),
      expect.any(String)
    )
  );
});

it('toggles top-line punctuation hanging from the paragraph toolbar', async () => {
  render(<OfficeDocumentEditor documentId="word" name="悬挂.docx" onClose={() => {}} />);
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  await chooseWordToolbar('专业工具栏');
  fireEvent.click(await wordFormatControl('button', '顶部标点悬挂'));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setParagraphStyle', blockId: 'p1', topLinePunct: true }]
      }),
      expect.any(String)
    )
  );
});

it('skips proofing on the selected Word text from the toolbar', async () => {
  render(<OfficeDocumentEditor documentId="word" name="拼写.docx" onClose={() => {}} />);
  const first = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.focus(first);
  restoreWordRange(first, { start: 0, count: 2 });
  fireEvent.mouseUp(first);
  fireEvent.click(await wordFormatControl('button', '忽略拼写检查'));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setRunStyle', blockId: 'p1', start: 0, count: 2, noProof: true }]
      }),
      expect.any(String)
    )
  );
});

it('toggles auto-adjust right indent from the paragraph toolbar', async () => {
  render(<OfficeDocumentEditor documentId="word" name="缩进.docx" onClose={() => {}} />);
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  await chooseWordToolbar('专业工具栏');
  fireEvent.click(await wordFormatControl('button', '自动调整右缩进'));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setParagraphStyle', blockId: 'p1', adjustRightInd: true }]
      }),
      expect.any(String)
    )
  );
});

it('toggles right-to-left run direction from the toolbar', async () => {
  render(<OfficeDocumentEditor documentId="word" name="方向.docx" onClose={() => {}} />);
  const first = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.focus(first);
  restoreWordRange(first, { start: 0, count: 2 });
  fireEvent.mouseUp(first);
  fireEvent.click(await wordFormatControl('button', '从右到左文字'));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setRunStyle', blockId: 'p1', start: 0, count: 2, rtl: true }]
      }),
      expect.any(String)
    )
  );
});

it('toggles web-hidden run formatting from the toolbar', async () => {
  render(<OfficeDocumentEditor documentId="word" name="隐藏.docx" onClose={() => {}} />);
  const first = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.focus(first);
  restoreWordRange(first, { start: 0, count: 2 });
  fireEvent.mouseUp(first);
  fireEvent.click(await wordFormatControl('button', '网页版隐藏'));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setRunStyle', blockId: 'p1', start: 0, count: 2, webHidden: true }]
      }),
      expect.any(String)
    )
  );
});

it('sets vertical character alignment from the paragraph toolbar', async () => {
  render(<OfficeDocumentEditor documentId="word" name="对齐.docx" onClose={() => {}} />);
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  await chooseWordToolbar('专业工具栏');
  await selectOption(await wordFormatControl('combobox', '字符垂直对齐'), '居中对齐');
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setParagraphStyle', blockId: 'p1', textAlignment: 'center' }]
      }),
      expect.any(String)
    )
  );
});

it('sets a paragraph outline level from the paragraph toolbar', async () => {
  render(<OfficeDocumentEditor documentId="word" name="大纲.docx" onClose={() => {}} />);
  fireEvent.focus(await screen.findByRole('textbox', { name: '编辑第 1 段' }));
  await chooseWordToolbar('专业工具栏');
  await selectOption(await wordFormatControl('combobox', '大纲级别'), '2 级');
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setParagraphStyle', blockId: 'p1', outlineLevel: 1 }]
      }),
      expect.any(String)
    )
  );
});

it('toggles all-caps run formatting from the toolbar', async () => {
  render(<OfficeDocumentEditor documentId="word" name="大写.docx" onClose={() => {}} />);
  const first = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.focus(first);
  restoreWordRange(first, { start: 0, count: 2 });
  fireEvent.mouseUp(first);
  fireEvent.click(await wordFormatControl('button', '全部大写字母'));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setRunStyle', blockId: 'p1', start: 0, count: 2, caps: true }]
      }),
      expect.any(String)
    )
  );
});

it('toggles small-caps run formatting from the toolbar', async () => {
  render(<OfficeDocumentEditor documentId="word" name="小型大写.docx" onClose={() => {}} />);
  const first = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  fireEvent.focus(first);
  restoreWordRange(first, { start: 0, count: 2 });
  fireEvent.mouseUp(first);
  fireEvent.click(await wordFormatControl('button', '小型大写字母'));
  fireEvent.click(await screen.findByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setRunStyle', blockId: 'p1', start: 0, count: 2, smallCaps: true }]
      }),
      expect.any(String)
    )
  );
});

it('opens a saved read-only ruby paragraph and removes its guide from the toolbar', async () => {
  view.result = {
    inspect: {
      kind: 'docx',
      blocks: [
        {
          blockId: 'p1',
          type: 'paragraph',
          text: '文字',
          editable: false,
          ruby: [{ text: '文字', rubyText: 'wén zì', start: 0 }]
        }
      ]
    }
  };
  render(<OfficeDocumentEditor documentId="word" name="拼音.docx" onClose={() => {}} />);
  fireEvent.focus(await screen.findByRole('group', { name: '第 1 段' }));
  fireEvent.click(await wordFormatControl('button', '拼音指南'));
  const dialog = await screen.findByRole('dialog', { name: '拼音指南' });
  fireEvent.click(within(dialog).getByRole('button', { name: '移除拼音' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          {
            type: 'setRuby',
            blockId: 'p1',
            start: 0,
            count: 2,
            expectedText: '文字',
            rubyText: null
          }
        ]
      }),
      expect.any(String)
    )
  );
});
