import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OfficeWordPrintPreview } from './OfficeWordPrintPreview';

const blocks = [
  { blockId: 'p1', type: 'paragraph' as const, text: '第一页正文', runs: [{ text: '第一页正文' }] },
  {
    blockId: 'p2',
    type: 'paragraph' as const,
    text: '第二页正文',
    pageBreakBefore: true,
    runs: [{ text: '第二页正文' }]
  }
];

beforeEach(() => {
  vi.spyOn(window, 'print').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('renders one paper per page split and prints from the toolbar', () => {
  const onClose = vi.fn();
  render(
    <OfficeWordPrintPreview blocks={blocks} noteNumber={{}} noteText={{}} onClose={onClose} />
  );
  const dialog = screen.getByRole('dialog', { name: '打印预览' });
  const nav = within(dialog).getByRole('navigation', { name: '打印操作' });
  expect(within(nav).getByText('共 2 页')).toBeTruthy();
  expect(dialog.textContent).toContain('第一页正文');
  expect(dialog.textContent).toContain('第二页正文');
  fireEvent.click(within(nav).getByRole('button', { name: '打印' }));
  expect(window.print).toHaveBeenCalledTimes(1);
  fireEvent.click(within(nav).getByRole('button', { name: '关闭预览' }));
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('frames every page when the section declares a page border', () => {
  const onClose = vi.fn();
  render(
    <OfficeWordPrintPreview
      blocks={blocks}
      layout={{
        pageSize: 'A4',
        orientation: 'portrait',
        widthPt: 595.3,
        heightPt: 841.9,
        marginTopPt: 72,
        marginBottomPt: 72,
        marginLeftPt: 90,
        marginRightPt: 90,
        pageBorder: 'box'
      }}
      noteNumber={{}}
      noteText={{}}
      onClose={onClose}
    />
  );
  const pages = document.querySelectorAll<HTMLElement>('.office-word-present-paper');
  expect(pages).toHaveLength(2);
  for (const page of pages) expect(page.style.outline).toBe('1px solid currentColor');
});

it('closes on Escape and prints on Ctrl+P without editing the file', () => {
  const onClose = vi.fn();
  render(
    <OfficeWordPrintPreview blocks={blocks} noteNumber={{}} noteText={{}} onClose={onClose} />
  );
  fireEvent.keyDown(document, { key: 'p', ctrlKey: true });
  expect(window.print).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('centres the body on the page when the section aligns it vertically', () => {
  const onClose = vi.fn();
  const { rerender } = render(
    <OfficeWordPrintPreview
      blocks={[blocks[0]!]}
      layout={
        {
          pageSize: 'A4',
          orientation: 'portrait',
          widthPt: 595,
          heightPt: 842,
          pageVerticalAlign: 'center'
        } as never
      }
      noteNumber={{}}
      noteText={{}}
      onClose={onClose}
    />
  );
  const paper = document.querySelector('.office-word-present-paper') as HTMLElement;
  const body = paper.querySelector(':scope > div') as HTMLElement;
  expect(body.style.display).toBe('flex');
  expect(body.style.justifyContent).toBe('center');
  // The default top alignment leaves the block flow untouched.
  rerender(
    <OfficeWordPrintPreview
      blocks={[blocks[0]!]}
      layout={{ pageSize: 'A4', orientation: 'portrait', widthPt: 595, heightPt: 842 } as never}
      noteNumber={{}}
      noteText={{}}
      onClose={onClose}
    />
  );
  const plain = document.querySelector('.office-word-present-paper') as HTMLElement;
  const plainBody = plain.querySelector(':scope > div') as HTMLElement;
  expect(plainBody.style.display).toBe('');
});

it('renders the footer PAGE field in the section page-number format and start', () => {
  const onClose = vi.fn();
  const pageStories = [{ footer: [{ runs: [{ field: 'page' as const }] }] }];
  render(
    <OfficeWordPrintPreview
      blocks={[blocks[0]!]}
      layout={
        {
          pageSize: 'A4',
          orientation: 'portrait',
          widthPt: 595,
          heightPt: 842,
          pageNumberFormat: 'lowerRoman',
          pageNumberStart: 3
        } as never
      }
      pageStories={pageStories as never}
      noteNumber={{}}
      noteText={{}}
      onClose={onClose}
    />
  );
  const footer = document.querySelector('.office-word-present-story.is-footer') as HTMLElement;
  // Page 1, numbered from 3, in lower roman.
  expect(footer.textContent).toContain('iii');
  // A page-number-only footer reads centered, matching the snapshot.
  expect((footer.querySelector('p') as HTMLParagraphElement).style.textAlign).toBe('center');
});

it('shows the first-page header only on the section first page', () => {
  const onClose = vi.fn();
  const pageStories = [
    {
      header: [{ runs: [{ text: '正文页眉' }] }],
      firstHeader: [{ runs: [{ text: '首页页眉' }] }]
    }
  ];
  render(
    <OfficeWordPrintPreview
      blocks={blocks}
      layout={{ pageSize: 'A4', orientation: 'portrait', widthPt: 595, heightPt: 842 } as never}
      pageStories={pageStories as never}
      noteNumber={{}}
      noteText={{}}
      onClose={onClose}
    />
  );
  const headers = Array.from(
    document.querySelectorAll<HTMLElement>('.office-word-present-story.is-header')
  );
  // Page 1 shows the first-page header; page 2 falls back to the default.
  expect(headers[0]!.textContent).toContain('首页页眉');
  expect(headers[1]!.textContent).toContain('正文页眉');
});

it('indents a nested list item by its level on the paper', () => {
  const onClose = vi.fn();
  render(
    <OfficeWordPrintPreview
      blocks={[
        {
          blockId: 'p1',
          type: 'paragraph',
          text: '二级条目',
          list: { label: '2.1', level: 2, format: 'decimal' },
          runs: [{ text: '二级条目' }]
        },
        {
          blockId: 'p2',
          type: 'paragraph',
          text: '一级条目',
          list: { label: '1.', level: 0, format: 'decimal' },
          runs: [{ text: '一级条目' }]
        }
      ]}
      noteNumber={{}}
      noteText={{}}
      onClose={onClose}
    />
  );
  const nested = screen.getByText('二级条目').closest('p') as HTMLParagraphElement;
  expect(nested.style.paddingInlineStart).toBe('3em');
  const top = screen.getByText('一级条目').closest('p') as HTMLParagraphElement;
  expect(top.style.paddingInlineStart).toBe('');
});

it('shows the even-page header on even pages', () => {
  const onClose = vi.fn();
  const pageStories = [
    {
      header: [{ runs: [{ text: '默认页眉' }] }],
      evenHeader: [{ runs: [{ text: '偶数页眉' }] }]
    }
  ];
  render(
    <OfficeWordPrintPreview
      blocks={blocks}
      layout={{ pageSize: 'A4', orientation: 'portrait', widthPt: 595, heightPt: 842 } as never}
      pageStories={pageStories as never}
      noteNumber={{}}
      noteText={{}}
      onClose={onClose}
    />
  );
  const headers = Array.from(
    document.querySelectorAll<HTMLElement>('.office-word-present-story.is-header')
  );
  // Odd page 1 shows the default; even page 2 shows the even variant.
  expect(headers[0]!.textContent).toContain('默认页眉');
  expect(headers[1]!.textContent).toContain('偶数页眉');
});

it('sets the header and footer distance from the page edge', () => {
  const onClose = vi.fn();
  const pageStories = [
    {
      header: [{ runs: [{ text: '页眉' }] }],
      footer: [{ runs: [{ text: '页脚' }] }]
    }
  ];
  render(
    <OfficeWordPrintPreview
      blocks={[blocks[0]!]}
      layout={
        {
          pageSize: 'A4',
          orientation: 'portrait',
          widthPt: 595,
          heightPt: 842,
          marginTopPt: 72,
          marginBottomPt: 72,
          headerDistancePt: 30,
          footerDistancePt: 24
        } as never
      }
      pageStories={pageStories as never}
      noteNumber={{}}
      noteText={{}}
      onClose={onClose}
    />
  );
  const header = document.querySelector('.office-word-present-story.is-header') as HTMLElement;
  const footer = document.querySelector('.office-word-present-story.is-footer') as HTMLElement;
  // The header leads the paper by the margin minus its distance to the edge.
  expect(header.style.marginTop).toBe('-42pt');
  expect(footer.style.marginBottom).toBe('-48pt');
});

it('leaves the story placement alone when no header/footer distance is set', () => {
  const onClose = vi.fn();
  const pageStories = [{ header: [{ runs: [{ text: '页眉' }] }] }];
  render(
    <OfficeWordPrintPreview
      blocks={[blocks[0]!]}
      layout={
        {
          pageSize: 'A4',
          orientation: 'portrait',
          widthPt: 595,
          heightPt: 842,
          marginTopPt: 72
        } as never
      }
      pageStories={pageStories as never}
      noteNumber={{}}
      noteText={{}}
      onClose={onClose}
    />
  );
  const header = document.querySelector('.office-word-present-story.is-header') as HTMLElement;
  expect(header.style.marginTop).toBe('');
});

it('swaps the left and right margins on even pages when the section mirrors margins', () => {
  const onClose = vi.fn();
  render(
    <OfficeWordPrintPreview
      blocks={blocks}
      layout={
        {
          pageSize: 'A4',
          orientation: 'portrait',
          widthPt: 595,
          heightPt: 842,
          marginLeftPt: 80,
          marginRightPt: 40,
          mirrorMargins: true
        } as never
      }
      noteNumber={{}}
      noteText={{}}
      onClose={onClose}
    />
  );
  const papers = Array.from(document.querySelectorAll<HTMLElement>('.office-word-present-paper'));
  // Odd page keeps the inside margin on the left; the even page swaps it right.
  expect(papers[0]!.style.paddingLeft).toBe('80pt');
  expect(papers[0]!.style.paddingRight).toBe('40pt');
  expect(papers[1]!.style.paddingLeft).toBe('40pt');
  expect(papers[1]!.style.paddingRight).toBe('80pt');
});

it('widens the binding margin by the gutter on the page', () => {
  const onClose = vi.fn();
  render(
    <OfficeWordPrintPreview
      blocks={[blocks[0]!]}
      layout={
        {
          pageSize: 'A4',
          orientation: 'portrait',
          widthPt: 595,
          heightPt: 842,
          marginLeftPt: 80,
          marginRightPt: 40,
          gutterPt: 12
        } as never
      }
      noteNumber={{}}
      noteText={{}}
      onClose={onClose}
    />
  );
  const paper = document.querySelector('.office-word-present-paper') as HTMLElement;
  // The binding gutter adds to the inside (left) margin only.
  expect(paper.style.paddingLeft).toBe('92pt');
  expect(paper.style.paddingRight).toBe('40pt');
});

it('flows the body across the section column count with its column gap', () => {
  const onClose = vi.fn();
  render(
    <OfficeWordPrintPreview
      blocks={[blocks[0]!]}
      layout={
        {
          pageSize: 'A4',
          orientation: 'portrait',
          widthPt: 595,
          heightPt: 842,
          columns: 2,
          columnSpacePt: 24
        } as never
      }
      noteNumber={{}}
      noteText={{}}
      onClose={onClose}
    />
  );
  const body = document.querySelector('.office-word-present-paper > div') as HTMLElement;
  expect(body.style.columnCount).toBe('2');
  expect(body.style.columnGap).toBe('24pt');
  // A single-column section keeps the normal block flow.
  cleanup();
  render(
    <OfficeWordPrintPreview
      blocks={[blocks[0]!]}
      layout={{ pageSize: 'A4', orientation: 'portrait', widthPt: 595, heightPt: 842 } as never}
      noteNumber={{}}
      noteText={{}}
      onClose={onClose}
    />
  );
  const single = document.querySelector('.office-word-present-paper > div') as HTMLElement;
  expect(single.style.columnCount).toBe('');
});

it('keeps footnotes full-width outside the multi-column body', () => {
  const onClose = vi.fn();
  render(
    <OfficeWordPrintPreview
      blocks={[
        {
          blockId: 'p1',
          type: 'paragraph',
          text: '正文',
          runs: [{ text: '正文', note: { kind: 'footnote', id: 1 } }]
        }
      ]}
      layout={
        {
          pageSize: 'A4',
          orientation: 'portrait',
          widthPt: 595,
          heightPt: 842,
          columns: 2
        } as never
      }
      noteNumber={{ 'footnote:1': 1 }}
      noteText={{ 'footnote:1': '脚注正文' }}
      onClose={onClose}
    />
  );
  const paper = document.querySelector('.office-word-present-paper') as HTMLElement;
  const body = paper.querySelector(':scope > div') as HTMLElement;
  const footnotes = paper.querySelector('.office-word-present-footnotes') as HTMLElement;
  expect(footnotes).toBeTruthy();
  // The body flows into columns; the footnote list stays outside it, full-width.
  expect(body.contains(footnotes)).toBe(false);
});

it('breaks the following content into the next column at a column break', () => {
  const onClose = vi.fn();
  render(
    <OfficeWordPrintPreview
      blocks={[
        {
          blockId: 'p1',
          type: 'paragraph',
          text: '第一栏',
          columnBreak: true,
          runs: [{ text: '第一栏' }]
        },
        { blockId: 'p2', type: 'paragraph', text: '第二栏', runs: [{ text: '第二栏' }] }
      ]}
      layout={
        {
          pageSize: 'A4',
          orientation: 'portrait',
          widthPt: 595,
          heightPt: 842,
          columns: 2
        } as never
      }
      noteNumber={{}}
      noteText={{}}
      onClose={onClose}
    />
  );
  const first = screen.getByText('第一栏').closest('p') as HTMLParagraphElement;
  expect(first.style.breakAfter).toBe('column');
  const second = screen.getByText('第二栏').closest('p') as HTMLParagraphElement;
  expect(second.style.breakAfter).toBe('');
});

it('keeps a paragraph with its next and its lines together on the page', () => {
  const onClose = vi.fn();
  render(
    <OfficeWordPrintPreview
      blocks={[
        {
          blockId: 'p1',
          type: 'paragraph',
          text: '标题',
          format: { keepNext: true, keepLines: true },
          runs: [{ text: '标题' }]
        },
        { blockId: 'p2', type: 'paragraph', text: '正文', runs: [{ text: '正文' }] }
      ]}
      noteNumber={{}}
      noteText={{}}
      onClose={onClose}
    />
  );
  const heading = screen.getByText('标题').closest('p') as HTMLParagraphElement;
  expect(heading.style.breakAfter).toBe('avoid');
  expect(heading.style.breakInside).toBe('avoid');
  const body = screen.getByText('正文').closest('p') as HTMLParagraphElement;
  expect(body.style.breakAfter).toBe('');
  expect(body.style.breakInside).toBe('');
});

it('allows single widow and orphan lines when the paragraph disables widow control', () => {
  const onClose = vi.fn();
  render(
    <OfficeWordPrintPreview
      blocks={[
        {
          blockId: 'p1',
          type: 'paragraph',
          text: '无孤行控制',
          format: { widowControl: false },
          runs: [{ text: '无孤行控制' }]
        }
      ]}
      noteNumber={{}}
      noteText={{}}
      onClose={onClose}
    />
  );
  const paragraph = screen.getByText('无孤行控制').closest('p') as HTMLParagraphElement;
  expect(paragraph.style.orphans).toBe('1');
  expect(paragraph.style.widows).toBe('1');
});

it('paints the document page background behind each printed page', () => {
  render(
    <OfficeWordPrintPreview
      blocks={blocks}
      background="#FFF3CC"
      noteNumber={{}}
      noteText={{}}
      onClose={() => {}}
    />
  );
  const papers = screen.getByRole('dialog', { name: '打印预览' }).querySelectorAll('article');
  expect(papers).toHaveLength(2);
  for (const paper of papers)
    expect((paper as HTMLElement).style.background).toBe('rgb(255, 243, 204)');
});

it('draws a header rule line when the story paragraph sets a bottom border', () => {
  const onClose = vi.fn();
  const pageStories = [
    {
      header: [{ runs: [{ text: '带下线的页眉' }], rule: true }, { runs: [{ text: '普通页眉' }] }]
    }
  ];
  render(
    <OfficeWordPrintPreview
      blocks={[blocks[0]!]}
      layout={{ pageSize: 'A4', orientation: 'portrait', widthPt: 595, heightPt: 842 } as never}
      pageStories={pageStories as never}
      noteNumber={{}}
      noteText={{}}
      onClose={onClose}
    />
  );
  const header = document.querySelector('.office-word-present-story.is-header') as HTMLElement;
  const paragraphs = header.querySelectorAll('p');
  // Only the ruled paragraph draws its bottom line, matching the snapshot.
  expect((paragraphs[0] as HTMLParagraphElement).style.borderBottom).toBe('1px solid');
  expect((paragraphs[1] as HTMLParagraphElement).style.borderBottom).toBe('');
});

it('drops the space before a contextual-spacing paragraph that follows another block', () => {
  const onClose = vi.fn();
  render(
    <OfficeWordPrintPreview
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
      noteNumber={{}}
      noteText={{}}
      onClose={onClose}
    />
  );
  const first = screen.getByText('第一段').closest('p') as HTMLParagraphElement;
  const second = screen.getByText('第二段').closest('p') as HTMLParagraphElement;
  // The page's first paragraph keeps its stored space-before.
  expect(first.style.marginTop).toBe('12pt');
  // The next same-style paragraph drops it so the run reads as one block.
  expect(second.style.marginTop).toBe('0px');
});

it('breaks a Latin word mid-word only when the paragraph sets wordWrap', () => {
  const onClose = vi.fn();
  render(
    <OfficeWordPrintPreview
      blocks={[
        {
          blockId: 'p1',
          type: 'paragraph',
          text: 'Supercalifragilistic',
          format: { wordWrap: true },
          runs: [{ text: 'Supercalifragilistic' }]
        }
      ]}
      noteNumber={{}}
      noteText={{}}
      onClose={onClose}
    />
  );
  const wrapped = screen.getByText('Supercalifragilistic').closest('p') as HTMLParagraphElement;
  expect(wrapped.style.overflowWrap).toBe('anywhere');
});
