import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { selectedOption, selectOption } from '@keeco/shared/test/selectOption';
import { renderText } from '@keeco/office-kernel/text';
import type { ComponentProps } from 'react';
import type { OfficeElement, OfficeSelection } from '@keeco/shared/api/types/office';
import { OfficePptEditor } from './OfficePptEditor';
import { OfficePptTextEditor, selectOfficeTextRange, editorText } from './OfficePptTextEditor';
import { insertSlideLayoutIds } from './OfficePptAdvancedTools';
import { officePptSlideSize } from './OfficePptStartMenus';
import { OfficeViewActive } from './officeViewState';
import type { OfficeSession } from './useOfficeSession';
import { uploadAgentAttachment } from '@keeco/shared/api/agentAttachments';

vi.mock('@keeco/shared/api/agentAttachments', () => ({ uploadAgentAttachment: vi.fn() }));

it('offers the package layouts when a presentation has a cover layout', () => {
  expect(
    insertSlideLayoutIds([
      'cover',
      'agenda',
      'section',
      'bullets',
      'columns',
      'comparison',
      'picture',
      'data',
      'quote',
      'end'
    ])
  ).toEqual([
    'cover',
    'agenda',
    'section',
    'bullets',
    'columns',
    'comparison',
    'picture',
    'data',
    'quote',
    'end'
  ]);
  expect(insertSlideLayoutIds(undefined)).toContain('hero');
  expect(insertSlideLayoutIds(['Blank'])).toContain('steps');
});

const elements: OfficeElement[] = ['标题', '说明'].map((name, index) => ({
  elementId: `shape-${index}`,
  name,
  text: name,
  kind: 'shape',
  capability: 'editableVerified',
  paragraphs: [
    {
      paragraphId: `paragraph-${index}`,
      text: name,
      runs: [{ startScalar: 0, endScalar: [...name].length }]
    }
  ],
  transformEditable: true,
  xEmu: 100_000,
  yEmu: 100_000 + index * 600_000,
  cxEmu: 1_000_000,
  cyEmu: 500_000
}));
const session = {
  document: {
    documentId: 'deck',
    version: 1,
    digest: 'v1',
    format: 'pptx',
    result: { inspect: {} }
  },
  values: {},
  capabilities: {},
  apply: vi.fn(),
  prepareAgentReference: vi.fn()
} as unknown as OfficeSession;
const selection = (element?: OfficeElement, slideId = 'slide-1'): OfficeSelection => ({
  documentId: 'deck',
  version: 1,
  digest: 'v1',
  format: 'pptx',
  name: '发布.pptx',
  slideId,
  elementId: element?.elementId,
  label: `第 1 页 · ${element?.name ?? '整页'}`
});
function workspace(
  active = true,
  slideId = 'slide-1',
  extra: Partial<ComponentProps<typeof OfficePptEditor>> = {}
) {
  return (
    <OfficeViewActive.Provider value={active}>
      <OfficePptEditor
        session={session}
        slide={{ slideId, elements }}
        svg="<svg xmlns='http://www.w3.org/2000/svg'/>"
        label="第 1 页"
        onSelection={vi.fn()}
        selectionForElement={(element) => selection(element, slideId)}
        onAddAnnotation={vi.fn()}
        {...extra}
      />
    </OfficeViewActive.Provider>
  );
}
const object = (name = '标题') => screen.getByRole('button', { name: `选择 ${name}` });
const comment = (name = '标题') => screen.getByRole('button', { name: `给 ${name} 添加批注` });
const textEditor = (name = '标题') =>
  screen.getByRole('textbox', { name: `编辑 ${name}` }) as HTMLDivElement;
it.each(['标题', '\nA😀\n\nB\n'])(
  'uses a transparent native input buffer without changing logical text: %s',
  (text) => {
    const element: OfficeElement = {
      ...elements[0]!,
      text,
      paragraphs: text.split('\n').map((text, index) => ({ paragraphId: `p-${index}`, text }))
    };
    const onInput = vi.fn();
    const onSelect = vi.fn();
    const { container } = render(
      <OfficePptTextEditor
        element={element}
        svg="<svg/>"
        svgScale={1}
        style={{}}
        ariaLabel="编辑 标题"
        onInput={onInput}
        onSoftBreak={vi.fn()}
        onSelect={onSelect}
        onBlur={vi.fn()}
        onCompositionStart={vi.fn()}
        onCompositionEnd={vi.fn()}
        onKeyDown={vi.fn()}
      />
    );
    const input = container.querySelector('[data-office-text-editor]') as HTMLDivElement;
    expect(input.style.color).toBe('transparent');
    expect(input.style.caretColor).toBe('transparent');
    expect(editorText(input)).toBe(text);
    fireEvent.input(input);
    expect(onInput).toHaveBeenLastCalledWith(text, []);
    selectEditorText(input, 0, [...text].length);
    expect(onSelect).toHaveBeenLastCalledWith({
      start: 0,
      end: [...text].length,
      text,
      fullText: text
    });
  }
);
it('turns Shift+Enter into a soft-break callback at the current scalar caret', () => {
  const element = elements[0]!;
  const onInput = vi.fn();
  const onSoftBreak = vi.fn();
  const { container } = render(
    <OfficePptTextEditor
      element={element}
      svg="<svg/>"
      svgScale={1}
      style={{}}
      ariaLabel="编辑 标题"
      onInput={onInput}
      onSoftBreak={onSoftBreak}
      onSelect={vi.fn()}
      onBlur={vi.fn()}
      onCompositionStart={vi.fn()}
      onCompositionEnd={vi.fn()}
      onKeyDown={vi.fn()}
    />
  );
  const input = container.querySelector('[data-office-text-editor]') as HTMLDivElement;
  selectOfficeTextRange(input, 1, 1);
  fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
  expect(onSoftBreak).toHaveBeenCalledWith(1, '标\n题', [1]);
  expect(onInput).toHaveBeenLastCalledWith('标\n题', [1]);
  expect(editorText(input)).toBe('标\n题');
});
it('keeps the same visible SVG text nodes when entering and leaving editing', () => {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg"><g data-element="shape-0"><text data-paragraph-index="0"><tspan data-text-start="0" data-text-end="1">标</tspan></text><text data-paragraph-index="0"><tspan data-text-start="1" data-text-end="2">题</tspan></text></g></svg>';
  const mounted = render(workspace(true, 'slide-1', { svg }));
  const lines = [...mounted.container.querySelectorAll('.office-ppt-scene text')];
  fireEvent.doubleClick(object());
  expect([...mounted.container.querySelectorAll('.office-ppt-scene text')]).toEqual(lines);
  for (const line of lines) expect(line.getAttribute('visibility')).toBeNull();
  fireEvent.keyDown(textEditor(), { key: 'Escape' });
  expect([...mounted.container.querySelectorAll('.office-ppt-scene text')]).toEqual(lines);
});
it('routes Shift+Enter to the native soft-break command', () => {
  vi.mocked(session.apply).mockClear();
  render(workspace());
  fireEvent.doubleClick(object());
  const input = textEditor();
  selectOfficeTextRange(input, 1, 1);
  fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
  expect(session.apply).toHaveBeenCalledWith(
    expect.any(String),
    [
      expect.objectContaining({
        type: 'setSoftBreak',
        elementId: 'shape-0',
        paragraphId: 'paragraph-0',
        offset: 1,
        expectedText: '标题',
        action: 'insert'
      })
    ],
    '标\n题'
  );
});
it('paints draft text immediately and keeps it through blur until acknowledged', () => {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg"><g data-element="shape-0"><text>标题</text></g></svg>';
  const mounted = render(workspace(true, 'slide-1', { svg }));
  fireEvent.doubleClick(object());
  changeEditorText(textEditor(), '新标题');
  const scene = mounted.container.querySelector('.office-ppt-scene')!;
  expect(scene.querySelector('[data-element="shape-0"]')?.textContent).toBe('新标题');
  fireEvent.keyDown(textEditor(), { key: 'Escape' });
  expect(scene.querySelector('[data-element="shape-0"]')?.textContent).toBe('新标题');
});

it('stages coauthored text against the current shape as soon as IME input is confirmed', () => {
  const stage = vi.fn();
  const apply = vi.fn();
  render(workspace(true, 'slide-1', { session: { ...session, coediting: true, stage, apply } }));
  fireEvent.doubleClick(object());
  const input = textEditor();
  fireEvent.compositionStart(input);
  changeEditorText(input, 'biao');
  expect(stage).not.toHaveBeenCalled();
  input.textContent = '新标题';
  fireEvent.compositionEnd(input);
  expect(stage).toHaveBeenCalledWith(
    'text:shape-0',
    [expect.objectContaining({ type: 'replaceTextRange', elementId: 'shape-0', text: '新' })],
    '新标题'
  );
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(stage).toHaveBeenCalledOnce();
  expect(apply).not.toHaveBeenCalled();
});
function selectEditorText(input: HTMLDivElement, start: number, end: number) {
  selectOfficeTextRange(input, start, end);
  fireEvent.mouseUp(input);
}
function changeEditorText(input: HTMLDivElement, text: string) {
  input.textContent = text;
  fireEvent.input(input);
}
async function openComment() {
  fireEvent.click(comment());
  return screen.findByRole('region', { name: '文档批注' });
}
async function chooseToolbarMode(label: string) {
  fireEvent.click(screen.getByRole('button', { name: '工具栏切换' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: label }));
}
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('adapts tool groups to pane width without losing selection or narrow-pane insertion', async () => {
  let resizeToolbar: (width: number) => void = () => {};
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(element: Element) {
        if (element.classList.contains('office-ppt-toolbar-shell')) {
          resizeToolbar = (width) =>
            this.callback(
              [{ target: element, contentRect: { width } } as ResizeObserverEntry],
              this as unknown as ResizeObserver
            );
        }
      }
      unobserve() {}
      disconnect() {}
    }
  );
  render(workspace());
  fireEvent.click(object('说明'));
  act(() => resizeToolbar(586));
  expect(screen.queryByRole('button', { name: '文本框更多选项' })).toBeNull();
  expect(screen.queryByRole('button', { name: '形状' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '幻灯片插入' }));
  expect(await screen.findByRole('button', { name: '文本框更多选项' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '形状' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '幻灯片插入' }));

  fireEvent.click(screen.getByRole('button', { name: '字体' }));
  act(() => resizeToolbar(1000));
  expect(screen.queryByRole('button', { name: '字体' })).toBeNull();
  const font = screen.getByRole('group', { name: '幻灯片字体工具' });
  expect(font.closest('.office-ppt-toolbar-shell')).toBeTruthy();
  fireEvent.click(within(font).getByRole('button', { name: '加粗' }));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.arrayContaining([
      expect.objectContaining({ type: 'setElementStyle', elementId: 'shape-1', bold: true })
    ]),
    undefined
  );
  expect(screen.getByRole('button', { name: '段落' })).toBeTruthy();
  act(() => resizeToolbar(1200));
  expect(screen.queryByRole('button', { name: '段落' })).toBeNull();
  expect(
    screen.getByRole('group', { name: '幻灯片段落工具' }).closest('.office-ppt-toolbar-shell')
  ).toBeTruthy();
  act(() => resizeToolbar(586));
  expect(screen.queryByRole('group', { name: '幻灯片字体工具' })).toBeNull();
  expect(screen.queryByRole('group', { name: '幻灯片段落工具' })).toBeNull();
  expect(screen.getByRole('button', { name: '字体' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '段落' })).toBeTruthy();
});

