import { expect, it } from 'vitest';
import { DocxFormatEngine } from '../../packages/office/src/docx-format.js';
import { OoxmlPackage } from '../../packages/office/src/ooxml-package.js';
import { scopesAuthorize } from '../../packages/office/src/review-scope.js';

const engine = new DocxFormatEngine();
const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const source = () =>
  engine.apply(engine.create('标题', 'blank').document, [
    { type: 'insertParagraph', text: '前😀链接后', style: 'Normal' },
    {
      type: 'setRunStyle',
      blockId: 'p2',
      start: 1,
      count: 3,
      bold: true,
      italic: true,
      textColor: '#112233'
    },
    {
      type: 'setHyperlink',
      blockId: 'p2',
      start: 2,
      count: 2,
      expectedText: '链接',
      url: 'https://example.com'
    },
    { type: 'insertParagraph', text: '后续段落' }
  ]).document;
const split = {
  type: 'splitParagraph',
  blockId: 'p2',
  start: 3,
  count: 0,
  expectedText: '前😀链接后',
  pageBreakBefore: true
};
type Block = {
  blockId: string;
  text: string;
  style?: string;
  editable: boolean;
  pageBreakBefore?: boolean;
  runs: { text: string; link?: string; format?: Record<string, unknown> }[];
};
const blocks = (content: Uint8Array) => engine.inspect(content).metadata.blocks as Block[];

it('splits the native paragraph at a scalar caret, preserving links, mixed formatting and following paragraph IDs', () => {
  const original = source(),
    saved = engine.apply(original, [split]).document;
  expect(blocks(saved).map((b) => [b.blockId, b.text, Boolean(b.pageBreakBefore)])).toEqual([
    ['p1', '标题', false],
    ['p2', '前😀链', false],
    ['p4', '接后', true],
    ['p3', '后续段落', false]
  ]);
  expect(blocks(saved)[2]!.runs[0]).toMatchObject({
    text: '接',
    link: 'https://example.com',
    format: { bold: true, italic: true, textColor: '#112233' }
  });
  expect(blocks(saved)[1]!.runs.at(-1)).toMatchObject({ text: '链', link: 'https://example.com' });
  const before = new OoxmlPackage(original),
    after = new OoxmlPackage(saved);
  for (const name of before.names().filter((n) => n !== 'word/document.xml'))
    expect(after.part(name)).toEqual(before.part(name));
  expect(engine.export(saved).document).toEqual(saved);
});

it('replaces only selected text with the boundary and keeps the unselected styled tail', () => {
  const saved = engine.apply(source(), [
    { ...split, start: 1, count: 2, pageBreakBefore: false }
  ]).document;
  expect(blocks(saved).map((b) => b.text)).toEqual(['标题', '前', '接后', '后续段落']);
  expect(blocks(saved)[2]).toMatchObject({
    editable: true,
    runs: [
      {
        text: '接',
        link: 'https://example.com',
        format: { bold: true, italic: true, textColor: '#112233' }
      },
      { text: '后' }
    ]
  });
  expect(blocks(saved)[2]!.pageBreakBefore).not.toBe(true);
});

it.each([0, 5])('preserves the blank page at boundary %s', (start) => {
  const saved = engine.apply(source(), [{ ...split, start }]).document;
  expect(blocks(saved)[1]!.text).toBe(start ? '前😀链接后' : '');
  expect(blocks(saved)[2]).toMatchObject({
    text: start ? '' : '前😀链接后',
    pageBreakBefore: true
  });
});

it('keeps an existing page boundary on the head and permits intentional consecutive blank pages', () => {
  const first = engine.apply(source(), [{ ...split, start: 0 }]).document;
  const second = engine.apply(first, [{ ...split, blockId: 'p4', start: 0 }]).document;
  expect(
    blocks(second)
      .slice(1, 4)
      .map((b) => [b.text, Boolean(b.pageBreakBefore)])
  ).toEqual([
    ['', false],
    ['', true],
    ['前😀链接后', true]
  ]);
  const regular = engine.apply(first, [
    { ...split, blockId: 'p4', pageBreakBefore: false }
  ]).document;
  expect(
    blocks(regular)
      .slice(2, 4)
      .map((b) => Boolean(b.pageBreakBefore))
  ).toEqual([true, false]);
});

