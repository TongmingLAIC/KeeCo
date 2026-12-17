import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  OfficeWordText,
  wordSelectionStyle,
  wordRangeAfterTextChange,
  restoreWordRange
} from './OfficeWordText';
import type { DocxBlock } from '@keeco/shared/api/types/office';

afterEach(() => {
  cleanup();
  window.getSelection()?.removeAllRanges();
});

it('keeps the caret at the edited text when undoing or redoing a styled insertion, including repeated characters', () => {
  expect(wordRangeAfterTextChange('换行后文', '换后文', { start: 2, count: 0 })).toEqual({
    start: 1,
    count: 0
  });
  expect(wordRangeAfterTextChange('换后文', '换行后文', { start: 1, count: 0 })).toEqual({
    start: 2,
    count: 0
  });
  expect(wordRangeAfterTextChange('aaaaa', 'aaaa', { start: 2, count: 0 })).toEqual({
    start: 1,
    count: 0
  });
  const original = {
    ...block,
    text: 'A😀新增后文',
    runs: [{ text: 'A😀新增后文', format: { bold: true } }]
  };
  const mounted = render(<OfficeWordText {...props()} block={original} value={original.text} />);
  const editor = screen.getByRole('textbox');
  restoreWordRange(editor, { start: 4, count: 0 });
  const undone = {
    ...original,
    text: 'A😀新后文',
    runs: [{ text: 'A😀新后文', format: { bold: true } }]
  };
  mounted.rerender(<OfficeWordText {...props()} block={undone} value={undone.text} />);
  const range = window.getSelection()!.getRangeAt(0).cloneRange();
  range.selectNodeContents(editor);
  range.setEnd(window.getSelection()!.anchorNode!, window.getSelection()!.anchorOffset);
  expect(range.toString()).toBe('A😀新');
});

it('clears a selected range to inherited styles without inheriting the first run or changing surrounding text', () => {
  const inherited = { bold: false, fontSizePt: 11, textColor: '#223344' };
  const mixed: DocxBlock = {
    blockId: 'p1',
    type: 'paragraph',
    editable: true,
    text: 'A😀BC',
    textBaseFormat: inherited,
    format: { ...inherited, bold: true, textColor: '#ff0000' },
    runs: [
      { text: 'A😀B', format: { bold: true, textColor: '#ff0000' } },
      { text: 'C', format: {} }
    ]
  };
  const value = { ...props(), block: mixed, value: mixed.text! };
  const mounted = render(<OfficeWordText {...value} />);
  const editor = screen.getByRole('textbox');
  expect(editor.querySelectorAll('span')[1]?.style.fontWeight).toBe('400');
  select(editor, 1, 4);
  const changes = [{ start: 1, count: 2, clearFormatting: true as const }];
  mounted.rerender(<OfficeWordText {...value} runChanges={changes} />);
  const spans = editor.querySelectorAll('span');
  expect([...spans].map((span) => [span.textContent, span.style.fontWeight])).toEqual([
    ['A', '700'],
    ['😀B', '400'],
    ['C', '400']
  ]);
  expect(spans[1]?.style.color).toBe('rgb(34, 51, 68)');
  expect(window.getSelection()?.toString()).toBe('😀B');
  expect(wordSelectionStyle(mixed, { start: 1, count: 2 }, changes).format).toMatchObject(
    inherited
  );
  mounted.rerender(<OfficeWordText {...value} runChanges={[]} />);
  expect(editor.querySelector('span')?.style.fontWeight).toBe('700');
});
const block: DocxBlock = {
  blockId: 'p1',
  type: 'paragraph',
  text: 'A😀重点结束',
  editable: true,
  format: { fontEa: '宋体', italic: false },
  runs: [
    { text: 'A😀', format: { bold: false, fontSizePt: 11, textColor: '#aabbcc' } },
    { text: '重点', format: { bold: true, fontSizePt: 16, textColor: '#AABBCC' } },
    { text: '结束', format: { bold: false, fontSizePt: 11 } }
  ]
};
const props = () => ({
  block,
  label: '第 1 段',
  value: block.text!,
  className: '',
  style: {},
  disabled: false,
  onFocus: vi.fn(),
  onChange: vi.fn(),
  onRange: vi.fn(),
  onFormat: vi.fn()
});
it('defers rich draft rendering during composition and reconciles it when composition ends', () => {
  const value = props();
  const mounted = render(<OfficeWordText {...value} />);
  const editor = screen.getByRole('textbox');
  fireEvent.compositionStart(editor);
  editor.textContent = '输入中的原生文本';
  const draft = {
    ...block,
    text: 'A😀新增重点结束',
    runs: [block.runs![0]!, { text: '新增', format: { italic: true } }, ...block.runs!.slice(1)]
  };
  mounted.rerender(<OfficeWordText {...value} block={draft} value={draft.text} />);
  expect(editor.textContent).toBe('输入中的原生文本');
  fireEvent.compositionEnd(editor);
  expect(editor.textContent).toBe('A😀新增重点结束');
  expect(
    [...editor.querySelectorAll('span')].map((span) => [span.textContent, span.style.fontStyle])
  ).toContainEqual(['新增', 'italic']);
});
it('turns off spell-check when the paragraph carries noProof', () => {
  const marked: DocxBlock = { ...block, format: { ...block.format, noProof: true } };
  const shown = render(<OfficeWordText {...props()} block={marked} value={marked.text!} />);
  expect(screen.getByRole('textbox').getAttribute('spellcheck')).toBe('false');
  // An unmarked paragraph leaves the browser's default checking on.
  shown.rerender(<OfficeWordText {...props()} block={block} value={block.text!} />);
  expect(screen.getByRole('textbox').getAttribute('spellcheck')).not.toBe('false');
});