it('keeps font commands in the flyout and targets the selected object with the existing action', async () => {
  render(workspace());
  fireEvent.click(screen.getByRole('button', { name: '字体' }));
  let panel = await screen.findByRole('group', { name: '幻灯片字体工具' });
  expect((within(panel).getByRole('button', { name: '加粗' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  expect(
    (within(panel).getByRole('button', { name: '删除线' }) as HTMLButtonElement).disabled
  ).toBe(true);
  expect((within(panel).getByRole('button', { name: '上标' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  expect((within(panel).getByRole('button', { name: '下标' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  expect(within(panel).getByLabelText('增大字号 · 请先选中可编辑文字对象')).toBeTruthy();
  expect(within(panel).getByLabelText('减小字号 · 请先选中可编辑文字对象')).toBeTruthy();
  expect(within(panel).getByLabelText('字符间距 · 请先选中可编辑文字对象')).toBeTruthy();
  expect(within(panel).getByLabelText('文本高亮颜色 · 请先选中可编辑文字对象')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '字体' }));
  fireEvent.click(object('说明'));
  fireEvent.click(screen.getByRole('button', { name: '字体' }));
  panel = await screen.findByRole('group', { name: '幻灯片字体工具' });
  fireEvent.click(within(panel).getByRole('button', { name: '加粗' }));
  expect(session.apply).toHaveBeenCalledWith(
    expect.any(String),
    expect.arrayContaining([
      expect.objectContaining({ type: 'setElementStyle', elementId: 'shape-1', bold: true })
    ]),
    undefined
  );
});

it('sets the selected object font and resets it to the theme font', async () => {
  render(workspace());
  fireEvent.click(object('说明'));
  fireEvent.click(screen.getByRole('button', { name: '字体' }));
  const panel = await screen.findByRole('group', { name: '幻灯片字体工具' });
  await selectOption(within(panel).getByRole('combobox', { name: '幻灯片字体' }), '黑体');
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.arrayContaining([
      expect.objectContaining({
        type: 'setElementStyle',
        elementId: 'shape-1',
        fontEa: '黑体',
        fontLatin: '黑体'
      })
    ]),
    undefined
  );
});

it('picks and clears whole-object text highlighting through the shared color palette', async () => {
  render(workspace());
  fireEvent.click(object('说明'));
  fireEvent.click(screen.getByRole('button', { name: '字体' }));
  const panel = await screen.findByRole('group', { name: '幻灯片字体工具' });
  fireEvent.click(within(panel).getByRole('button', { name: '文本高亮颜色' }));
  const palette = await screen.findByRole('listbox', { name: '文本高亮颜色' });
  fireEvent.click(within(palette).getByRole('option', { name: '#FADB14' }));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    [
      expect.objectContaining({
        type: 'setElementStyle',
        elementId: 'shape-1',
        highlightColor: '#FADB14'
      })
    ],
    undefined
  );
  await waitFor(() => expect(screen.queryByRole('listbox', { name: '文本高亮颜色' })).toBeNull());
  fireEvent.click(within(panel).getByRole('button', { name: '文本高亮颜色' }));
  const reopenedPalette = await screen.findByRole('listbox', { name: '文本高亮颜色' });
  fireEvent.click(within(reopenedPalette).getByRole('option', { name: '无高亮' }));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    [
      expect.objectContaining({
        type: 'setElementStyle',
        elementId: 'shape-1',
        highlightColor: 'transparent'
      })
    ],
    undefined
  );
});

it('reflects imported highlight colors and does not mark mixed colors as no highlight', async () => {
  const view = render(
    workspace(true, 'slide-1', {
      slide: { slideId: 'slide-1', elements: [{ ...elements[0]!, highlightColor: '#FADB14' }] }
    })
  );
  fireEvent.click(object());
  fireEvent.click(screen.getByRole('button', { name: '字体' }));
  const panel = await screen.findByRole('group', { name: '幻灯片字体工具' });
  fireEvent.click(within(panel).getByRole('button', { name: '文本高亮颜色' }));
  const palette = await screen.findByRole('listbox', { name: '文本高亮颜色' });
  expect(
    within(palette).getByRole('option', { name: '#FADB14' }).getAttribute('aria-selected')
  ).toBe('true');
  const mixed = {
    ...elements[0]!,
    paragraphs: [
      {
        paragraphId: 'p',
        text: '标题',
        runs: [
          { startScalar: 0, endScalar: 1, highlightColor: '#FADB14' },
          { startScalar: 1, endScalar: 2, highlightColor: 'transparent' }
        ]
      }
    ]
  };
  view.rerender(workspace(true, 'slide-1', { slide: { slideId: 'slide-1', elements: [mixed] } }));
  expect(
    within(panel).getByRole('button', { name: '文本高亮颜色' }).getAttribute('aria-description')
  ).toBe('混合格式');
  expect(
    within(palette).getByRole('option', { name: '无高亮' }).getAttribute('aria-selected')
  ).toBe('false');
});

it('applies and clears highlighting on exactly the selected text range', async () => {
  render(workspace());
  fireEvent.doubleClick(object());
  selectEditorText(textEditor(), 0, 1);
  fireEvent.click(screen.getByRole('button', { name: '字体' }));
  const panel = await screen.findByRole('group', { name: '幻灯片字体工具' });
  const highlight = within(panel).getByRole('button', { name: '文本高亮颜色' });
  expect((highlight as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(highlight);
  const palette = await screen.findByRole('listbox', { name: '文本高亮颜色' });
  fireEvent.click(within(palette).getByRole('option', { name: '#FADB14' }));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    [
      expect.objectContaining({
        type: 'setTextRangeStyle',
        elementId: 'shape-0',
        range: { startScalar: 0, endScalar: 1 },
        expectedText: '标',
        highlightColor: '#FADB14'
      })
    ],
    undefined
  );
  await waitFor(() => expect(screen.queryByRole('listbox', { name: '文本高亮颜色' })).toBeNull());
  fireEvent.click(within(panel).getByRole('button', { name: '文本高亮颜色' }));
  const reopenedPalette = await screen.findByRole('listbox', { name: '文本高亮颜色' });
  fireEvent.click(within(reopenedPalette).getByRole('option', { name: '无高亮' }));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    [
      expect.objectContaining({
        type: 'setTextRangeStyle',
        elementId: 'shape-0',
        range: { startScalar: 0, endScalar: 1 },
        expectedText: '标',
        highlightColor: 'transparent'
      })
    ],
    undefined
  );
});

it('shows the selected run highlight rather than mixed colors elsewhere in the object', async () => {
  const element = {
    ...elements[0]!,
    paragraphs: [
      {
        paragraphId: 'p',
        text: '标题',
        runs: [
          { startScalar: 0, endScalar: 1, highlightColor: '#FADB14' },
          { startScalar: 1, endScalar: 2, highlightColor: '#52C41A' }
        ]
      }
    ]
  };
  render(workspace(true, 'slide-1', { slide: { slideId: 'slide-1', elements: [element] } }));
  fireEvent.doubleClick(object());
  selectEditorText(textEditor(), 1, 2);
  fireEvent.click(screen.getByRole('button', { name: '字体' }));
  const panel = await screen.findByRole('group', { name: '幻灯片字体工具' });
  const highlight = within(panel).getByRole('button', { name: '文本高亮颜色' });
  expect(highlight.getAttribute('aria-description')).toBeNull();
  fireEvent.click(highlight);
  const palette = await screen.findByRole('listbox', { name: '文本高亮颜色' });
  expect(
    within(palette).getByRole('option', { name: '#52C41A' }).getAttribute('aria-selected')
  ).toBe('true');
  expect(
    within(palette).getByRole('option', { name: '#FADB14' }).getAttribute('aria-selected')
  ).toBe('false');
});

it('does not widen an unsaved text selection to whole-object highlighting', async () => {
  render(workspace());
  fireEvent.doubleClick(object());
  changeEditorText(textEditor(), '新增标题');
  selectEditorText(textEditor(), 0, 1);
  fireEvent.click(screen.getByRole('button', { name: '字体' }));
  const panel = await screen.findByRole('group', { name: '幻灯片字体工具' });
  const highlight = within(panel).getByRole('button', { name: '文本高亮颜色' });
  expect((highlight as HTMLButtonElement).disabled).toBe(true);
  expect(highlight.title).toContain('先保存文字修改');
});

it('applies whole-object character spacing presets and resets to standard', async () => {
  const view = render(workspace());
  fireEvent.click(object('说明'));
  fireEvent.click(screen.getByRole('button', { name: '字体' }));
  const panel = await screen.findByRole('group', { name: '幻灯片字体工具' });
  const control = within(panel).getByRole('button', { name: '字符间距' });
  fireEvent.click(control);
  fireEvent.click(await screen.findByRole('radio', { name: '松 (+1.5 pt)' }));
  expect(control.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(control);
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    [
      expect.objectContaining({
        type: 'setElementStyle',
        elementId: 'shape-1',
        characterSpacingPt: 1.5
      })
    ],
    undefined
  );
  view.rerender(
    workspace(true, 'slide-1', {
      slide: {
        slideId: 'slide-1',
        elements: elements.map((element) => ({ ...element, characterSpacingPt: 1.5 }))
      }
    })
  );
  fireEvent.click(within(panel).getByRole('button', { name: '字符间距' }));
  fireEvent.click(await screen.findByRole('radio', { name: '标准 (0 pt)' }));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    [
      expect.objectContaining({
        type: 'setElementStyle',
        elementId: 'shape-1',
        characterSpacingPt: 0
      })
    ],
    undefined
  );
});

it('displays imported character spacing without silently replacing non-preset values', async () => {
  render(
    workspace(true, 'slide-1', {
      slide: { slideId: 'slide-1', elements: [{ ...elements[0]!, characterSpacingPt: 2.25 }] }
    })
  );
  fireEvent.click(object());
  fireEvent.click(screen.getByRole('button', { name: '字体' }));
  const panel = await screen.findByRole('group', { name: '幻灯片字体工具' });
  fireEvent.click(within(panel).getByRole('button', { name: '字符间距' }));
  expect(await screen.findByText('当前字符间距：2.25 pt')).toBeTruthy();
  expect(screen.getAllByRole('radio').every((radio) => !(radio as HTMLInputElement).checked)).toBe(
    true
  );
});

it('reports mixed character spacing across native runs', async () => {
  const element = {
    ...elements[0]!,
    paragraphs: [
      {
        paragraphId: 'p',
        text: '标题',
        runs: [
          { startScalar: 0, endScalar: 1, characterSpacingPt: -1.5 },
          { startScalar: 1, endScalar: 2, characterSpacingPt: 3 }
        ]
      }
    ]
  };
  render(workspace(true, 'slide-1', { slide: { slideId: 'slide-1', elements: [element] } }));
  fireEvent.click(object());
  fireEvent.click(screen.getByRole('button', { name: '字体' }));
  const panel = await screen.findByRole('group', { name: '幻灯片字体工具' });
  const spacing = within(panel).getByRole('button', { name: '字符间距' });
  fireEvent.click(spacing);
  expect(await screen.findByText('当前字符间距：混合格式')).toBeTruthy();
});

it('disables whole-object spacing while a text range is selected', async () => {
  render(workspace());
  fireEvent.doubleClick(object());
  selectEditorText(textEditor(), 0, 1);
  fireEvent.click(screen.getByRole('button', { name: '字体' }));
  const panel = await screen.findByRole('group', { name: '幻灯片字体工具' });
  const spacing = within(panel).getByRole('button', { name: '字符间距' });
  expect((spacing as HTMLButtonElement).disabled).toBe(true);
  expect(spacing.closest('[title]')?.getAttribute('title')).toContain('取消文字选区');
});

it('opens spacing choices below the icon and dismisses only that popup with Escape', async () => {
  render(workspace());
  fireEvent.click(object());
  fireEvent.click(screen.getByRole('button', { name: '字体' }));
  const panel = await screen.findByRole('group', { name: '幻灯片字体工具' });
  const control = within(panel).getByRole('button', { name: '字符间距' });
  expect(within(panel).queryByRole('combobox', { name: '字符间距' })).toBeNull();
  fireEvent.click(control);
  const choices = await screen.findByRole('radiogroup', { name: '字符间距（磅）' });
  expect(
    within(choices)
      .getAllByRole('radio')
      .map((radio) => (radio as HTMLInputElement).value)
  ).toEqual(['-3', '-1.5', '0', '1.5', '3']);
  const standard = within(choices).getByRole('radio', { name: '标准 (0 pt)' });
  expect((standard as HTMLInputElement).checked).toBe(true);
  expect(document.activeElement).toBe(standard);
  expect(choices.closest('.ant-popover')?.className).toContain('placement-bottomLeft');
  fireEvent.keyDown(standard, { key: 'Escape' });
  await waitFor(() => expect(control.getAttribute('aria-expanded')).toBe('false'));
  expect(document.activeElement).toBe(control);
  expect(screen.getByRole('group', { name: '幻灯片字体工具' })).toBeTruthy();
});

it('resets an explicit object font back to the theme font', async () => {
  render(
    workspace(true, 'slide-1', {
      slide: { slideId: 'slide-1', elements: [{ ...elements[0]!, fontEa: '宋体' }] }
    })
  );
  fireEvent.click(object('标题'));
  fireEvent.click(screen.getByRole('button', { name: '字体' }));
  const panel = await screen.findByRole('group', { name: '幻灯片字体工具' });
  await selectOption(within(panel).getByRole('combobox', { name: '幻灯片字体' }), '跟随当前主题');
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.arrayContaining([
      expect.objectContaining({
        type: 'setElementStyle',
        elementId: 'shape-0',
        fontEa: '',
        fontLatin: ''
      })
    ]),
    undefined
  );
});

it('steps the selected object font size through the preset ladder', async () => {
  render(workspace());
  fireEvent.click(object('说明'));
  fireEvent.click(screen.getByRole('button', { name: '字体' }));
  const panel = await screen.findByRole('group', { name: '幻灯片字体工具' });
  fireEvent.click(within(panel).getByRole('button', { name: '增大字号' }));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.arrayContaining([
      expect.objectContaining({ type: 'setElementStyle', elementId: 'shape-1', fontSizePt: 20 })
    ]),
    undefined
  );
  fireEvent.click(within(panel).getByRole('button', { name: '减小字号' }));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.arrayContaining([
      expect.objectContaining({ type: 'setElementStyle', elementId: 'shape-1', fontSizePt: 16 })
    ]),
    undefined
  );
});

it('toggles strikethrough for the selected text shape and exposes its pressed state', async () => {
  const mounted = render(
    workspace(true, 'slide-1', {
      slide: { slideId: 'slide-1', elements: [{ ...elements[0]!, strike: false }] }
    })
  );
  fireEvent.click(object('标题'));
  fireEvent.click(screen.getByRole('button', { name: '字体' }));
  const panel = await screen.findByRole('group', { name: '幻灯片字体工具' });
  const strike = within(panel).getByRole('button', { name: '删除线' });
  expect(strike.getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(strike);
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.arrayContaining([
      expect.objectContaining({ type: 'setElementStyle', elementId: 'shape-0', strike: true })
    ]),
    undefined
  );
  mounted.rerender(
    workspace(true, 'slide-1', {
      slide: { slideId: 'slide-1', elements: [{ ...elements[0]!, strike: true }] }
    })
  );
  expect(within(panel).getByRole('button', { name: '删除线' }).getAttribute('aria-pressed')).toBe(
    'true'
  );
  fireEvent.click(within(panel).getByRole('button', { name: '删除线' }));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.arrayContaining([
      expect.objectContaining({ type: 'setElementStyle', elementId: 'shape-0', strike: false })
    ]),
    undefined
  );
});

it('duplicates the selected object with a nudged frame', () => {
  render(workspace());
  fireEvent.click(object('说明'));
  fireEvent.click(screen.getByRole('button', { name: '复制选中对象' }));
  expect(session.apply).toHaveBeenLastCalledWith(
    'duplicate:shape-1',
    [
      expect.objectContaining({
        type: 'duplicateElement',
        elementId: 'shape-1',
        xEmu: 100_000 + 154_305,
        yEmu: 700_000 + 154_305,
        cxEmu: 1_000_000,
        cyEmu: 500_000
      })
    ],
    undefined
  );
});

it('does not offer duplication for a chart', () => {
  const chart: OfficeElement = {
    ...elements[0]!,
    elementId: 'chart-1',
    name: '图表',
    kind: 'chart',
    chart: {
      kind: 'column',
      categories: ['A'],
      series: [{ name: 'S', values: [1], color: '#000' }]
    }
  };
  render(workspace(true, 'slide-1', { slide: { slideId: 'slide-1', elements: [chart] } }));
  fireEvent.click(screen.getByRole('button', { name: '选择 图表' }));
  expect((screen.getByRole('button', { name: '复制选中对象' }) as HTMLButtonElement).disabled).toBe(
    true
  );
});

it('toggles superscript and subscript on the selected text range and reflects its run style', async () => {
  const text = '输6666入文字';
  const firstRun = (baseline?: number) => ({
    startScalar: 1,
    endScalar: 2,
    ...(baseline === undefined ? {} : { baseline })
  });
  const selectedElement: OfficeElement = {
    ...elements[0]!,
    text,
    paragraphs: [
      {
        paragraphId: 'paragraph-0',
        text,
        runs: [{ startScalar: 0, endScalar: [...text].length }]
      }
    ]
  };
  const mounted = render(
    workspace(true, 'slide-1', {
      slide: { slideId: 'slide-1', elements: [selectedElement, elements[1]!] }
    })
  );
  fireEvent.doubleClick(object('标题'));
  const input = textEditor();
  selectEditorText(input, 1, 2);
  fireEvent.click(screen.getByRole('button', { name: '字体' }));
  const panel = await screen.findByRole('group', { name: '幻灯片字体工具' });
  const superscript = within(panel).getByRole('button', { name: '上标' });
  const subscript = within(panel).getByRole('button', { name: '下标' });
  expect(superscript.getAttribute('aria-pressed')).toBe('false');
  expect(subscript.getAttribute('aria-pressed')).toBe('false');
  expect((superscript as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(superscript);
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.arrayContaining([
      expect.objectContaining({
        type: 'setTextRangeStyle',
        elementId: 'shape-0',
        range: { startScalar: 1, endScalar: 2 },
        expectedText: '6',
        baseline: 30000
      })
    ]),
    undefined
  );

  const rerenderWithBaseline = (baseline?: number) =>
    mounted.rerender(
      workspace(true, 'slide-1', {
        slide: {
          slideId: 'slide-1',
          elements: [
            {
              ...selectedElement,
              paragraphs: [
                {
                  paragraphId: 'paragraph-0',
                  text,
                  runs: [
                    { startScalar: 0, endScalar: 1 },
                    firstRun(baseline),
                    { startScalar: 2, endScalar: [...text].length }
                  ]
                }
              ]
            },
            elements[1]!
          ]
        }
      })
    );
  rerenderWithBaseline(30000);
  expect(within(panel).getByRole('button', { name: '上标' }).getAttribute('aria-pressed')).toBe(
    'true'
  );
  expect(within(panel).getByRole('button', { name: '下标' }).getAttribute('aria-pressed')).toBe(
    'false'
  );
  fireEvent.click(within(panel).getByRole('button', { name: '下标' }));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.arrayContaining([
      expect.objectContaining({
        type: 'setTextRangeStyle',
        elementId: 'shape-0',
        range: { startScalar: 1, endScalar: 2 },
        expectedText: '6',
        baseline: -25000
      })
    ]),
    undefined
  );

  rerenderWithBaseline(-25000);
  expect(within(panel).getByRole('button', { name: '下标' }).getAttribute('aria-pressed')).toBe(
    'true'
  );
  fireEvent.click(within(panel).getByRole('button', { name: '下标' }));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.arrayContaining([
      expect.objectContaining({
        type: 'setTextRangeStyle',
        elementId: 'shape-0',
        range: { startScalar: 1, endScalar: 2 },
        expectedText: '6',
        baseline: 0
      })
    ]),
    undefined
  );
});

it('keeps paragraph actions bound to selection and dismisses their flyout when collapsing the toolbar', async () => {
  render(workspace());
  fireEvent.click(screen.getByRole('button', { name: '段落' }));
  let panel = await screen.findByRole('group', { name: '幻灯片段落工具' });
  expect(
    (within(panel).getByRole('button', { name: '居中对齐' }) as HTMLButtonElement).disabled
  ).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '段落' }));
  fireEvent.click(object('说明'));
  fireEvent.click(screen.getByRole('button', { name: '段落' }));
  panel = await screen.findByRole('group', { name: '幻灯片段落工具' });
  fireEvent.click(within(panel).getByRole('button', { name: '居中对齐' }));
  expect(session.apply).toHaveBeenCalledWith(
    expect.any(String),
    expect.arrayContaining([
      expect.objectContaining({ type: 'setElementStyle', elementId: 'shape-1', align: 'center' })
    ]),
    undefined
  );
  await chooseToolbarMode('隐藏工具栏');
  await waitFor(() => expect(screen.queryByRole('group', { name: '幻灯片段落工具' })).toBeNull());
});

