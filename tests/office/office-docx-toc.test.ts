import { expect, it } from 'vitest';
import { DocxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/docx-format.js';
import { OoxmlPackage } from '../../packages/plugins/src/modules/office/service/src/ooxml-package.js';

const engine = new DocxFormatEngine();
const documentXml = (content: Uint8Array) =>
  new TextDecoder().decode(new OoxmlPackage(content).part('word/document.xml'));
type Block = {
  blockId: string;
  type?: string;
  text: string;
  style?: string;
  editable: boolean;
  bookmarks?: { name: string; start: number; end: number }[];
  runs?: { text: string; link?: string }[];
};

/** A document with two headings and a body paragraph between them. */
const headingsDoc = () =>
  engine.apply(engine.create('目录', 'blank').document, [
    { type: 'insertParagraph', text: '第一章', style: 'Heading 1' },
    { type: 'insertParagraph', text: '正文段落' },
    { type: 'insertParagraph', text: '第一节', style: 'Heading 2' }
  ]).document;

it('bookmarks each heading and inserts one hyperlinked entry per heading', () => {
  const result = engine.apply(headingsDoc(), [{ type: 'insertTableOfContents' }]).document;
  const blocks = engine.inspect(result).metadata.blocks as Block[];
  const headings = blocks.filter((b) => b.style === 'Heading1' || b.style === 'Heading2');
  expect(headings.map((b) => b.text)).toEqual(['第一章', '第一节']);
  for (const heading of headings) {
    expect(heading.bookmarks?.[0]?.name).toMatch(/^_Toc_\d+$/);
  }
  // The entries are appended after the last heading, each a #bookmark link.
  const entries = blocks.filter((b) => b.runs?.some((run) => run.link?.startsWith('#')));
  expect(entries.map((b) => b.text)).toEqual(['第一章', '第一节']);
  expect(entries[0]!.runs!.find((run) => run.link)!.link).toBe(
    `#${headings[0]!.bookmarks![0]!.name}`
  );
  const xml = documentXml(result);
  expect(xml).toContain('<w:hyperlink xmlns:wl=');
  expect(xml).toContain('wl:anchor="_Toc_1"');
  // The level-2 entry is indented one character more than the level-1 entry.
  expect(xml).toContain('w:leftChars="0"');
  expect(xml).toContain('w:leftChars="100"');
});

it('refuses a second table of contents instead of appending a duplicate', () => {
  // Entries carry no marker of their own, so a second insert would just stack
  // another full copy that the user cannot remove as a unit.
  const once = engine.apply(headingsDoc(), [{ type: 'insertTableOfContents' }]).document;
  expect(() => engine.apply(once, [{ type: 'insertTableOfContents' }])).toThrow(
    /already has a table of contents/i
  );
});

it('still inserts a table of contents when the body has ordinary internal links', () => {
  // A paragraph whose hyperlink jumps to a bookmark is not a TOC entry, so it
  // must not block the insertion.
  const linked = engine.apply(headingsDoc(), [
    {
      type: 'setBookmark',
      blockId: 'p2',
      start: 0,
      count: 3,
      expectedText: '第一章',
      name: 'Jump'
    },
    {
      type: 'setHyperlink',
      blockId: 'p3',
      start: 0,
      count: 1,
      expectedText: '正',
      url: '#Jump'
    }
  ]).document;
  const result = engine.apply(linked, [{ type: 'insertTableOfContents' }]).document;
  // The first heading reuses the user's own `Jump` bookmark, so match on "an
  // entry" (a non-heading paragraph that is one internal link), not on `_Toc_`.
  const entries = (engine.inspect(result).metadata.blocks as Block[]).filter(
    (b) =>
      !/^Heading/i.test(b.style ?? '') &&
      b.runs?.length === 1 &&
      b.runs[0]?.link?.startsWith('#')
  );
  expect(entries.map((b) => b.text)).toEqual(['第一章', '第一节']);
  expect(entries[0]!.runs![0]!.link).toBe('#Jump');
});

it('rejects a document without headings', () => {
  const plain = engine.apply(engine.create('空白', 'blank').document, [
    { type: 'insertParagraph', text: '只有正文' }
  ]).document;
  expect(() => engine.apply(plain, [{ type: 'insertTableOfContents' }])).toThrow(/no headings/i);
});

it('reuses a heading that already carries a bookmark instead of adding a second', () => {
  const withBookmark = engine.apply(headingsDoc(), [
    { type: 'setBookmark', blockId: 'p2', start: 0, count: 3, expectedText: '第一章', name: 'Intro' }
  ]).document;
  const result = engine.apply(withBookmark, [{ type: 'insertTableOfContents' }]).document;
  const blocks = engine.inspect(result).metadata.blocks as Block[];
  const first = blocks.find((b) => b.text === '第一章' && b.bookmarks?.length);
  expect(first!.bookmarks!.map((bookmark) => bookmark.name)).toEqual(['Intro']);
  const entry = blocks
    .filter((b) => b.runs?.some((run) => run.link?.startsWith('#')))
    .find((b) => b.text === '第一章');
  expect(entry!.runs!.find((run) => run.link)!.link).toBe('#Intro');
});

it('inserts the entries after the requested anchor paragraph', () => {
  const result = engine.apply(headingsDoc(), [
    { type: 'insertTableOfContents', afterBlockId: 'p1' }
  ]).document;
  const blocks = engine.inspect(result).metadata.blocks as Block[];
  const order = blocks.map((b) => b.text);
  const firstEntry = order.indexOf('第一章', 1);
  // The TOC lands immediately after the title paragraph p1, before the body text.
  expect(order.slice(0, 4)).toEqual(['目录', '第一章', '第一节', '第一章']);
  expect(firstEntry).toBe(1);
});

it('inserts the entries at the very start of the body with position start', () => {
  // A document whose first paragraph is a heading has no cover paragraph to
  // anchor after; `position: 'start'` puts the TOC before every body paragraph.
  const result = engine.apply(headingsDoc(), [
    { type: 'insertTableOfContents', position: 'start' }
  ]).document;
  const order = (engine.inspect(result).metadata.blocks as Block[]).map((b) => b.text);
  expect(order.slice(0, 3)).toEqual(['第一章', '第一节', '目录']);
  // Entries still hyperlink to the heading bookmarks.
  expect(documentXml(result)).toContain('wl:anchor="_Toc_1"');
});

it('excludes headings inside table cells, like Word', () => {
  const withTable = engine.apply(headingsDoc(), [
    { type: 'insertTable', rows: 1, columns: 1 }
  ]).document;
  const cell = (engine.inspect(withTable).metadata.blocks as Block[]).find(
    (block) => block.type === 'cell' && block.text === ''
  )!;
  const styled = engine.apply(withTable, [
    { type: 'setTextBody', blockId: cell.blockId, text: '单元格标题' },
    { type: 'setParagraphStyle', blockId: cell.blockId, style: 'Heading 2' }
  ]).document;
  const result = engine.apply(styled, [{ type: 'insertTableOfContents' }]).document;
  const names = [...documentXml(result).matchAll(/w:name="([^"]+)"/g)].map((m) => m[1]);
  // Only the two body headings get bookmarks; the table-cell heading does not.
  expect(names).toEqual(['_Toc_1', '_Toc_2']);
});
