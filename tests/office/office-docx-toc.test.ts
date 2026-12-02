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
      !/^Heading/i.test(b.style ?? '') && b.runs?.length === 1 && b.runs[0]?.link?.startsWith('#')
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
    {
      type: 'setBookmark',
      blockId: 'p2',
      start: 0,
      count: 3,
      expectedText: '第一章',
      name: 'Intro'
    }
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

it('rebuilds the entries in place after headings change', () => {
  const inserted = engine.apply(headingsDoc(), [{ type: 'insertTableOfContents' }]).document;
  // Add a heading after the TOC and rename nothing: update must pick it up.
  const grown = engine.apply(inserted, [
    { type: 'insertParagraph', text: '第二节', style: 'Heading 2' }
  ]).document;
  const updated = engine.apply(grown, [{ type: 'updateTableOfContents' }]).document;
  const blocks = engine.inspect(updated).metadata.blocks as Block[];
  const entries = blocks.filter((b) => b.runs?.some((run) => run.link?.startsWith('#')));
  expect(entries.map((b) => b.text)).toEqual(['第一章', '第一节', '第二节']);
  // The TOC stays where it was: the entries still sit between the body text
  // and the appended heading, not after it.
  const order = blocks.map((b) => b.text);
  const entryIndexes = blocks
    .map((block, index) => (block.runs?.some((run) => run.link?.startsWith('#')) ? index : -1))
    .filter((index) => index >= 0);
  expect(entryIndexes).toEqual([entryIndexes[0], entryIndexes[0]! + 1, entryIndexes[0]! + 2]);
  const headingIndex = blocks.findIndex(
    (block) => block.text === '第二节' && !block.runs?.some((run) => run.link)
  );
  expect(headingIndex).toBeGreaterThan(entryIndexes.at(-1)!);
  // Exactly one entry paragraph per heading remains (no duplicate stack).
  expect(order.filter((text) => text === '第一章')).toHaveLength(2);
});

it('update is idempotent and reuses heading bookmarks', () => {
  const inserted = engine.apply(headingsDoc(), [{ type: 'insertTableOfContents' }]).document;
  const once = engine.apply(inserted, [{ type: 'updateTableOfContents' }]).document;
  const twice = engine.apply(once, [{ type: 'updateTableOfContents' }]).document;
  const names = (content: Uint8Array) =>
    [...documentXml(content).matchAll(/w:name="([^"]+)"/g)].map((m) => m[1]);
  expect(names(twice)).toEqual(names(once));
  const blocks = engine.inspect(twice).metadata.blocks as Block[];
  expect(
    blocks.filter((b) => b.runs?.some((run) => run.link?.startsWith('#'))).map((b) => b.text)
  ).toEqual(['第一章', '第一节']);
});

it('update drops an entry whose heading was removed', () => {
  const inserted = engine.apply(headingsDoc(), [{ type: 'insertTableOfContents' }]).document;
  const blocks = engine.inspect(inserted).metadata.blocks as Block[];
  const second = blocks.find((b) => b.text === '第一节')!;
  const pruned = engine.apply(inserted, [
    { type: 'deleteParagraph', blockId: second.blockId }
  ]).document;
  const updated = engine.apply(pruned, [{ type: 'updateTableOfContents' }]).document;
  const entries = (engine.inspect(updated).metadata.blocks as Block[]).filter((b) =>
    b.runs?.some((run) => run.link?.startsWith('#'))
  );
  expect(entries.map((b) => b.text)).toEqual(['第一章']);
});

it('rejects an update when no table of contents exists', () => {
  expect(() => engine.apply(headingsDoc(), [{ type: 'updateTableOfContents' }])).toThrow(
    /no table of contents/i
  );
  const plain = engine.apply(engine.create('空白', 'blank').document, [
    { type: 'insertParagraph', text: '只有正文' }
  ]).document;
  expect(() => engine.apply(plain, [{ type: 'updateTableOfContents' }])).toThrow(/no headings/i);
});