it('sets a bullet colour from the paragraph tools', async () => {
  render(workspace());
  fireEvent.click(object('说明'));
  fireEvent.click(screen.getByRole('button', { name: '段落' }));
  const panel = await screen.findByRole('group', { name: '幻灯片段落工具' });
  fireEvent.click(within(panel).getByRole('button', { name: '项目符号颜色' }));
  const palette = await screen.findByRole('listbox', { name: '项目符号颜色' });
  fireEvent.click(within(palette).getByRole('option', { name: '#FADB14' }));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    [
      expect.objectContaining({
        type: 'setParagraphProps',
        elementId: 'shape-1',
        paragraphId: 'paragraph-1',
        bulletColor: '#FADB14'
      })
    ],
    undefined
  );
});

it('changes the numbered bullet style for the selected object', async () => {
  render(
    workspace(true, 'slide-1', {
      slide: {
        slideId: 'slide-1',
        elements: [
          elements[0]!,
          {
            ...elements[1]!,
            paragraphs: [{ paragraphId: 'paragraph-1', text: '说明', bullet: 'number' as const }]
          }
        ]
      }
    })
  );
  fireEvent.click(object('说明'));
  fireEvent.click(screen.getByRole('button', { name: '段落' }));
  const panel = await screen.findByRole('group', { name: '幻灯片段落工具' });
  fireEvent.mouseDown(within(panel).getByRole('combobox', { name: '编号样式' }));
  fireEvent.click(await screen.findByText('i, ii, iii'));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    [
      expect.objectContaining({
        type: 'setParagraphProps',
        elementId: 'shape-1',
        paragraphId: 'paragraph-1',
        bullet: 'number',
        bulletNumberType: 'romanLcPeriod'
      })
    ],
    undefined
  );
});

it('toggles paragraph bullets and steps indent for the selected object', async () => {
  const view = render(workspace());
  fireEvent.click(object('说明'));
  fireEvent.click(screen.getByRole('button', { name: '段落' }));
  const panel = await screen.findByRole('group', { name: '幻灯片段落工具' });
  const bullets = within(panel).getByRole('button', { name: '项目符号' });
  expect(bullets.getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(bullets);
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    [
      expect.objectContaining({
        type: 'setParagraphProps',
        elementId: 'shape-1',
        paragraphId: 'paragraph-1',
        bullet: 'char',
        bulletChar: '•'
      })
    ],
    undefined
  );

  const withBullet = {
    ...elements[1]!,
    paragraphs: [
      { paragraphId: 'paragraph-1', text: '说明', bullet: 'char' as const, bulletChar: '•' }
    ]
  };
  view.rerender(
    workspace(true, 'slide-1', {
      slide: { slideId: 'slide-1', elements: [elements[0]!, withBullet] }
    })
  );
  const pressed = within(panel).getByRole('button', { name: '项目符号' });
  expect(pressed.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(pressed);
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    [expect.objectContaining({ type: 'setParagraphProps', elementId: 'shape-1', bullet: 'none' })],
    undefined
  );

  const outdent = within(panel).getByRole('button', { name: '减少缩进' });
  const indent = within(panel).getByRole('button', { name: '增加缩进' });
  expect((outdent as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(indent);
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    [
      expect.objectContaining({
        type: 'setParagraphProps',
        elementId: 'shape-1',
        paragraphId: 'paragraph-1',
        indentLevel: 1
      })
    ],
    undefined
  );

  const indented = {
    ...elements[1]!,
    paragraphs: [{ paragraphId: 'paragraph-1', text: '说明', indentLevel: 2 }]
  };
  view.rerender(
    workspace(true, 'slide-1', {
      slide: { slideId: 'slide-1', elements: [elements[0]!, indented] }
    })
  );
  expect(
    (within(panel).getByRole('button', { name: '减少缩进' }) as HTMLButtonElement).disabled
  ).toBe(false);
  fireEvent.click(within(panel).getByRole('button', { name: '减少缩进' }));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    [expect.objectContaining({ type: 'setParagraphProps', elementId: 'shape-1', indentLevel: 1 })],
    undefined
  );
});

it('sets paragraph line spacing and reflects the stored value', async () => {
  const view = render(workspace());
  fireEvent.click(object('说明'));
  fireEvent.click(screen.getByRole('button', { name: '段落' }));
  const panel = await screen.findByRole('group', { name: '幻灯片段落工具' });
  fireEvent.click(within(panel).getByRole('button', { name: '行间距' }));
  const choices = await screen.findByRole('radiogroup', { name: '行间距（倍）' });
  expect(screen.getByText('当前行间距：1 倍')).toBeTruthy();
  fireEvent.click(within(choices).getByRole('radio', { name: '1.5' }));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    [
      expect.objectContaining({
        type: 'setParagraphProps',
        elementId: 'shape-1',
        paragraphId: 'paragraph-1',
        lineSpacingPercent: 150
      })
    ],
    undefined
  );

  const spaced = {
    ...elements[1]!,
    paragraphs: [{ paragraphId: 'paragraph-1', text: '说明', lineSpacing: 1.5 }]
  };
  view.rerender(
    workspace(true, 'slide-1', {
      slide: { slideId: 'slide-1', elements: [elements[0]!, spaced] }
    })
  );
  fireEvent.click(within(panel).getByRole('button', { name: '行间距' }));
  expect(await screen.findByText('当前行间距：1.5 倍')).toBeTruthy();
  expect(
    (await screen.findByRole('radiogroup', { name: '行间距（倍）' })).querySelectorAll(
      'input:checked'
    ).length
  ).toBe(1);
});

it('sets paragraph before/after spacing and reflects the stored value', async () => {
  const view = render(workspace());
  fireEvent.click(object('说明'));
  fireEvent.click(screen.getByRole('button', { name: '段落' }));
  const panel = await screen.findByRole('group', { name: '幻灯片段落工具' });
  fireEvent.click(within(panel).getByRole('button', { name: '段前段后间距' }));
  const choices = await screen.findByRole('radiogroup', { name: '段前段后间距选项' });
  expect(screen.getByText('当前段前段后：0 磅')).toBeTruthy();
  fireEvent.click(within(choices).getByRole('radio', { name: '12 磅' }));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    [
      expect.objectContaining({
        type: 'setParagraphProps',
        elementId: 'shape-1',
        paragraphId: 'paragraph-1',
        spaceBeforePt: 12,
        spaceAfterPt: 12
      })
    ],
    undefined
  );

  const spaced = {
    ...elements[1]!,
    paragraphs: [{ paragraphId: 'paragraph-1', text: '说明', spaceBeforePt: 12, spaceAfterPt: 12 }]
  };
  view.rerender(
    workspace(true, 'slide-1', {
      slide: { slideId: 'slide-1', elements: [elements[0]!, spaced] }
    })
  );
  fireEvent.click(within(panel).getByRole('button', { name: '段前段后间距' }));
  expect(await screen.findByText('当前段前段后：12 磅')).toBeTruthy();
  expect(
    (await screen.findByRole('radiogroup', { name: '段前段后间距选项' })).querySelectorAll(
      'input:checked'
    ).length
  ).toBe(1);
});

it('reports mixed paragraph spacing when before and after disagree', async () => {
  const uneven = {
    ...elements[1]!,
    paragraphs: [{ paragraphId: 'paragraph-1', text: '说明', spaceBeforePt: 6, spaceAfterPt: 18 }]
  };
  render(
    workspace(true, 'slide-1', { slide: { slideId: 'slide-1', elements: [elements[0]!, uneven] } })
  );
  fireEvent.click(object('说明'));
  fireEvent.click(screen.getByRole('button', { name: '段落' }));
  const panel = await screen.findByRole('group', { name: '幻灯片段落工具' });
  fireEvent.click(within(panel).getByRole('button', { name: '段前段后间距' }));
  expect(await screen.findByText('当前段前段后：混合格式')).toBeTruthy();
});

it('reports mixed line spacing across paragraphs and keeps non-preset values unchecked', async () => {
  const mixed = {
    ...elements[1]!,
    paragraphs: [
      { paragraphId: 'paragraph-1', text: '第一段', lineSpacing: 1 },
      { paragraphId: 'paragraph-2', text: '第二段', lineSpacing: 2 }
    ]
  };
  render(
    workspace(true, 'slide-1', { slide: { slideId: 'slide-1', elements: [elements[0]!, mixed] } })
  );
  fireEvent.click(object('说明'));
  fireEvent.click(screen.getByRole('button', { name: '段落' }));
  const panel = await screen.findByRole('group', { name: '幻灯片段落工具' });
  fireEvent.click(within(panel).getByRole('button', { name: '行间距' }));
  expect(await screen.findByText('当前行间距：混合格式')).toBeTruthy();
  expect(screen.getAllByRole('radio').every((radio) => !(radio as HTMLInputElement).checked)).toBe(
    true
  );
});

it('sets the shape text body vertical anchor and reflects the stored value', async () => {
  const view = render(workspace());
  fireEvent.click(object('说明'));
  fireEvent.click(screen.getByRole('button', { name: '段落' }));
  const panel = await screen.findByRole('group', { name: '幻灯片段落工具' });
  fireEvent.click(within(panel).getByRole('button', { name: '垂直对齐' }));
  const choices = await screen.findByRole('radiogroup', { name: '垂直对齐选项' });
  fireEvent.click(within(choices).getByRole('radio', { name: '居中对齐' }));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    [
      expect.objectContaining({
        type: 'setElementStyle',
        elementId: 'shape-1',
        textAnchor: 'center'
      })
    ],
    undefined
  );

  const anchored = { ...elements[1]!, textAnchor: 'center' as const };
  view.rerender(
    workspace(true, 'slide-1', {
      slide: { slideId: 'slide-1', elements: [elements[0]!, anchored] }
    })
  );
  fireEvent.click(within(panel).getByRole('button', { name: '垂直对齐' }));
  expect(
    (await screen.findByRole('radiogroup', { name: '垂直对齐选项' })).querySelectorAll(
      'input:checked'
    ).length
  ).toBe(1);
});

it('sets the shape text body auto-fit and reflects the stored mode', async () => {
  const view = render(workspace());
  fireEvent.click(object('说明'));
  fireEvent.click(screen.getByRole('button', { name: '段落' }));
  const panel = await screen.findByRole('group', { name: '幻灯片段落工具' });
  fireEvent.click(within(panel).getByRole('button', { name: '自动调整' }));
  const choices = await screen.findByRole('radiogroup', { name: '自动调整选项' });
  fireEvent.click(within(choices).getByRole('radio', { name: '溢出时缩小文字' }));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    [
      expect.objectContaining({
        type: 'setElementStyle',
        elementId: 'shape-1',
        autoFit: 'shrinkText'
      })
    ],
    undefined
  );

  const fitted = { ...elements[1]!, autoFit: 'shrinkText' as const };
  view.rerender(
    workspace(true, 'slide-1', {
      slide: { slideId: 'slide-1', elements: [elements[0]!, fitted] }
    })
  );
  fireEvent.click(within(panel).getByRole('button', { name: '自动调整' }));
  expect(
    (await screen.findByRole('radiogroup', { name: '自动调整选项' })).querySelectorAll(
      'input:checked'
    ).length
  ).toBe(1);
});

it('displays imported exact-point line spacing without checking a preset', async () => {
  const spaced = {
    ...elements[1]!,
    paragraphs: [{ paragraphId: 'paragraph-1', text: '说明', lineSpacing: 1.23 }]
  };
  render(
    workspace(true, 'slide-1', { slide: { slideId: 'slide-1', elements: [elements[0]!, spaced] } })
  );
  fireEvent.click(object('说明'));
  fireEvent.click(screen.getByRole('button', { name: '段落' }));
  const panel = await screen.findByRole('group', { name: '幻灯片段落工具' });
  fireEvent.click(within(panel).getByRole('button', { name: '行间距' }));
  expect(await screen.findByText('当前行间距：1.23 倍')).toBeTruthy();
  expect(screen.getAllByRole('radio').every((radio) => !(radio as HTMLInputElement).checked)).toBe(
    true
  );
});

it('sets two-end paragraph alignment through the paragraph command, not the shape style', async () => {
  const view = render(workspace());
  fireEvent.click(object('说明'));
  fireEvent.click(screen.getByRole('button', { name: '段落' }));
  const panel = await screen.findByRole('group', { name: '幻灯片段落工具' });
  const justify = within(panel).getByRole('button', { name: '两端对齐' });
  expect(justify.getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(justify);
  // setElementStyle's align rejects justify; the paragraph command carries it.
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    [
      expect.objectContaining({
        type: 'setParagraphProps',
        elementId: 'shape-1',
        paragraphId: 'paragraph-1',
        align: 'justify'
      })
    ],
    undefined
  );
  view.rerender(
    workspace(true, 'slide-1', {
      slide: {
        slideId: 'slide-1',
        elements: [
          elements[0]!,
          {
            ...elements[1]!,
            paragraphs: [{ paragraphId: 'paragraph-1', text: '说明', align: 'justify' }]
          }
        ]
      }
    })
  );
  expect(within(panel).getByRole('button', { name: '两端对齐' }).getAttribute('aria-pressed')).toBe(
    'true'
  );
});