it('moves section-ending properties to the tail, preserves bookmarks and assigns unique native paragraph identities', () => {
  const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const original = new OoxmlPackage(source()).replace(
    'word/document.xml',
    encode(
      `<w:document xmlns:w="${W}" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"><w:body><w:p w14:paraId="00000002" w14:textId="00000042" xml:id="original"><w:pPr><w:jc w:val="center"/><w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:pPr><w:bookmarkStart w:id="1" w:name="name"/><w:r><w:t>前😀链接后</w:t></w:r><w:bookmarkEnd w:id="1"/></w:p></w:body></w:document>`
    )
  );
  const saved = engine.apply(original, [split]).document;
  const xml = decode(new OoxmlPackage(saved).part('word/document.xml'));
  expect(xml.match(/xml:id="original"/g)).toHaveLength(1);
  expect(xml.match(/<w:sectPr>/g)).toHaveLength(1);
  expect(xml.indexOf('<w:sectPr>')).toBeGreaterThan(xml.indexOf('w14:paraId="00000003"'));
  expect(xml).toContain('w14:textId="00000003"');
  expect(xml.match(/<w:bookmarkStart/g)).toHaveLength(1);
  expect(xml.match(/<w:bookmarkEnd/g)).toHaveLength(1);
  expect(blocks(saved).map((b) => b.text)).toEqual(['前😀链', '接后']);
});

it('rejects stale text, invalid offsets, grapheme splits and page breaks inside table cells', () => {
  const original = source();
  for (const command of [
    { ...split, expectedText: '过期' },
    { ...split, start: 99 },
    { ...split, start: -1 },
    { ...split, count: -1 }
  ])
    expect(() => engine.apply(original, [command])).toThrow();
  const combined = engine.apply(original, [
    { type: 'setTextBody', blockId: 'p3', text: 'A👨‍👩‍👧‍👦B' }
  ]).document;
  expect(() =>
    engine.apply(combined, [{ ...split, blockId: 'p3', start: 2, expectedText: 'A👨‍👩‍👧‍👦B' }])
  ).toThrow(/grapheme/);
  const table = engine.apply(original, [{ type: 'insertTable', rows: 1, columns: 1 }]).document;
  const cell = blocks(table).find(
    (b) => String((b as unknown as { type: string }).type) === 'cell'
  )!;
  expect(() =>
    engine.apply(table, [{ ...split, blockId: cell.blockId, start: 0, expectedText: '' }])
  ).toThrow(/table/);
});

it('supports empty self-closing paragraphs and the normal style after a completed heading', () => {
  const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const empty = new OoxmlPackage(source()).replace(
    'word/document.xml',
    encode(`<w:document xmlns:w="${W}"><w:body><w:p/></w:body></w:document>`)
  );
  expect(
    blocks(
      engine.apply(empty, [{ ...split, blockId: 'p1', start: 0, expectedText: '' }]).document
    ).map((b) => [b.text, Boolean(b.pageBreakBefore)])
  ).toEqual([
    ['', false],
    ['', true]
  ]);
  const heading = engine.apply(source(), [
    {
      ...split,
      blockId: 'p1',
      start: 2,
      expectedText: '标题',
      pageBreakBefore: false,
      nextStyle: 'Normal'
    }
  ]).document;
  expect(
    blocks(heading)
      .slice(0, 2)
      .map((b) => [b.style, b.text])
  ).toEqual([
    ['Title', '标题'],
    ['Normal', '']
  ]);
});

it('requires full paragraph scope instead of accepting a selected-text grant for a structural split', () => {
  const scope = {
    documentId: 'word',
    format: 'docx' as const,
    version: 1,
    digest: 'a'.repeat(64),
    blockId: 'p2'
  };
  expect(scopesAuthorize([scope], 'word', 'transact', [split])).toBe(true);
  expect(
    scopesAuthorize([{ ...scope, startCharacter: 1, endCharacter: 4 }], 'word', 'transact', [split])
  ).toBe(false);
});