function select(element: HTMLElement, start: number, end: number) {
  const node = element.querySelector('span')?.firstChild ?? element.firstChild!;
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
}
it('detects mixed selection attributes across Unicode runs and overlapping draft formats', () => {
  const selected = wordSelectionStyle(block, { start: 0, count: 4 }, []);
  expect(selected.mixed).toEqual(new Set(['bold', 'fontSizePt']));
  expect(selected.format).toMatchObject({ fontEa: '宋体', italic: false, textColor: '#aabbcc' });
  expect(selected.format.bold).toBeUndefined();
  const unified = wordSelectionStyle(block, { start: 0, count: 4 }, [
    { bold: true, fontSizePt: 18 },
    { start: 2, count: 2, bold: false },
    { italic: true }
  ]);
  expect(unified.mixed).toEqual(new Set(['bold']));
  expect(unified.format).toMatchObject({ fontSizePt: 18, italic: true });
  expect(wordSelectionStyle(block, { start: 2, count: 2 }, []).format.bold).toBe(true);
});
it('routes formatting shortcuts with fresh Unicode selection and ignores composition or read-only input', () => {
  const value = props();
  const mounted = render(<OfficeWordText {...value} />);
  const editor = screen.getByRole('textbox');
  select(editor, 0, 3);
  fireEvent.keyDown(editor, { key: 'b', metaKey: true });
  expect(value.onFormat).toHaveBeenCalledWith('bold', { start: 0, count: 2 });
  fireEvent.keyDown(editor, { key: 'i', ctrlKey: true, isComposing: true });
  expect(value.onFormat).toHaveBeenCalledTimes(1);
  mounted.rerender(<OfficeWordText {...value} disabled />);
  fireEvent.keyDown(editor, { key: 'u', ctrlKey: true });
  expect(value.onFormat).toHaveBeenCalledTimes(1);
});
it('maps shortcuts after an inline picture into the paragraph scalar range', () => {
  const value = props();
  const mixed: DocxBlock = {
    ...block,
    text: 'A😀重点结束',
    textSegments: ['A😀', '重点结束'],
    images: [
      {
        imageId: 'rId1',
        imageIndex: 0,
        alt: '测试图',
        editable: true,
        textOffset: 2,
        placement: 'inline',
        previewable: true
      }
    ],
    runs: [{ text: 'A😀重点结束', format: {} }]
  };
  render(
    <OfficeWordText
      {...value}
      block={mixed}
      onSegmentChange={() => {}}
      renderImage={() => <img alt="测试图" />}
    />
  );
  const editor = screen.getByRole('textbox', { name: '编辑第 1 段 · 图片后文字' });
  select(editor, 0, 2);
  fireEvent.keyDown(editor, { key: 'u', ctrlKey: true });
  expect(value.onFormat).toHaveBeenCalledWith('underline', { start: 2, count: 2 });
});
it('renders a newly staged format on unsaved text without resetting its text or selected range', () => {
  const value = props();
  const edited = { ...block, text: '旧文字', runs: [{ text: '旧文字', format: {} }] };
  const mounted = render(<OfficeWordText {...value} block={edited} value="新文字" />);
  const editor = screen.getByRole('textbox');
  select(editor, 1, 3);
  mounted.rerender(
    <OfficeWordText
      {...value}
      block={edited}
      value="新文字"
      runChanges={[{ start: 1, count: 2, bold: true }]}
    />
  );
  expect(editor.textContent).toBe('新文字');
  expect(editor.querySelectorAll('span')[1]?.style.fontWeight).toBe('700');
  expect(window.getSelection()?.toString()).toBe('文字');
});