it('validates the update command shape', () => {
  const document = engine.apply(headingsDoc(), [{ type: 'insertTableOfContents' }]).document;
  expect(() =>
    engine.apply(document, [{ type: 'updateTableOfContents', afterBlockId: 'p1' }])
  ).toThrow(/only accepts maxLevel/i);
  expect(() => engine.apply(document, [{ type: 'updateTableOfContents', maxLevel: 0 }])).toThrow(
    /invalid/i
  );
  expect(() => engine.apply(document, [{ type: 'insertTableOfContents', maxLevel: 10 }])).toThrow(
    /invalid/i
  );
});

it('limits the entries to the requested heading depth', () => {
  const deep = engine.apply(headingsDoc(), [
    { type: 'insertParagraph', text: '小节一', style: 'Heading 3' }
  ]).document;
  const result = engine.apply(deep, [{ type: 'insertTableOfContents', maxLevel: 2 }]).document;
  const blocks = engine.inspect(result).metadata.blocks as Block[];
  const entries = blocks.filter((b) => b.runs?.some((run) => run.link?.startsWith('#')));
  // Heading 3 (level 3) is deeper than maxLevel 2, so it is not listed.
  expect(entries.map((b) => b.text)).toEqual(['第一章', '第一节']);
});

it('rebuilds the table of contents at a new depth on update', () => {
  const inserted = engine.apply(headingsDoc(), [{ type: 'insertTableOfContents' }]).document;
  const shallower = engine.apply(inserted, [
    { type: 'updateTableOfContents', maxLevel: 1 }
  ]).document;
  const entries = (engine.inspect(shallower).metadata.blocks as Block[]).filter((b) =>
    b.runs?.some((run) => run.link?.startsWith('#'))
  );
  expect(entries.map((b) => b.text)).toEqual(['第一章']);
  // Widening the depth again restores the deeper heading, still one entry each.
  const deeper = engine.apply(shallower, [{ type: 'updateTableOfContents', maxLevel: 2 }]).document;
  expect(
    (engine.inspect(deeper).metadata.blocks as Block[])
      .filter((b) => b.runs?.some((run) => run.link?.startsWith('#')))
      .map((b) => b.text)
  ).toEqual(['第一章', '第一节']);
});

it('marks every entry with its TOC level style so one entry is still recognised', () => {
  const inserted = engine.apply(headingsDoc(), [
    { type: 'insertTableOfContents', maxLevel: 1 }
  ]).document;
  const blocks = engine.inspect(inserted).metadata.blocks as Block[];
  const entries = blocks.filter((b) => /^TOC\d/i.test(b.style ?? ''));
  expect(entries.map((b) => [b.style, b.text])).toEqual([['TOC1', '第一章']]);
  // The single-entry TOC is still detected and updatable.
  const grown = engine.apply(inserted, [
    { type: 'insertParagraph', text: '第二节', style: 'Heading 1' }
  ]).document;
  const updated = engine.apply(grown, [{ type: 'updateTableOfContents', maxLevel: 1 }]).document;
  expect(
    (engine.inspect(updated).metadata.blocks as Block[])
      .filter((b) => /^TOC\d/i.test(b.style ?? ''))
      .map((b) => b.text)
  ).toEqual(['第一章', '第二节']);
});

it('adds TOC styles to a themed template with a closed style map', () => {
  const themed = engine.create('主题文档', 'briefing').document;
  const withHeading = engine.apply(themed, [
    { type: 'insertParagraph', text: '主题章', style: 'Heading 1' }
  ]).document;
  const result = engine.apply(withHeading, [
    { type: 'insertTableOfContents', maxLevel: 1 }
  ]).document;
  const entries = (engine.inspect(result).metadata.blocks as Block[]).filter((b) =>
    /^TOC\d/i.test(b.style ?? '')
  );
  expect(entries.map((b) => b.text)).toEqual(['主题章']);
});