it('sets distributed paragraph alignment through the paragraph command', async () => {
  const view = render(workspace());
  fireEvent.click(object('说明'));
  fireEvent.click(screen.getByRole('button', { name: '段落' }));
  const panel = await screen.findByRole('group', { name: '幻灯片段落工具' });
  const distribute = within(panel).getByRole('button', { name: '分散对齐' });
  expect(distribute.getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(distribute);
  // dist is a paragraph property; it travels on setParagraphProps, not style.
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    [
      expect.objectContaining({
        type: 'setParagraphProps',
        elementId: 'shape-1',
        paragraphId: 'paragraph-1',
        align: 'distribute'
      })
    ],
    undefined
  );
  view.rerender(
    workspace(true, 'slide-1', {
      slide: {
        slideId: 'slide-1',
        elements: [
          elements[0]!,
          {
            ...elements[1]!,
            paragraphs: [{ paragraphId: 'paragraph-1', text: '说明', align: 'distribute' }]
          }
        ]
      }
    })
  );
  expect(within(panel).getByRole('button', { name: '分散对齐' }).getAttribute('aria-pressed')).toBe(
    'true'
  );
});

it('clears explicit text formatting from the 开始 tab instead of a placeholder', async () => {
  render(workspace());
  fireEvent.click(object('标题'));
  const clear = screen.getByRole('button', { name: '清除格式' });
  expect((clear as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(clear);
  expect(session.apply).toHaveBeenLastCalledWith(
    'style:shape-0',
    [
      expect.objectContaining({
        type: 'setElementStyle',
        elementId: 'shape-0',
        bold: false,
        italic: false,
        underline: false,
        strike: false,
        highlightColor: 'transparent',
        fontLatin: '',
        fontEa: ''
      })
    ],
    undefined
  );
});

it('applies a deck theme from the 美化 palette instead of a dead swatch', async () => {
  render(workspace());
  fireEvent.click(screen.getByRole('tab', { name: '美化' }));
  const panel = await screen.findByRole('toolbar', { name: '美化工具' });
  const swatch = within(panel).getByRole('button', { name: '应用配色 简约商务' });
  expect((swatch as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(swatch);
  // Theme changes are deck-level: applyTheme, never an element style command.
  expect(session.apply).toHaveBeenLastCalledWith(
    'theme:business',
    [{ type: 'applyTheme', theme: 'business' }],
    undefined
  );
});

it('swaps the deck master and theme from the 美化 tab with rearrangeTheme', async () => {
  const swap = vi.fn();
  const themed = {
    ...session,
    apply: swap,
    capabilities: {
      formatCapabilities: [
        {
          format: 'pptx',
          editable: true,
          rearrangeThemes: {
            civic: {
              name: '政务',
              ink: '2B2B2B',
              paper: 'FFF8F6',
              accent: 'C00000',
              variants: [
                { id: 'default', name: '政务', ink: '2B2B2B', paper: 'FFF8F6', accent: 'C00000' },
                {
                  id: 'government',
                  name: '政务庄重',
                  ink: '33201C',
                  paper: 'FFFCF8',
                  accent: 'AF1E2D'
                }
              ]
            }
          }
        }
      ]
    }
  } as unknown as OfficeSession;
  render(workspace(true, 'slide-1', { session: themed }));
  fireEvent.click(screen.getByRole('tab', { name: '美化' }));
  const panel = await screen.findByRole('toolbar', { name: '美化工具' });
  fireEvent.click(within(panel).getByRole('button', { name: '更换主题' }));
  fireEvent.click(screen.getByRole('button', { name: '应用主题 政务 · 政务庄重' }));
  // rearrangeTheme restacks placeholders; it is not the applyTheme recolor.
  expect(swap).toHaveBeenLastCalledWith(
    'rearrange-theme:civic:government',
    [{ type: 'rearrangeTheme', theme: 'civic', variant: 'government' }],
    undefined
  );
});

it('maps absolute title and body shapes onto layout placeholders from the 美化 menu', async () => {
  const convert = vi.fn();
  const themed = {
    ...session,
    apply: convert,
    capabilities: {
      formatCapabilities: [
        {
          format: 'pptx',
          editable: true,
          rearrangeThemes: {
            civic: {
              name: '政务',
              ink: '2B2B2B',
              paper: 'FFF8F6',
              accent: 'C00000',
              variants: [
                { id: 'default', name: '政务', ink: '2B2B2B', paper: 'FFF8F6', accent: 'C00000' }
              ]
            }
          }
        }
      ]
    }
  } as unknown as OfficeSession;
  render(workspace(true, 'slide-1', { session: themed }));
  fireEvent.click(screen.getByRole('tab', { name: '美化' }));
  const panel = await screen.findByRole('toolbar', { name: '美化工具' });
  fireEvent.click(within(panel).getByRole('button', { name: '更换主题' }));
  const button = await screen.findByRole('button', { name: '转换为版式占位' });
  expect((button as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(button);
  // Legacy slides carry absolute Title/Body shapes; convertLegacy reattaches them
  // to the layout placeholders so a later rearrangeTheme can restack them.
  expect(convert).toHaveBeenLastCalledWith(
    'convert-legacy',
    [{ type: 'convertLegacy' }],
    undefined
  );
});

it('sets the deck master background from the 美化 tab instead of a placeholder', async () => {
  render(workspace());
  fireEvent.click(screen.getByRole('tab', { name: '美化' }));
  const panel = await screen.findByRole('toolbar', { name: '美化工具' });
  const trigger = within(panel).getByRole('button', { name: '设置背景' });
  expect((trigger as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(trigger);
  const palette = await screen.findByRole('listbox', { name: '设置背景' });
  fireEvent.click(within(palette).getByRole('option', { name: '#FADB14' }));
  // The master background is deck-level, so it must not travel as an
  // element style command.
  expect(session.apply).toHaveBeenLastCalledWith(
    'background',
    [{ type: 'setMasterBackground', color: '#FADB14' }],
    undefined
  );
});

it('sets one slide background override from the 美化 tab', async () => {
  render(workspace());
  fireEvent.click(screen.getByRole('tab', { name: '美化' }));
  const panel = await screen.findByRole('toolbar', { name: '美化工具' });
  const trigger = within(panel).getByRole('button', { name: '本页背景' });
  expect((trigger as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(trigger);
  const palette = await screen.findByRole('listbox', { name: '本页背景' });
  fireEvent.click(within(palette).getByRole('option', { name: '#FADB14' }));
  // A per-slide override targets the current slide, not the deck master.
  expect(session.apply).toHaveBeenLastCalledWith(
    'slide-background:slide-1',
    [{ type: 'setSlideBackground', slideId: 'slide-1', color: '#FADB14' }],
    undefined
  );
});

it('sets the deck slide size from the 美化 ratio menu instead of a placeholder', async () => {
  render(workspace());
  fireEvent.click(screen.getByRole('tab', { name: '美化' }));
  const panel = await screen.findByRole('toolbar', { name: '美化工具' });
  fireEvent.click(within(panel).getByRole('button', { name: '幻灯片比例' }));
  const option = await screen.findByRole('button', { name: '宽屏（16：9）' });
  expect((option as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(option);
  // The page size is deck-level: one setSlideSize command, never a per-element
  // geometry rewrite.
  expect(session.apply).toHaveBeenLastCalledWith(
    'slideSize:widescreen',
    [{ type: 'setSlideSize', size: 'widescreen' }],
    undefined
  );
});

it('uploads a master logo and applies it as a deck-level brand mark', async () => {
  vi.mocked(uploadAgentAttachment).mockResolvedValue({ id: 'brand-asset' } as Awaited<
    ReturnType<typeof uploadAgentAttachment>
  >);
  render(workspace());
  fireEvent.click(screen.getByRole('tab', { name: '美化' }));
  const panel = await screen.findByRole('toolbar', { name: '美化工具' });
  const trigger = within(panel).getByRole('button', { name: '母版Logo' });
  expect((trigger as HTMLButtonElement).disabled).toBe(false);
  fireEvent.change(screen.getByLabelText('选择母版Logo'), {
    target: { files: [new File(['png'], 'mark.png', { type: 'image/png' })] }
  });
  await waitFor(() =>
    expect(session.apply).toHaveBeenLastCalledWith(
      expect.stringMatching(/^brand-mark:/),
      [{ type: 'setBrandMark', assetId: 'brand-asset' }],
      undefined
    )
  );
  await screen.findByText('母版 Logo 已应用');
});

it('refuses a non-PNG master logo without uploading it', async () => {
  render(workspace());
  fireEvent.click(screen.getByRole('tab', { name: '美化' }));
  await screen.findByRole('toolbar', { name: '美化工具' });
  fireEvent.change(screen.getByLabelText('选择母版Logo'), {
    target: { files: [new File(['gif'], 'mark.gif', { type: 'image/gif' })] }
  });
  await screen.findByText('仅支持 PNG 或 JPEG 图片');
  expect(uploadAgentAttachment).not.toHaveBeenCalled();
  expect(session.apply).not.toHaveBeenCalled();
});

it('classifies the inspected page ratio into the two size presets', () => {
  expect(officePptSlideSize(9_144_000, 6_858_000)).toBe('standard');
  expect(officePptSlideSize(12_192_000, 6_858_000)).toBe('widescreen');
  expect(officePptSlideSize(10_668_000, 6_000_000)).toBe('widescreen');
  expect(officePptSlideSize(undefined, undefined)).toBeUndefined();
});

it('allows keyboard browsing of shapes without editing and closes nested catalogs on toolbar collapse', async () => {
  render(workspace());
  fireEvent.click(screen.getByRole('button', { name: '幻灯片插入' }));
  const triggers = await screen.findAllByRole('button', { name: '形状' });
  fireEvent.click(triggers[triggers.length - 1]!);
  const catalog = await screen.findByRole('region', { name: '形状库' });
  const first = within(catalog).getByLabelText('插入 直线');
  first.focus();
  fireEvent.keyDown(first, { key: 'ArrowRight' });
  expect(document.activeElement).toBe(within(catalog).getByLabelText('插入 单箭头直线'));
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
  expect(document.activeElement).toBe(within(catalog).getByLabelText('插入 双箭头直线'));
  expect(session.apply).not.toHaveBeenCalled();
  await chooseToolbarMode('隐藏工具栏');
  await waitFor(() => expect(screen.queryByRole('region', { name: '形状库' })).toBeNull());
});

it('inserts a supported preset shape and leaves unsupported presets disabled', async () => {
  render(workspace());
  fireEvent.click(screen.getByRole('tab', { name: '插入' }));
  fireEvent.click(await screen.findByRole('button', { name: '形状' }));
  const catalog = await screen.findByRole('region', { name: '形状库' });
  // Arrow lines are UI aliases for a line layer plus an OOXML arrowhead.
  const arrow = within(catalog).getByRole('button', { name: '单箭头直线' });
  expect((arrow as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(arrow);
  expect(session.apply).toHaveBeenLastCalledWith(expect.any(String), [
    expect.objectContaining({
      type: 'insertDrawing',
      slideId: 'slide-1',
      layers: [
        expect.objectContaining({
          kind: 'line',
          name: '单箭头直线',
          stroke: 'accent1',
          strokeWidth: 1.5,
          tailEnd: 'triangle'
        })
      ]
    })
  ]);
  expect(session.apply).toHaveBeenLastCalledWith(expect.any(String), [
    expect.objectContaining({
      type: 'insertDrawing',
      layers: [expect.not.objectContaining({ fill: expect.anything() })]
    })
  ]);
  const doubleArrow = within(catalog).getByRole('button', { name: '双箭头直线' });
  expect((doubleArrow as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(doubleArrow);
  expect(session.apply).toHaveBeenLastCalledWith(expect.any(String), [
    expect.objectContaining({
      type: 'insertDrawing',
      slideId: 'slide-1',
      layers: [
        expect.objectContaining({
          kind: 'line',
          name: '双箭头直线',
          stroke: 'accent1',
          strokeWidth: 1.5,
          headEnd: 'triangle',
          tailEnd: 'triangle'
        })
      ]
    })
  ]);
  expect(session.apply).toHaveBeenLastCalledWith(expect.any(String), [
    expect.objectContaining({
      type: 'insertDrawing',
      layers: [expect.not.objectContaining({ fill: expect.anything() })]
    })
  ]);
  const line = within(catalog).getByRole('button', { name: '直线' });
  expect((line as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(line);
  expect(session.apply).toHaveBeenCalledWith(expect.any(String), [
    expect.objectContaining({
      type: 'insertDrawing',
      slideId: 'slide-1',
      layers: [
        expect.objectContaining({
          kind: 'line',
          name: '直线',
          stroke: 'accent1',
          strokeWidth: 1.5
        })
      ]
    })
  ]);
  // A line is stroke-only geometry; its layer must not carry a fill.
  expect(session.apply).toHaveBeenLastCalledWith(expect.any(String), [
    expect.objectContaining({
      type: 'insertDrawing',
      layers: [expect.not.objectContaining({ fill: expect.anything() })]
    })
  ]);
  const rect = within(catalog).getByRole('button', { name: '矩形' });
  expect((rect as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(rect);
  expect(session.apply).toHaveBeenCalledWith(expect.any(String), [
    expect.objectContaining({
      type: 'insertDrawing',
      slideId: 'slide-1',
      layers: [expect.objectContaining({ kind: 'rect', name: '矩形' })]
    })
  ]);
});

it('inserts a blank slide after the current slide from the 插入 tab', async () => {
  render(workspace());
  fireEvent.click(screen.getByRole('tab', { name: '插入' }));
  const panel = await screen.findByRole('toolbar', { name: '插入工具' });
  const button = within(panel).getByRole('button', { name: '插入空白页面' });
  expect((button as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(button);
  expect(session.apply).toHaveBeenLastCalledWith(expect.any(String), [
    expect.objectContaining({
      type: 'insertSlide',
      afterSlideId: 'slide-1',
      title: ''
    })
  ]);
});

it.each([
  ['busy', 'saving'],
  ['conflict', true]
] as const)('disables both blank page actions while the session is %s', async (field, value) => {
  const flags = session as unknown as Record<string, unknown>;
  const previous = flags[field];
  flags[field] = value;
  try {
    render(workspace());
    fireEvent.click(screen.getByRole('tab', { name: '插入' }));
    const panel = await screen.findByRole('toolbar', { name: '插入工具' });
    expect(
      (within(panel).getByRole('button', { name: '插入空白页面' }) as HTMLButtonElement).disabled
    ).toBe(true);
    fireEvent.click(screen.getByRole('tab', { name: '开始' }));
    fireEvent.click(screen.getByRole('button', { name: '幻灯片插入' }));
    expect(
      ((await screen.findByRole('button', { name: '插入空白页面' })) as HTMLButtonElement).disabled
    ).toBe(true);
    expect(session.apply).not.toHaveBeenCalled();
  } finally {
    if (previous === undefined) delete flags[field];
    else flags[field] = previous;
  }
});

it('reuses horizontal text insertion from the split menu and inserts a table from the size grid', async () => {
  render(workspace());
  fireEvent.click(screen.getByRole('button', { name: '文本框更多选项' }));
  const directions = await screen.findByRole('group', { name: '文本框方向' });
  expect(
    (within(directions).getByRole('button', { name: '竖排文本框' }) as HTMLButtonElement).disabled
  ).toBe(false);
  fireEvent.click(within(directions).getByRole('button', { name: '横排文本框' }));
  fireEvent.click(within(directions).getByRole('button', { name: '竖排文本框' }));
  expect(session.apply).toHaveBeenCalledWith(
    expect.any(String),
    expect.arrayContaining([
      expect.objectContaining({
        type: 'insertTextBox',
        slideId: 'slide-1',
        text: '输入文字',
        direction: 'eaVert'
      })
    ])
  );
  vi.mocked(session.apply).mockClear();
  fireEvent.click(screen.getByRole('button', { name: '文本框更多选项' }));
  fireEvent.click(
    within(await screen.findByRole('group', { name: '文本框方向' })).getByRole('button', {
      name: '横排文本框'
    })
  );
  expect(session.apply).toHaveBeenCalledWith(
    expect.any(String),
    expect.arrayContaining([
      expect.objectContaining({ type: 'insertTextBox', slideId: 'slide-1', text: '输入文字' })
    ])
  );
  vi.mocked(session.apply).mockClear();
  // The vertical variant carries the bodyPr direction so the box renders rotated.
  fireEvent.click(screen.getByRole('button', { name: '文本框更多选项' }));
  const verticalMenu = await screen.findByRole('group', { name: '文本框方向' });
  fireEvent.click(within(verticalMenu).getByRole('button', { name: '竖排文本框' }));
  expect(session.apply).toHaveBeenCalledWith(
    expect.any(String),
    expect.arrayContaining([
      expect.objectContaining({
        type: 'insertTextBox',
        slideId: 'slide-1',
        direction: 'eaVert'
      })
    ])
  );
  vi.mocked(session.apply).mockClear();
  fireEvent.click(screen.getByRole('tab', { name: '插入' }));
  fireEvent.click(screen.getByRole('button', { name: '表格' }));
  const grid = await screen.findByRole('group', { name: '表格大小预览' });
  const first = within(grid).getByLabelText('1 列 1 行');
  fireEvent.focus(first);
  fireEvent.keyDown(first, { key: 'ArrowDown' });
  expect(document.activeElement).toBe(within(grid).getByLabelText('1 列 2 行'));
  expect(session.apply).not.toHaveBeenCalled();
  fireEvent.click(within(grid).getByRole('button', { name: '插入 3 列 2 行表格' }));
  expect(session.apply).toHaveBeenCalledWith(expect.any(String), [
    expect.objectContaining({
      type: 'insertTable',
      slideId: 'slide-1',
      rows: 2,
      columns: 3
    })
  ]);
  await waitFor(() =>
    expect(screen.getByRole('button', { name: '表格' }).getAttribute('aria-expanded')).toBe('false')
  );
});

it('inserts a table with custom rows and columns', async () => {
  render(workspace());
  fireEvent.click(screen.getByRole('tab', { name: '插入' }));
  fireEvent.click(screen.getByRole('button', { name: '表格' }));
  await screen.findByRole('group', { name: '表格大小预览' });
  fireEvent.click(screen.getByRole('button', { name: '自定义行列数' }));
  fireEvent.change(screen.getByRole('spinbutton', { name: '表格行数' }), {
    target: { value: '6' }
  });
  fireEvent.change(screen.getByRole('spinbutton', { name: '表格列数' }), {
    target: { value: '4' }
  });
  fireEvent.click(screen.getByRole('button', { name: '插入自定义表格' }));
  expect(session.apply).toHaveBeenCalledWith(expect.any(String), [
    expect.objectContaining({
      type: 'insertTable',
      slideId: 'slide-1',
      rows: 6,
      columns: 4
    })
  ]);
});

it('inserts a native chart through the composer from the chart menu', async () => {
  render(workspace());
  fireEvent.click(screen.getByRole('tab', { name: '插入' }));
  fireEvent.click(screen.getByRole('button', { name: '图表' }));
  const composer = await screen.findByRole('region', { name: '插入图表' });
  await selectOption(within(composer).getByLabelText('图表类型'), '饼图');
  fireEvent.change(within(composer).getByLabelText('图表分类'), {
    target: { value: 'A，B，C' }
  });
  fireEvent.change(within(composer).getByLabelText('系列 1 名称'), {
    target: { value: '销量' }
  });
  fireEvent.change(within(composer).getByLabelText('系列 1 数值'), {
    target: { value: '10，20，30' }
  });
  fireEvent.change(within(composer).getByLabelText('系列 2 名称'), { target: { value: '库存' } });
  fireEvent.change(within(composer).getByLabelText('系列 2 数值'), {
    target: { value: '4，5，6' }
  });
  fireEvent.click(within(composer).getByRole('button', { name: '插入图表' }));
  expect(session.apply).toHaveBeenCalledWith(expect.any(String), [
    expect.objectContaining({
      type: 'insertChart',
      slideId: 'slide-1',
      chartType: 'pie',
      categories: ['A', 'B', 'C'],
      series: [
        { name: '销量', values: [10, 20, 30] },
        { name: '库存', values: [4, 5, 6] }
      ]
    })
  ]);
});

it('requires an explicit value for each PowerPoint chart data point', async () => {
  render(workspace());
  fireEvent.click(screen.getByRole('tab', { name: '插入' }));
  fireEvent.click(screen.getByRole('button', { name: '图表' }));
  const composer = within(await screen.findByRole('region', { name: '插入图表' }));
  const values = composer.getByLabelText('系列 1 数值');
  const submit = composer.getByRole('button', { name: '插入图表' });

  for (const incomplete of ['10， ，30，40', '10，20，30，']) {
    fireEvent.change(values, { target: { value: incomplete } });
    fireEvent.click(submit);
    expect(session.apply).not.toHaveBeenCalled();
    expect(composer.getByText('每个系列都要有名称，并填写 4 个数字。')).toBeTruthy();
  }

  fireEvent.change(values, { target: { value: '10，0，30，40' } });
  fireEvent.click(submit);
  expect(session.apply).toHaveBeenCalledWith(expect.any(String), [
    expect.objectContaining({
      type: 'insertChart',
      series: [
        expect.objectContaining({ values: [10, 0, 30, 40] }),
        expect.objectContaining({ values: [20, 28, 34, 43] })
      ]
    })
  ]);
});

it('shows new comments in the object toolbar only after selection and hides them while editing text', async () => {
  render(workspace());
  expect(screen.queryByRole('button', { name: '给 标题 添加批注' })).toBeNull();
  fireEvent.click(object());
  expect(comment().closest('.office-ppt-object')).toBeNull();
  fireEvent.doubleClick(object());
  expect(screen.getByRole('textbox', { name: '编辑 标题' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '给 标题 添加批注' })).toBeNull();
  fireEvent.keyDown(screen.getByRole('textbox', { name: '编辑 标题' }), { key: 'Escape' });
  await waitFor(() => expect(document.activeElement).toBe(object()));
  expect(comment()).toBeTruthy();
});

it('retains separate drafts through deselection, other objects, slides and hidden document tabs', async () => {
  const mounted = render(workspace());
  fireEvent.click(object());
  let panel = await openComment();
  fireEvent.change(within(panel).getByRole('textbox'), { target: { value: '精简标题，保留数字' } });
  fireEvent.click(object('说明'));
  await waitFor(() => expect(screen.queryByRole('region', { name: '文档批注' })).toBeNull());
  fireEvent.click(comment('说明'));
  panel = await screen.findByRole('region', { name: '文档批注' });
  expect((within(panel).getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
  fireEvent.change(within(panel).getByRole('textbox'), { target: { value: '缩短说明' } });
  fireEvent.click(screen.getByRole('img', { name: '第 1 页' }));
  await waitFor(() => expect(screen.queryByRole('region', { name: '文档批注' })).toBeNull());
  fireEvent.click(object());
  panel = await openComment();
  expect((within(panel).getByRole('textbox') as HTMLTextAreaElement).value).toBe(
    '精简标题，保留数字'
  );
  mounted.rerender(workspace(true, 'slide-2'));
  await waitFor(() => expect(screen.queryByRole('region', { name: '文档批注' })).toBeNull());
  mounted.rerender(workspace());
  fireEvent.click(object());
  panel = await openComment();
  expect((within(panel).getByRole('textbox') as HTMLTextAreaElement).value).toBe(
    '精简标题，保留数字'
  );
  mounted.rerender(workspace(false));
  await waitFor(() => expect(screen.queryByRole('region', { name: '文档批注' })).toBeNull());
  mounted.rerender(workspace());
  panel = await openComment();
  expect((within(panel).getByRole('textbox') as HTMLTextAreaElement).value).toBe(
    '精简标题，保留数字'
  );
  fireEvent.keyDown(within(panel).getByRole('textbox'), { key: 'Escape' });
  await waitFor(() => expect(document.activeElement).toBe(object()));
});

it('opens object comments from keyboard without moving the shape or interrupting IME', async () => {
  const add = vi.fn();
  render(workspace(true, 'slide-1', { onAddAnnotation: add }));
  fireEvent.click(object());
  fireEvent.keyDown(object(), {
    key: 'm',
    code: 'KeyM',
    ctrlKey: true,
    altKey: true,
    isComposing: true
  });
  expect(screen.queryByRole('region', { name: '文档批注' })).toBeNull();
  fireEvent.keyDown(object(), { key: 'm', code: 'KeyM', ctrlKey: true, altKey: true });
  let panel = await screen.findByRole('region', { name: '文档批注' });
  fireEvent.change(within(panel).getByRole('textbox'), { target: { value: '对象批注' } });
  fireEvent.keyDown(within(panel).getByRole('textbox'), { key: 'Enter', ctrlKey: true });
  expect(add).toHaveBeenCalledWith(selection(elements[0]), '对象批注');
  fireEvent.keyDown(within(panel).getByRole('textbox'), { key: 'Escape' });
  fireEvent.keyDown(object(), { key: 'å', code: 'KeyA', metaKey: true, altKey: true });
  panel = await screen.findByRole('region', { name: '文档批注' });
  expect((within(panel).getByRole('textbox') as HTMLTextAreaElement).value).toBe('对象批注');
  expect(session.apply).not.toHaveBeenCalled();
});

it('opens an existing marker on the correct object and keeps reference focus in the conversation', async () => {
  const note = {
    id: 'server-note',
    selection: selection(elements[1]),
    text: '原有批注',
    status: 'open' as const,
    createdAt: 't',
    updatedAt: 't'
  };
  render(
    <>
      <textarea aria-label="消息输入" />
      {workspace(true, 'slide-1', {
        annotations: [note],
        onReferenceSelection: () => screen.getByRole('textbox', { name: '消息输入' }).focus()
      })}
    </>
  );
  fireEvent.click(screen.getByRole('button', { name: '批注 说明 1 条' }));
  const panel = await screen.findByRole('region', { name: '文档批注' });
  expect(object('说明').getAttribute('aria-pressed')).toBe('true');
  expect(within(panel).getByText('原有批注')).toBeTruthy();
  fireEvent.click(within(panel).getByRole('button', { name: '添加到对话' }));
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: '消息输入' }))
  );
});

it('restacks the selected object from the 排列 menu instead of a placeholder', async () => {
  render(workspace());
  fireEvent.click(object('说明'));
  fireEvent.click(screen.getByRole('button', { name: '绘图' }));
  fireEvent.click(await screen.findByRole('button', { name: '排列' }));
  const front = await screen.findByRole('button', { name: '置顶' });
  expect((front as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(front);
  // Z-order is a per-object command, not a geometry rewrite.
  expect(session.apply).toHaveBeenLastCalledWith(
    'order:front:shape-1',
    [{ type: 'setElementOrder', elementId: 'shape-1', order: 'front' }],
    undefined
  );
});

it('keeps the 排列 entries inert until a single object is selected', async () => {
  render(workspace());
  // Nothing selected: the menu keeps the roadmap placeholder.
  fireEvent.click(screen.getByRole('button', { name: '绘图' }));
  await screen.findByRole('button', { name: '排列' });
  expect(screen.queryByRole('button', { name: '置顶' })).toBeNull();
  expect(session.apply).not.toHaveBeenCalled();
});

it('aligns the whole selection to its top edge with one atomic transform batch', async () => {
  render(workspace());
  selectBoth();
  fireEvent.click(screen.getByRole('button', { name: '绘图' }));
  fireEvent.click(await screen.findByRole('button', { name: '排列' }));
  fireEvent.click(await screen.findByRole('button', { name: '对齐' }));
  fireEvent.click(await screen.findByRole('button', { name: '顶端对齐' }));
  // Both objects share one revision; the lower one rises to the top edge.
  expect(session.apply).toHaveBeenLastCalledWith(
    'align:top:shape-0:shape-1',
    [
      {
        type: 'setTransform',
        elementId: 'shape-0',
        xEmu: 100_000,
        yEmu: 100_000,
        cxEmu: 1_000_000,
        cyEmu: 500_000
      },
      {
        type: 'setTransform',
        elementId: 'shape-1',
        xEmu: 100_000,
        yEmu: 100_000,
        cxEmu: 1_000_000,
        cyEmu: 500_000
      }
    ],
    undefined
  );
});

it('sets the shape outline colour from the 边框设置 picker', async () => {
  render(workspace());
  fireEvent.click(object('说明'));
  fireEvent.click(screen.getByRole('button', { name: '绘图' }));
  fireEvent.click(await screen.findByRole('button', { name: '边框设置' }));
  fireEvent.click(await screen.findByRole('option', { name: '#FF4D4F' }));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    [
      expect.objectContaining({
        type: 'setElementStyle',
        elementId: 'shape-1',
        lineColor: expect.stringMatching(/^#[0-9A-Fa-f]{6}$/)
      })
    ],
    undefined
  );
});

it('toggles a shape shadow from the 绘图 tools', async () => {
  const view = render(workspace());
  fireEvent.click(object('说明'));
  fireEvent.click(screen.getByRole('button', { name: '绘图' }));
  const shadow = await screen.findByRole('button', { name: '阴影' });
  expect(shadow.getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(shadow);
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    [
      expect.objectContaining({
        type: 'setElementStyle',
        elementId: 'shape-1',
        shadow: true
      })
    ],
    undefined
  );
  view.rerender(
    workspace(true, 'slide-1', {
      slide: {
        slideId: 'slide-1',
        elements: [elements[0]!, { ...elements[1]!, shadow: true }]
      }
    })
  );
  expect(
    within(screen.getByRole('group', { name: '幻灯片绘图工具' }))
      .getByRole('button', { name: '阴影' })
      .getAttribute('aria-pressed')
  ).toBe('true');
});

it('sets the shape outline dash from the 线型 menu', async () => {
  render(
    workspace(true, 'slide-1', {
      slide: {
        slideId: 'slide-1',
        elements: [elements[0]!, { ...elements[1]!, lineColor: '#000000' }]
      }
    })
  );
  fireEvent.click(object('说明'));
  fireEvent.click(screen.getByRole('button', { name: '绘图' }));
  fireEvent.click(await screen.findByRole('button', { name: '线型' }));
  fireEvent.click(await screen.findByRole('button', { name: '虚线' }));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    [
      expect.objectContaining({
        type: 'setElementStyle',
        elementId: 'shape-1',
        lineDash: 'dash'
      })
    ],
    undefined
  );
});

it('sets a shape soft edge from the 柔化边缘 menu', async () => {
  render(workspace());
  fireEvent.click(object('说明'));
  fireEvent.click(screen.getByRole('button', { name: '绘图' }));
  fireEvent.click(await screen.findByRole('button', { name: '柔化边缘' }));
  fireEvent.click(await screen.findByRole('button', { name: '5 磅' }));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    [
      expect.objectContaining({
        type: 'setElementStyle',
        elementId: 'shape-1',
        softEdgePt: 5
      })
    ],
    undefined
  );
});

it('sets uniform text-body margins from the 文本边距 menu', async () => {
  render(workspace());
  fireEvent.click(object('说明'));
  fireEvent.click(screen.getByRole('button', { name: '绘图' }));
  fireEvent.click(await screen.findByRole('button', { name: '文本边距' }));
  fireEvent.click(await screen.findByRole('radio', { name: '宽' }));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    [
      expect.objectContaining({
        type: 'setElementStyle',
        elementId: 'shape-1',
        textInsets: { left: 182880, right: 182880, top: 182880, bottom: 182880 }
      })
    ],
    undefined
  );
});

it('sets the shape fill transparency from the 填充透明度 menu', async () => {
  const filled = elements.map((element) =>
    element.elementId === 'shape-1' ? { ...element, fillColor: '#3366CC' } : element
  );
  render(workspace(true, 'slide-1', { slide: { slideId: 'slide-1', elements: filled } }));
  fireEvent.click(object('说明'));
  fireEvent.click(screen.getByRole('button', { name: '绘图' }));
  fireEvent.click(await screen.findByRole('button', { name: '填充透明度' }));
  fireEvent.click(await screen.findByRole('radio', { name: '50%' }));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    [
      expect.objectContaining({
        type: 'setElementStyle',
        elementId: 'shape-1',
        fillTransparency: 50
      })
    ],
    undefined
  );
});

it('sets the shape line transparency from the 线条透明度 menu', async () => {
  const outlined = elements.map((element) =>
    element.elementId === 'shape-1' ? { ...element, lineColor: '#000000' } : element
  );
  render(workspace(true, 'slide-1', { slide: { slideId: 'slide-1', elements: outlined } }));
  fireEvent.click(object('说明'));
  fireEvent.click(screen.getByRole('button', { name: '绘图' }));
  fireEvent.click(await screen.findByRole('button', { name: '线条透明度' }));
  fireEvent.click(await screen.findByRole('radio', { name: '50%' }));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    [
      expect.objectContaining({
        type: 'setElementStyle',
        elementId: 'shape-1',
        lineTransparency: 50
      })
    ],
    undefined
  );
});

it('adds a line end arrowhead from the 箭头 menu', async () => {
  const outlined = elements.map((element) =>
    element.elementId === 'shape-1' ? { ...element, lineColor: '#000000' } : element
  );
  render(workspace(true, 'slide-1', { slide: { slideId: 'slide-1', elements: outlined } }));
  fireEvent.click(object('说明'));
  fireEvent.click(screen.getByRole('button', { name: '绘图' }));
  fireEvent.click(await screen.findByRole('button', { name: '箭头' }));
  fireEvent.click(await screen.findByRole('button', { name: '终点箭头' }));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    [
      expect.objectContaining({
        type: 'setElementStyle',
        elementId: 'shape-1',
        lineEndArrow: true
      })
    ],
    undefined
  );
});

it('toggles a shape glow from the 绘图 tools', async () => {
  render(workspace());
  fireEvent.click(object('说明'));
  fireEvent.click(screen.getByRole('button', { name: '绘图' }));
  fireEvent.click(await screen.findByRole('button', { name: '发光效果' }));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    [
      expect.objectContaining({
        type: 'setElementStyle',
        elementId: 'shape-1',
        glow: true
      })
    ],
    undefined
  );
});

it('rotates the selected shape from the 旋转 menu', async () => {
  render(workspace());
  fireEvent.click(object('说明'));
  fireEvent.click(screen.getByRole('button', { name: '绘图' }));
  fireEvent.click(await screen.findByRole('button', { name: '旋转' }));
  fireEvent.click(await screen.findByRole('button', { name: '顺时针 90°' }));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    [
      expect.objectContaining({
        type: 'setTransform',
        elementId: 'shape-1',
        rotationDeg: 90
      })
    ],
    undefined
  );
});
it('opens the print preview from the compact toolbar too, without editing the file', async () => {
  canvas();
  render(workspace());
  await chooseToolbarMode('简约工具栏');
  const toolbar = screen.getByRole('toolbar', { name: 'PPT 简约工具栏' });
  fireEvent.click(within(toolbar).getByRole('button', { name: '打印' }));
  const dialog = screen.getByRole('dialog', { name: '打印预览' });
  expect(within(dialog).getByRole('button', { name: '关闭预览' })).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭预览' }));
  expect(screen.queryByRole('dialog', { name: '打印预览' })).toBeNull();
  expect(session.apply).not.toHaveBeenCalled();
});

it('opens the print preview from the 开始 ribbon without editing the file', () => {
  render(workspace());
  fireEvent.click(screen.getByRole('button', { name: '打印' }));
  const dialog = screen.getByRole('dialog', { name: '打印预览' });
  expect(within(dialog).getByRole('button', { name: '关闭预览' })).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭预览' }));
  expect(screen.queryByRole('dialog', { name: '打印预览' })).toBeNull();
});

it('lists the slide objects in the 全部图层 pane and selects one without editing', async () => {
  render(workspace());
  fireEvent.click(screen.getByRole('button', { name: '绘图' }));
  fireEvent.click(await screen.findByRole('button', { name: '排列' }));
  fireEvent.click(await screen.findByRole('button', { name: '全部图层' }));
  // Both top-level objects are listed; the last painted sits on top.
  fireEvent.click(await screen.findByRole('button', { name: '选择图层 说明' }));
  expect(object('说明').getAttribute('aria-pressed')).toBe('true');
  // Picking a layer is a selection gesture, never a document edit.
  expect(session.apply).not.toHaveBeenCalled();
});

it('does not label the last object as a comment for the entire multi-selection', () => {
  render(workspace());
  fireEvent.click(object());
  fireEvent.click(object('说明'), { ctrlKey: true });
  expect(screen.queryByRole('button', { name: /添加批注/ })).toBeNull();
  expect(screen.getByText('已选 2 个对象')).toBeTruthy();
});

function canvas() {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(node: Element) {
        if (node.classList.contains('office-ppt-edit-frame'))
          this.callback(
            [{ contentRect: { width: 960, height: 540 } } as ResizeObserverEntry],
            this as unknown as ResizeObserver
          );
      }
      unobserve() {}
      disconnect() {}
    }
  );
}
function pointer(node: HTMLElement, type: string, x: number, y: number) {
  fireEvent(
    node,
    Object.assign(
      new MouseEvent(type, {
        bubbles: true,
        button: 0,
        buttons: type === 'pointerup' ? 0 : 1,
        clientX: x,
        clientY: y
      }),
      { pointerId: 7 }
    )
  );
}
function capture(node: HTMLElement) {
  node.setPointerCapture = vi.fn();
  node.hasPointerCapture = vi.fn(() => true);
  node.releasePointerCapture = vi.fn();
}
function selectBoth() {
  fireEvent.click(object());
  fireEvent.click(object('说明'), { ctrlKey: true });
}
it('moves the entire selection with one atomic keyboard operation and ignores modified navigation', () => {
  render(workspace());
  selectBoth();
  fireEvent.keyDown(object('说明'), { key: 'ArrowRight', shiftKey: true });
  expect(session.apply).toHaveBeenCalledTimes(1);
  expect(vi.mocked(session.apply).mock.calls[0]![1]).toEqual(
    elements.map((item) => ({
      type: 'setTransform',
      elementId: item.elementId,
      xEmu: item.xEmu! + 95250,
      yEmu: item.yEmu,
      cxEmu: item.cxEmu,
      cyEmu: item.cyEmu
    }))
  );
  fireEvent.keyDown(object('说明'), { key: 'ArrowLeft', ctrlKey: true });
  expect(session.apply).toHaveBeenCalledTimes(1);
});
it('previews and commits a group drag once without collapsing the selection on the trailing click', () => {
  canvas();
  render(workspace());
  selectBoth();
  const target = object();
  capture(target);
  const before = object('说明').parentElement!.style.left;
  pointer(target, 'pointerdown', 100, 100);
  pointer(target, 'pointermove', 120, 110);
  expect(object('说明').getAttribute('aria-pressed')).toBe('true');
  expect(object('说明').parentElement!.style.left).not.toBe(before);
  expect(session.apply).not.toHaveBeenCalled();
  pointer(target, 'pointerup', 120, 110);
  fireEvent.click(target);
  expect(object('说明').getAttribute('aria-pressed')).toBe('true');
  expect(session.apply).toHaveBeenCalledTimes(1);
  expect(vi.mocked(session.apply).mock.calls[0]![1]).toEqual(
    elements.map((item) => ({
      type: 'setTransform',
      elementId: item.elementId,
      xEmu: item.xEmu! + 20 * 9525,
      yEmu: item.yEmu! + 10 * 9525,
      cxEmu: item.cxEmu,
      cyEmu: item.cyEmu
    }))
  );
});
it('commits the pointer release position after a rapid long drag without a final move event', () => {
  canvas();
  render(workspace());
  const target = object();
  capture(target);
  pointer(target, 'pointerdown', 100, 100);
  pointer(target, 'pointermove', 120, 110);
  pointer(target, 'pointermove', 180, 140);
  pointer(target, 'pointermove', 260, 190);
  // Browsers can deliver pointerup at the final location without a matching
  // pointermove at that exact point when events are coalesced during a fast drag.
  pointer(target, 'pointerup', 400, 350);
  expect(session.apply).toHaveBeenCalledTimes(1);
  expect(vi.mocked(session.apply).mock.calls[0]![1]).toEqual([
    {
      type: 'setTransform',
      elementId: elements[0]!.elementId,
      xEmu: elements[0]!.xEmu! + 300 * 9525,
      yEmu: elements[0]!.yEmu! + 250 * 9525,
      cxEmu: elements[0]!.cxEmu,
      cyEmu: elements[0]!.cyEmu
    }
  ]);
});
it('keeps the original SVG base when another drag starts before the refresh', () => {
  canvas();
  vi.mocked(session.apply).mockResolvedValue(true);
  const mounted = render(
    workspace(true, 'slide-1', {
      svg: "<svg xmlns='http://www.w3.org/2000/svg'><g data-element='shape-0'><text>标题</text></g><g data-element='shape-1'><text>说明</text></g></svg>"
    })
  );
  const target = object();
  capture(target);
  pointer(target, 'pointerdown', 100, 100);
  pointer(target, 'pointermove', 120, 110);
  pointer(target, 'pointerup', 120, 110);
  pointer(target, 'pointerdown', 120, 110);
  pointer(target, 'pointermove', 150, 135);
  pointer(target, 'pointerup', 150, 135);

  expect(session.apply).toHaveBeenCalledTimes(2);
  expect(vi.mocked(session.apply).mock.calls[1]![1]).toEqual([
    {
      type: 'setTransform',
      elementId: 'shape-0',
      xEmu: elements[0]!.xEmu! + 50 * 9525,
      yEmu: elements[0]!.yEmu! + 35 * 9525,
      cxEmu: elements[0]!.cxEmu,
      cyEmu: elements[0]!.cyEmu
    }
  ]);
  const slideImage = mounted.container.querySelector<HTMLImageElement>('.office-preview-slide')!;
  const rendered = slideImage;
  const original = elements[0]!;
  expect(rendered.querySelector('[data-element="shape-0"]')?.getAttribute('transform')).toBe(
    `translate(${(original.xEmu! + 50 * 9525) / 9525} ${(original.yEmu! + 35 * 9525) / 9525}) scale(1 1) translate(${-original.xEmu! / 9525} ${-original.yEmu! / 9525})`
  );
});
it('keeps the newer drag in place when an earlier server refresh arrives', async () => {
  canvas();
  vi.mocked(session.apply).mockResolvedValue(true);
  const sourceSvg =
    "<svg xmlns='http://www.w3.org/2000/svg'><g data-element='shape-0'><text>标题</text></g><g data-element='shape-1'><text>说明</text></g></svg>";
  const mounted = render(workspace(true, 'slide-1', { svg: sourceSvg }));
  const target = object();
  capture(target);
  pointer(target, 'pointerdown', 100, 100);
  pointer(target, 'pointermove', 120, 110);
  pointer(target, 'pointerup', 120, 110);
  pointer(target, 'pointerdown', 120, 110);
  pointer(target, 'pointermove', 150, 135);
  pointer(target, 'pointerup', 150, 135);
  const slideImage = mounted.container.querySelector<HTMLImageElement>('.office-preview-slide')!;
  expect(session.apply).toHaveBeenCalledTimes(2);

  const firstCommit = elements.map((item) => ({
    ...item,
    xEmu: item.xEmu! + 20 * 9525,
    yEmu: item.yEmu! + 10 * 9525
  }));
  const firstCommitSession = {
    ...session,
    document: { ...session.document, version: 2, digest: 'v2' }
  } as OfficeSession;
  mounted.rerender(
    workspace(true, 'slide-1', {
      session: firstCommitSession,
      slide: { slideId: 'slide-1', elements: firstCommit },
      svg: "<svg xmlns='http://www.w3.org/2000/svg' data-revision='2'><g data-element='shape-0'><text>标题</text></g><g data-element='shape-1'><text>说明</text></g></svg>"
    })
  );
  // The inline scene adopts the authoritative base synchronously and retains
  // the later optimistic move, with no bitmap decode or stale frame handoff.
  const rendered = slideImage;
  const origin = elements[0]!;
  const first = firstCommit[0]!;
  expect(rendered.querySelector('[data-element="shape-0"]')?.getAttribute('transform')).toBe(
    `translate(${(origin.xEmu! + 50 * 9525) / 9525} ${(origin.yEmu! + 35 * 9525) / 9525}) scale(1 1) translate(${-first.xEmu! / 9525} ${-first.yEmu! / 9525})`
  );
});
it('adopts authoritative inline scene revisions without decoding or losing committed geometry', () => {
  canvas();
  vi.mocked(session.apply).mockResolvedValue(true);
  const svg = (revision: number) =>
    `<svg xmlns="http://www.w3.org/2000/svg" data-revision="${revision}"><g data-element="shape-0"><text>标题</text></g><g data-element="shape-1"><text>说明</text></g></svg>`;
  const mounted = render(workspace(true, 'slide-1', { svg: svg(1) }));
  selectBoth();
  const target = object();
  capture(target);
  pointer(target, 'pointerdown', 100, 100);
  pointer(target, 'pointermove', 120, 110);
  pointer(target, 'pointerup', 120, 110);
  const releasedLeft = object('说明').parentElement!.style.left;
  const moved = elements.map((item) => ({
    ...item,
    xEmu: item.xEmu! + 20 * 9525,
    yEmu: item.yEmu! + 10 * 9525
  }));
  for (const revision of [2, 3]) {
    mounted.rerender(
      workspace(true, 'slide-1', {
        svg: svg(revision),
        slide: { slideId: 'slide-1', elements: moved }
      })
    );
    expect(object('说明').parentElement!.style.left).toBe(releasedLeft);
    expect(
      mounted.container.querySelector('.office-ppt-scene > svg')?.getAttribute('data-revision')
    ).toBe(String(revision));
    expect(
      mounted.container.querySelector('[data-element="shape-0"]')?.getAttribute('transform')
    ).toBeNull();
  }
});
it('drops the optimistic hold when the transaction fails', async () => {
  canvas();
  vi.mocked(session.apply).mockResolvedValue(false);
  render(workspace());
  fireEvent.click(object('说明'));
  const target = object('说明');
  capture(target);
  const before = target.parentElement!.style.left;
  pointer(target, 'pointerdown', 100, 100);
  pointer(target, 'pointermove', 120, 110);
  pointer(target, 'pointerup', 120, 110);
  expect(target.parentElement!.style.left).not.toBe(before);
  await waitFor(() => expect(target.parentElement!.style.left).toBe(before));
});
it.each(['escape', 'hidden', 'page', 'version', 'pointercancel', 'lostpointercapture'])(
  'cancels a pending drag on %s without saving any object',
  (reason) => {
    canvas();
    const mounted = render(workspace());
    selectBoth();
    const target = object();
    capture(target);
    pointer(target, 'pointerdown', 100, 100);
    pointer(target, 'pointermove', 120, 110);
    if (reason === 'escape') fireEvent.keyDown(target, { key: 'Escape' });
    else if (reason === 'hidden') mounted.rerender(workspace(false));
    else if (reason === 'page') mounted.rerender(workspace(true, 'slide-2'));
    else if (reason === 'version')
      mounted.rerender(
        workspace(true, 'slide-1', {
          session: { ...session, document: { ...session.document!, version: 2, digest: 'v2' } }
        })
      );
    else pointer(target, reason, 120, 110);
    pointer(target, 'pointerup', 120, 110);
    expect(session.apply).not.toHaveBeenCalled();
    if (reason === 'escape') expect(object('说明').getAttribute('aria-pressed')).toBe('true');
  }
);
it('keeps the authored text size while a text box is being resized', () => {
  canvas();
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg"><g data-element="shape-0"><rect x="10" y="10" width="100" height="50"/><g data-office-text-layout="{}"><text data-paragraph-index="0"><tspan data-text-start="0" data-text-end="2">标题</tspan></text></g></g></svg>';
  const mounted = render(workspace(true, 'slide-1', { svg }));
  fireEvent.click(object());
  const handle = screen.getByRole('slider', { name: '调整 标题 se 尺寸' });
  capture(handle);
  pointer(handle, 'pointerdown', 100, 100);
  pointer(handle, 'pointermove', 220, 140);
  const group = mounted.container.querySelector('.office-ppt-scene [data-element="shape-0"]')!;
  // The box artwork follows the pointer ...
  expect(group.querySelector('rect')!.getAttribute('transform')).toContain('scale(');
  // ... but the text keeps its authored size instead of being stretched.
  expect(group.querySelector('[data-office-text-layout]')!.getAttribute('transform')).toBeNull();
  pointer(handle, 'pointerup', 220, 140);
});

it('moves the unpainted text with the box when resizing from a top-left handle', () => {
  canvas();
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg"><g data-element="shape-0"><rect x="10" y="10" width="100" height="50"/><g data-office-text-layout="{}"><text data-paragraph-index="0"><tspan data-text-start="0" data-text-end="2">标题</tspan></text></g></g></svg>';
  const mounted = render(workspace(true, 'slide-1', { svg }));
  fireEvent.click(object());
  const handle = screen.getByRole('slider', { name: '调整 标题 nw 尺寸' });
  capture(handle);
  pointer(handle, 'pointerdown', 220, 140);
  pointer(handle, 'pointermove', 100, 100);
  const text = mounted.container.querySelector(
    '.office-ppt-scene [data-element="shape-0"] [data-office-text-layout]'
  )!;
  const transform = text.getAttribute('transform') ?? '';
  expect(transform).toMatch(/^translate\(/);
  expect(transform).not.toContain('scale(');
  pointer(handle, 'pointerup', 100, 100);
});

it('does not save pointer jitter or a resize handle click', () => {
  canvas();
  render(workspace());
  fireEvent.click(object());
  const target = object();
  capture(target);
  pointer(target, 'pointerdown', 100, 100);
  pointer(target, 'pointermove', 101, 101);
  pointer(target, 'pointerup', 101, 101);
  const handle = screen.getByRole('slider', { name: '调整 标题 se 尺寸' });
  capture(handle);
  pointer(handle, 'pointerdown', 100, 100);
  pointer(handle, 'pointerup', 100, 100);
  expect(session.apply).not.toHaveBeenCalled();
});

it('keeps IME candidates out of autosave and leaves confirmation keys to the input method', () => {
  vi.useFakeTimers();
  render(workspace());
  fireEvent.doubleClick(object());
  const input = textEditor();
  fireEvent.compositionStart(input);
  changeEditorText(input, '标题zhong');
  act(() => vi.advanceTimersByTime(700));
  expect(session.apply).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: 'Escape' });
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true, isComposing: true });
  expect(screen.getByRole('textbox', { name: '编辑 标题' })).toBe(input);
  changeEditorText(input, '标题中文');
  fireEvent.compositionEnd(input, { data: '中文' });
  changeEditorText(input, '标题中文');
  act(() => vi.advanceTimersByTime(500));
  expect(session.apply).toHaveBeenCalledTimes(1);
  expect(vi.mocked(session.apply).mock.calls[0][2]).toBe('标题中文');
});

it.each(['blur-first', 'end-first'])(
  'saves the final composition once when leaving text (%s)',
  (order) => {
    vi.useFakeTimers();
    render(workspace());
    fireEvent.doubleClick(object());
    const input = textEditor();
    fireEvent.compositionStart(input);
    changeEditorText(input, '标题zhong');
    if (order === 'blur-first') {
      fireEvent.blur(input);
      expect(session.apply).not.toHaveBeenCalled();
      expect(screen.getByRole('textbox', { name: '编辑 标题' })).toBe(input);
    }
    changeEditorText(input, '标题中文');
    fireEvent.compositionEnd(input, { data: '中文' });
    if (order === 'end-first') fireEvent.blur(input);
    act(() => vi.advanceTimersByTime(700));
    expect(session.apply).toHaveBeenCalledTimes(1);
    expect(vi.mocked(session.apply).mock.calls[0][2]).toBe('标题中文');
    expect(screen.queryByRole('textbox', { name: '编辑 标题' })).toBeNull();
  }
);

it('flushes confirmed typing before composition and never saves a canceled candidate', () => {
  vi.useFakeTimers();
  render(workspace());
  fireEvent.doubleClick(object());
  const input = textEditor();
  changeEditorText(input, '标题 OK');
  fireEvent.compositionStart(input);
  expect(session.apply).toHaveBeenCalledTimes(1);
  expect(vi.mocked(session.apply).mock.calls[0][2]).toBe('标题 OK');
  changeEditorText(input, '标题 OKzhong');
  act(() => vi.advanceTimersByTime(700));
  expect(session.apply).toHaveBeenCalledTimes(1);
  changeEditorText(input, '标题 OK');
  fireEvent.compositionEnd(input, { data: '' });
  fireEvent.blur(input);
  act(() => vi.advanceTimersByTime(700));
  expect(session.apply).toHaveBeenCalledTimes(1);
});

it('annotates the selected text instead of the entire text box and restores its selection', async () => {
  const add = vi.fn();
  render(workspace(true, 'slide-1', { onAddAnnotation: add }));
  fireEvent.doubleClick(object());
  const input = textEditor();
  selectEditorText(input, 0, 1);
  expect(comment()).toBeTruthy();
  fireEvent.keyDown(input, { key: 'm', code: 'KeyM', ctrlKey: true, altKey: true });
  const panel = await screen.findByRole('region', { name: '文档批注' });
  fireEvent.change(within(panel).getByRole('textbox'), { target: { value: '只改这个字' } });
  fireEvent.keyDown(within(panel).getByRole('textbox'), { key: 'Enter', ctrlKey: true });
  expect(add).toHaveBeenCalledWith(
    expect.objectContaining({
      elementId: 'shape-0',
      startCharacter: 0,
      endCharacter: 1,
      label: expect.stringContaining('标')
    }),
    '只改这个字'
  );
  fireEvent.keyDown(within(panel).getByRole('textbox'), { key: 'Escape' });
  await waitFor(() => {
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: '编辑 标题' }));
    expect(document.getSelection()?.toString()).toBe('标');
  });
});
it('references a saved exact text range and does not widen an unsaved selection to the whole object', async () => {
  const reference = vi.fn();
  vi.mocked(session.prepareAgentReference).mockResolvedValueOnce({
    ...session.document!,
    result: { inspect: { slides: [{ slideId: 'slide-1', elements }] } }
  });
  render(workspace(true, 'slide-1', { onReferenceSelection: reference }));
  fireEvent.doubleClick(object());
  const input = textEditor();
  selectEditorText(input, 1, 2);
  fireEvent.click(screen.getByRole('button', { name: '引用选中文字' }));
  await waitFor(() =>
    expect(reference).toHaveBeenCalledWith(
      expect.objectContaining({ startCharacter: 1, endCharacter: 2, elementId: 'shape-0' })
    )
  );
  fireEvent.click(screen.getByRole('button', { name: '字体' }));
  await screen.findByRole('group', { name: '幻灯片字体工具' });
  expect((screen.getByRole('button', { name: '加粗' }) as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: '加粗' }));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.arrayContaining([
      expect.objectContaining({
        type: 'setTextRangeStyle',
        elementId: 'shape-0',
        range: { startScalar: 1, endScalar: 2 },
        expectedText: '题',
        bold: true
      })
    ]),
    undefined
  );
  fireEvent.click(screen.getByRole('button', { name: '字体' }));
  reference.mockClear();
  changeEditorText(input, '新标题');
  selectEditorText(input, 0, 1);
  expect(screen.queryByRole('button', { name: '引用选中文字' })).toBeNull();
  expect((screen.getByRole('button', { name: '引用对象' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  expect(reference).not.toHaveBeenCalled();
});
it('restores a scalar selection after an emoji and repeated focus navigation', async () => {
  const text = 'A😀重点尾';
  const selected = { ...elements[0], text, paragraphs: [{ paragraphId: 'p1', text }] };
  const target = { ...selection(selected), startCharacter: 2, endCharacter: 4 };
  const extra = {
    slide: { slideId: 'slide-1', elements: [selected] },
    focusRequest: { id: 'first', selection: target }
  };
  const mounted = render(workspace(true, 'slide-1', extra));
  const input = textEditor();
  await waitFor(() => expect(document.getSelection()?.toString()).toBe('重点'));
  selectEditorText(input, 0, 0);
  mounted.rerender(
    workspace(true, 'slide-1', { ...extra, focusRequest: { id: 'again', selection: target } })
  );
  await waitFor(() => expect(document.getSelection()?.toString()).toBe('重点'));
});

it('sets the deck zoom from the View ribbon and falls back to 100% for 适应窗口', async () => {
  const onZoom = vi.fn();
  render(workspace(true, 'slide-1', { zoomPercent: 75, onZoom }));
  await chooseToolbarMode('专业工具栏');
  fireEvent.click(screen.getByRole('tab', { name: '视图' }));
  const select = await screen.findByRole('combobox', {
    name: '幻灯片缩放'
  });
  expect(selectedOption(select)).toBe('75%');

  await selectOption(select, '125%');
  expect(onZoom).toHaveBeenLastCalledWith(125);

  fireEvent.click(screen.getByRole('button', { name: '适应窗口' }));
  expect(onZoom).toHaveBeenLastCalledWith(100);
});

it('snaps a dragged object onto the slide centre line when 智能吸附 is on', async () => {
  canvas();
  // Default inspect page is 9144000 EMU wide (10in), centred at 4572000.
  render(workspace());
  await chooseToolbarMode('专业工具栏');
  fireEvent.click(screen.getByRole('tab', { name: '视图' }));
  fireEvent.click(await screen.findByRole('checkbox', { name: '智能吸附' }));

  const item = elements[1]!;
  const node = screen.getByRole('button', { name: '选择 说明' });
  capture(node);
  const pageWidthEmu = 9144000;
  const stageWidth = 960;
  // Aim the box centre 0.05in short of the slide centre: inside the snap band.
  const desiredCentre = pageWidthEmu / 2 - 47625;
  const dxEmu = desiredCentre - (item.xEmu! + item.cxEmu! / 2);
  const startX = 200;
  const targetX = startX + (dxEmu * stageWidth) / pageWidthEmu;
  pointer(node, 'pointerdown', startX, 200);
  pointer(node, 'pointermove', targetX, 200);
  pointer(node, 'pointerup', targetX, 200);

  const moved = vi
    .mocked(session.apply)
    .mock.calls.at(-1)![1]
    .find((command) => command.elementId === item.elementId) as unknown as { xEmu: number };
  expect(moved.xEmu + item.cxEmu! / 2).toBe(pageWidthEmu / 2);
});

it('shows a slide ruler from the View ribbon without editing the slide', async () => {
  const { container } = render(workspace());
  await chooseToolbarMode('专业工具栏');
  fireEvent.click(screen.getByRole('tab', { name: '视图' }));
  expect(container.querySelector('.office-ppt-ruler')).toBeNull();

  fireEvent.click(await screen.findByRole('checkbox', { name: '标尺' }));
  await waitFor(() => expect(container.querySelector('.office-ppt-ruler')).not.toBeNull());

  fireEvent.click(screen.getByRole('checkbox', { name: '标尺' }));
  await waitFor(() => expect(container.querySelector('.office-ppt-ruler')).toBeNull());
  expect(session.apply).not.toHaveBeenCalled();
});

it('overlays a drawing grid from the View ribbon without editing the slide', async () => {
  const { container } = render(workspace());
  await chooseToolbarMode('专业工具栏');
  fireEvent.click(screen.getByRole('tab', { name: '视图' }));
  const board = container.querySelector('.office-ppt-board') as HTMLElement;
  expect(board.classList.contains('is-grid')).toBe(false);

  const toggle = await screen.findByRole('checkbox', { name: '网格线' });
  fireEvent.click(toggle);
  await waitFor(() => expect(board.classList.contains('is-grid')).toBe(true));

  fireEvent.click(screen.getByRole('checkbox', { name: '网格线' }));
  await waitFor(() => expect(board.classList.contains('is-grid')).toBe(false));
  // The grid is a pure overlay: no command is ever sent to the engine.
  expect(session.apply).not.toHaveBeenCalled();
});

it('overlays centre guides from the View ribbon without editing the slide', async () => {
  const { container } = render(workspace());
  await chooseToolbarMode('专业工具栏');
  fireEvent.click(screen.getByRole('tab', { name: '视图' }));
  const board = container.querySelector('.office-ppt-board') as HTMLElement;
  expect(board.classList.contains('is-guides')).toBe(false);

  fireEvent.click(await screen.findByRole('checkbox', { name: '参考线' }));
  await waitFor(() => expect(board.classList.contains('is-guides')).toBe(true));

  fireEvent.click(screen.getByRole('checkbox', { name: '参考线' }));
  await waitFor(() => expect(board.classList.contains('is-guides')).toBe(false));
  expect(session.apply).not.toHaveBeenCalled();
});

it('restores the selected toolbar mode and keeps compact formatting bound to the selected object', async () => {
  render(workspace());
  fireEvent.click(object('说明'));
  fireEvent.click(screen.getByRole('tab', { name: '插入' }));
  await chooseToolbarMode('简约工具栏');
  expect(screen.queryByRole('tablist', { name: 'PPT 工具栏' })).toBeNull();
  expect(screen.getByRole('toolbar', { name: 'PPT 简约工具栏' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '更多字体格式' }));
  const formatting = await screen.findByRole('group', { name: '更多字体格式' });
  fireEvent.click(within(formatting).getByRole('button', { name: '斜体' }));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.arrayContaining([
      expect.objectContaining({ type: 'setElementStyle', elementId: 'shape-1', italic: true })
    ]),
    undefined
  );
  const moreFonts = screen.getByRole('button', { name: '更多字体格式' });
  fireEvent.keyDown(within(formatting).getByRole('button', { name: '斜体' }), { key: 'Escape' });
  expect(moreFonts.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(moreFonts);
  fireEvent.click(moreFonts);
  vi.mocked(session.apply).mockClear();
  await chooseToolbarMode('隐藏工具栏');
  expect(screen.queryByRole('toolbar', { name: 'PPT 简约工具栏' })).toBeNull();
  expect(screen.queryByRole('group', { name: '更多字体格式' })).toBeNull();
  expect(screen.queryByRole('button', { name: '工具栏切换' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '展开幻灯片工具栏' }));
  expect(screen.getByRole('toolbar', { name: 'PPT 简约工具栏' })).toBeTruthy();
  expect(screen.queryByRole('group', { name: '更多字体格式' })).toBeNull();
  await chooseToolbarMode('专业工具栏');
  expect(screen.getByRole('tab', { name: '插入' }).getAttribute('aria-selected')).toBe('true');
  expect(screen.queryByRole('toolbar', { name: 'PPT 简约工具栏' })).toBeNull();
  expect(session.apply).not.toHaveBeenCalled();
});

it('moves compact paragraph tools between the bar and overflow without duplicating or changing the target', async () => {
  let resizeToolbar: (width: number) => void = () => {};
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(element: Element) {
        if (element.classList.contains('office-ppt-toolbar-shell'))
          resizeToolbar = (width) =>
            this.callback(
              [{ target: element, contentRect: { width } } as ResizeObserverEntry],
              this as unknown as ResizeObserver
            );
      }
      unobserve() {}
      disconnect() {}
    }
  );
  render(workspace());
  fireEvent.click(object('说明'));
  await chooseToolbarMode('简约工具栏');
  act(() => resizeToolbar(1207));
  const toolbar = screen.getByRole('toolbar', { name: 'PPT 简约工具栏' });
  expect(within(toolbar).getByRole('group', { name: '幻灯片段落工具' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '水平对齐' }));
  const align = await screen.findByRole('group', { name: '水平对齐选项' });
  fireEvent.click(within(align).getByRole('button', { name: '居中对齐' }));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.arrayContaining([
      expect.objectContaining({ type: 'setElementStyle', elementId: 'shape-1', align: 'center' })
    ]),
    undefined
  );
  fireEvent.keyDown(within(align).getByRole('button', { name: '居中对齐' }), { key: 'Escape' });
  expect(document.activeElement).toBe(screen.getByRole('button', { name: '水平对齐' }));
  vi.mocked(session.apply).mockClear();
  act(() => resizeToolbar(586));
  expect(within(toolbar).queryByRole('group', { name: '幻灯片段落工具' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '更多幻灯片工具' }));
  const more = await screen.findByRole('group', { name: '更多幻灯片工具' });
  expect(within(more).getByRole('group', { name: '幻灯片段落工具' })).toBeTruthy();
  act(() => resizeToolbar(1207));
  expect(within(more).queryByRole('group', { name: '幻灯片段落工具' })).toBeNull();
  expect(screen.getAllByRole('group', { name: '幻灯片段落工具' })).toHaveLength(1);
  expect(within(more).getByRole('button', { name: '分栏' })).toBeTruthy();
  expect(session.apply).not.toHaveBeenCalled();
});

it('does not report a mixed font for a single typeface across mixed scripts', async () => {
  const element: OfficeElement = {
    ...elements[0]!,
    text: '第1页',
    paragraphs: [
      {
        paragraphId: 'paragraph-0',
        text: '第1页',
        runs: [
          {
            startScalar: 0,
            endScalar: 3,
            fontSizePt: 18,
            ea: '微软雅黑',
            latin: 'Arial'
          }
        ]
      }
    ]
  };
  const svg = `<svg xmlns="http://www.w3.org/2000/svg"><g data-element="shape-0">${renderText(
    [
      {
        align: 'left',
        level: 0,
        lineSpacing: 1.2,
        runs: [{ text: '第1页', fontSizePt: 18, ea: '微软雅黑', latin: 'Arial' }]
      }
    ],
    0,
    0,
    300,
    200,
    't',
    1
  )}</g></svg>`;
  render(
    workspace(true, 'slide-1', {
      svg,
      slide: { slideId: 'slide-1', elements: [element] }
    })
  );
  fireEvent.doubleClick(object());
  selectEditorText(textEditor(), 0, 3);
  fireEvent.click(screen.getByRole('button', { name: '字体' }));
  const panel = await screen.findByRole('group', { name: '幻灯片字体工具' });
  const select = within(panel).getByRole('combobox', { name: '幻灯片字体' });
  expect(within(panel).queryByText('混合格式')).toBeNull();
  expect(select.getAttribute('title') ?? '').not.toContain('混合');
  expect(select.querySelector('.ant-select-selection-item')?.textContent ?? '').not.toBe(
    '混合格式'
  );
});

it('reports a mixed font when only the text box is selected and its runs differ', async () => {
  const element: OfficeElement = {
    ...elements[0]!,
    paragraphs: [
      {
        paragraphId: 'paragraph-0',
        text: '中文字体',
        runs: [
          { startScalar: 0, endScalar: 2, ea: '宋体' },
          { startScalar: 2, endScalar: 4, ea: '黑体' }
        ]
      }
    ]
  };
  render(
    workspace(true, 'slide-1', {
      slide: { slideId: 'slide-1', elements: [element] }
    })
  );
  fireEvent.click(object());
  fireEvent.click(screen.getByRole('button', { name: '字体' }));
  const panel = await screen.findByRole('group', { name: '幻灯片字体工具' });
  const select = within(panel).getByRole('combobox', { name: '幻灯片字体' });
  expect(within(panel).getByText('混合格式')).toBeTruthy();
  // A box-level font change rewrites every run, so picking a font from the
  // mixed state must go through the whole-element style command.
  await selectOption(select, '微软雅黑');
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.arrayContaining([
      expect.objectContaining({
        type: 'setElementStyle',
        elementId: 'shape-0',
        fontEa: '微软雅黑',
        fontLatin: '微软雅黑'
      })
    ]),
    undefined
  );
});

it('does not report a mixed font for a uniformly formatted text box', async () => {
  const element: OfficeElement = {
    ...elements[0]!,
    paragraphs: [
      {
        paragraphId: 'paragraph-0',
        text: '中文字体',
        runs: [
          { startScalar: 0, endScalar: 2, ea: '宋体', latin: 'Arial' },
          { startScalar: 2, endScalar: 4, ea: '宋体', latin: 'Arial' }
        ]
      }
    ]
  };
  render(
    workspace(true, 'slide-1', {
      slide: { slideId: 'slide-1', elements: [element] }
    })
  );
  fireEvent.click(object());
  fireEvent.click(screen.getByRole('button', { name: '字体' }));
  const panel = await screen.findByRole('group', { name: '幻灯片字体工具' });
  expect(within(panel).queryByText('混合格式')).toBeNull();
  expect(within(panel).getByText('宋体')).toBeTruthy();
});

it('keeps a layout-inherited title selectable and editable without a transform', () => {
  // A PowerPoint title placeholder often carries no explicit a:xfrm and inherits
  // its geometry from the slide layout, so the kernel reports transformEditable
  // false. It still has bounds and text, so it must stay selectable and editable
  // instead of being skipped from the interaction overlay (#184).
  const inherited: OfficeElement = {
    ...elements[0]!,
    elementId: 'inherited-title',
    name: '标题',
    text: '内置标题',
    paragraphs: [{ paragraphId: 'inherited-p', text: '内置标题' }],
    transformEditable: false,
    xEmu: 100_000,
    yEmu: 100_000,
    cxEmu: 2_000_000,
    cyEmu: 800_000
  };
  render(
    workspace(true, 'slide-1', {
      slide: { slideId: 'slide-1', elements: [inherited] }
    })
  );
  // The hit target exists even though the object cannot be dragged.
  const target = screen.getByRole('button', { name: '选择 标题' });
  fireEvent.click(target);
  // Double-click enters text editing, which only needs the txBody, not an xfrm.
  fireEvent.doubleClick(target);
  expect(screen.getByRole('textbox', { name: '编辑 标题' })).toBeTruthy();
});

it('includes inherited placeholders in Shift selection in both directions', () => {
  const inherited: OfficeElement = { ...elements[1]!, transformEditable: false };
  render(
    workspace(true, 'slide-1', {
      slide: { slideId: 'slide-1', elements: [elements[0]!, inherited] }
    })
  );
  const title = object('标题');
  const body = object('说明');
  fireEvent.click(title);
  fireEvent.click(body, { shiftKey: true });
  expect(title.getAttribute('aria-pressed')).toBe('true');
  expect(body.getAttribute('aria-pressed')).toBe('true');
  fireEvent.keyDown(body, { key: 'Escape' });
  fireEvent.click(body);
  fireEvent.click(title, { shiftKey: true });
  expect(title.getAttribute('aria-pressed')).toBe('true');
  expect(body.getAttribute('aria-pressed')).toBe('true');
});

it('does not submit an empty movement for an inherited placeholder', () => {
  const inherited: OfficeElement = { ...elements[0]!, transformEditable: false };
  render(workspace(true, 'slide-1', { slide: { slideId: 'slide-1', elements: [inherited] } }));
  fireEvent.click(object());
  fireEvent.keyDown(object(), { key: 'ArrowRight' });
  expect(session.apply).not.toHaveBeenCalled();
  expect(screen.queryByRole('slider', { name: '调整 标题 se 尺寸' })).toBeNull();
});

it('renders the table, chart and theme controls in English without leaking source Chinese', async () => {
  const { i18n } = await import('@keeco/shared/i18n');
  await act(() => i18n.changeLanguage('en-US'));
  try {
    render(workspace());
    fireEvent.click(screen.getByRole('tab', { name: 'Insert' }));
    // These labels live only in the new controls; before the dictionary keys
    // existed they fell back to their Chinese source strings in en-US.
    const table = await screen.findByRole('button', { name: 'Table' });
    expect(screen.getByRole('button', { name: 'Chart' })).toBeTruthy();
    fireEvent.click(table);
    expect(await screen.findByRole('button', { name: 'Custom rows and columns' })).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Insert a 1 × 1 table' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Design' }));
    expect(
      await screen.findByRole('button', { name: 'Apply color scheme Minimal business' })
    ).toBeTruthy();
  } finally {
    await act(() => i18n.changeLanguage('zh-CN'));
  }
});

it('renders the blank page action in English', async () => {
  const { i18n } = await import('@keeco/shared/i18n');
  await act(() => i18n.changeLanguage('en-US'));
  try {
    render(workspace());
    fireEvent.click(screen.getByRole('tab', { name: 'Insert' }));
    expect(await screen.findByRole('button', { name: 'Insert blank page' })).toBeTruthy();
  } finally {
    await act(() => i18n.changeLanguage('zh-CN'));
  }
});

it('copies the selected object text format and paints it onto the next clicked object', async () => {
  const boldElements: OfficeElement[] = [
    { ...elements[0]!, bold: true, fontSizePt: 32, textColor: '#c00000' },
    elements[1]!
  ];
  render(workspace(true, 'slide-1', { slide: { slideId: 'slide-1', elements: boldElements } }));
  fireEvent.click(object('标题'));
  const painter = screen.getByRole('button', { name: '格式刷' });
  expect(painter.getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(painter);
  expect(painter.getAttribute('aria-pressed')).toBe('true');
  // Clicking the target paints it and drops the copied format.
  fireEvent.click(object('说明'));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.any(String),
    [
      expect.objectContaining({
        type: 'setElementStyle',
        elementId: 'shape-1',
        bold: true,
        fontSizePt: 32,
        textColor: '#c00000'
      })
    ],
    undefined
  );
  expect(screen.getByRole('button', { name: '格式刷' }).getAttribute('aria-pressed')).toBe('false');
});

it('leaves inherited fields out of the copied format and cancels a pending painter on Escape', () => {
  const boldElements: OfficeElement[] = [{ ...elements[0]!, bold: true }, elements[1]!];
  render(workspace(true, 'slide-1', { slide: { slideId: 'slide-1', elements: boldElements } }));
  fireEvent.click(object('标题'));
  fireEvent.click(screen.getByRole('button', { name: '格式刷' }));
  const painter = () => screen.getByRole('button', { name: '格式刷' });
  expect(painter().getAttribute('aria-pressed')).toBe('true');
  // Escape cancels before any target is clicked, so nothing is painted.
  painter().focus();
  expect(document.activeElement).toBe(painter());
  fireEvent.keyDown(painter(), { key: 'Escape' });
  expect(painter().getAttribute('aria-pressed')).toBe('false');
  expect(session.apply).not.toHaveBeenCalled();
});

it('leaves the painter idle when the source object has no explicit formatting', () => {
  render(workspace());
  fireEvent.click(object('标题'));
  fireEvent.click(screen.getByRole('button', { name: '格式刷' }));
  // Every field is inherited, so there is nothing to copy and the button stays idle.
  expect(screen.getByRole('button', { name: '格式刷' }).getAttribute('aria-pressed')).toBe('false');
});

it('groups the multi-selection into one object from the 绘图 tools', async () => {
  render(workspace());
  selectBoth();
  fireEvent.click(screen.getByRole('button', { name: '绘图' }));
  const panel = await screen.findByRole('group', { name: '幻灯片绘图工具' });
  fireEvent.click(within(panel).getByRole('button', { name: '组合' }));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.stringMatching(/^group:/),
    [
      {
        type: 'groupElements',
        slideId: 'slide-1',
        elementIds: elements.map((item) => item.elementId)
      }
    ],
    undefined
  );
});