it('renders the paragraph text alongside an inline shape instead of dropping it', () => {
  const mixed: DocxBlock = {
    blockId: 'p2',
    type: 'paragraph',
    text: '前文',
    editable: false,
    shapes: [{ preset: 'rect', widthPt: 50, heightPt: 50 }]
  };
  render(<OfficeWordText {...props()} block={mixed} value="" />);
  const group = screen.getByRole('group', { name: '第 1 段' });
  expect(group.textContent).toContain('前文');
  expect(group.querySelector('.office-word-shape-content')).not.toBeNull();
});

it('renders the paragraph text alongside a text box instead of dropping it', () => {
  const mixed: DocxBlock = {
    blockId: 'p2',
    type: 'paragraph',
    text: '说明',
    editable: false,
    textBoxes: [{ text: '框内文字', widthPt: 144, heightPt: 108 }]
  };
  render(<OfficeWordText {...props()} block={mixed} value="" />);
  const group = screen.getByRole('group', { name: '第 1 段' });
  expect(group.textContent).toContain('说明');
  expect(group.textContent).toContain('框内文字');
});

it('renders and clears native strike, highlight and script without changing selected Unicode text', () => {
  const decorated: DocxBlock = {
    blockId: 'p1',
    type: 'paragraph',
    text: 'A😀B',
    editable: true,
    textBaseFormat: { fontSizePt: 12, underline: true },
    runs: [
      { text: 'A', format: {} },
      { text: '😀', format: { strike: true, highlight: 'yellow', verticalAlign: 'superscript' } },
      { text: 'B', format: {} }
    ]
  };
  const mounted = render(<OfficeWordText {...props()} block={decorated} value={decorated.text!} />);
  const editor = screen.getByRole('textbox');
  const span = [...editor.querySelectorAll('span')].find((e) => e.textContent === '😀')!;
  expect(span.style.textDecorationLine).toBe('underline line-through');
  expect(span.style.backgroundColor).toBe('rgb(255, 255, 0)');
  expect(span.style.verticalAlign).toBe('super');
  expect(span.style.fontSize).toBe('9pt');
  const selected = wordSelectionStyle(decorated, { start: 0, count: 2 }, []);
  expect([...selected.mixed]).toEqual(
    expect.arrayContaining(['strike', 'highlight', 'verticalAlign'])
  );
  mounted.rerender(
    <OfficeWordText
      {...props()}
      block={decorated}
      value={decorated.text!}
      runChanges={[{ start: 1, count: 1, clearFormatting: true }]}
    />
  );
  expect(editor.textContent).toBe('A😀B');
  const cleared = [...editor.querySelectorAll('span')].find((e) => e.textContent === '😀')!;
  expect(cleared.style.textDecorationLine).toBe('underline');
  expect(cleared.style.backgroundColor).toBe('');
  expect(cleared.style.verticalAlign).toBe('');
  expect(cleared.style.fontSize).toBe('12pt');
});

it('renders a phonetic guide as base text with the annotation above, keeping offsets on the base', () => {
  const rubyBlock: DocxBlock = {
    blockId: 'p2',
    type: 'paragraph',
    text: '文字末尾',
    editable: false,
    runs: [
      { text: '文字', format: {} },
      { text: '末尾', format: {} }
    ],
    ruby: [{ text: '文字', rubyText: 'wén zì', start: 0 }]
  };
  const { container } = render(
    <OfficeWordText {...props()} block={rubyBlock} value={rubyBlock.text!} disabled />
  );
  const ruby = container.querySelector('ruby');
  expect(ruby).not.toBeNull();
  expect(ruby!.querySelector('rt')!.textContent).toBe('wén zì');
  // The base text stays in the body; the annotation does not leak into it.
  expect(ruby!.textContent?.startsWith('文字')).toBe(true);
  expect(container.textContent).toContain('末尾');
});