it('swaps the selected shape preset from the 绘图 tools', async () => {
  render(workspace());
  fireEvent.click(object());
  fireEvent.click(screen.getByRole('button', { name: '绘图' }));
  const panel = await screen.findByRole('group', { name: '幻灯片绘图工具' });
  fireEvent.click(within(panel).getByRole('button', { name: '更改形状' }));
  fireEvent.click(await screen.findByRole('button', { name: '椭圆' }));
  expect(session.apply).toHaveBeenLastCalledWith('preset:shape-0:ellipse', [
    { type: 'setShapePreset', elementId: 'shape-0', preset: 'ellipse' }
  ]);
});

it('keeps 更改形状 inert until a single shape is selected', async () => {
  render(workspace());
  fireEvent.click(screen.getByRole('button', { name: '绘图' }));
  const panel = await screen.findByRole('group', { name: '幻灯片绘图工具' });
  expect(
    (within(panel).getByRole('button', { name: '更改形状' }) as HTMLButtonElement).disabled
  ).toBe(true);
});

it('offers 取消组合 only for a selected group', async () => {
  const group = {
    ...elements[0]!,
    elementId: 'group-1',
    kind: 'group' as const,
    text: ''
  };
  render(
    workspace(true, 'slide-1', {
      slide: { slideId: 'slide-1', elements: [group, elements[1]!] }
    })
  );
  fireEvent.click(screen.getByRole('button', { name: '绘图' }));
  const panel = await screen.findByRole('group', { name: '幻灯片绘图工具' });
  // The group is not selected yet, so 取消组合 is absent.
  expect(within(panel).queryByRole('button', { name: '取消组合' })).toBeNull();
  // Selecting the group exposes 取消组合, and clicking it ungroups the element.
  fireEvent.click(object());
  fireEvent.click(within(panel).getByRole('button', { name: '取消组合' }));
  expect(session.apply).toHaveBeenLastCalledWith(
    expect.stringMatching(/^ungroup:/),
    [{ type: 'ungroupElement', elementId: 'group-1' }],
    undefined
  );
});
