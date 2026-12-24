import { expect, it } from 'vitest';
import { DocxFormatEngine } from '../../packages/office/src/docx-format.js';
import { OoxmlPackage } from '../../packages/office/src/ooxml-package.js';
import { scopesAuthorize } from '../../packages/office/src/review-scope.js';

const engine = new DocxFormatEngine();
const source = () =>
  engine.apply(engine.create('链接', 'blank').document, [
    { type: 'insertParagraph', text: '前😀链接后' },
    { type: 'setRunStyle', blockId: 'p2', start: 1, count: 2, bold: true }
  ]).document;
const link = {
  type: 'setHyperlink',
  blockId: 'p2',
  start: 1,
  count: 3,
  expectedText: '😀链接',
  url: 'https://example.com/path?a=1&b=2'
};
type Block = {
  blockId: string;
  text: string;
  editable: boolean;
  runs: { text: string; link?: string; format: Record<string, unknown> }[];
};
const block = (content: Uint8Array) =>
  (engine.inspect(content).metadata.blocks as Block[]).find((b) => b.blockId === 'p2')!;
const chars = (
  content: Uint8Array
): Array<{ text: string; link: string | undefined; bold?: unknown }> =>
  block(content).runs.flatMap((r) =>
    [...r.text].map((text) => ({ text, link: r.link, ...r.format }))
  );

it('writes native links over Unicode mixed-format runs and reopens without locking the paragraph', () => {
  const original = source(),
    result = engine.apply(original, [link]).document;
  expect(block(result)).toMatchObject({ text: '前😀链接后', editable: true });
  expect(chars(result).map((c) => c.link)).toEqual([
    undefined,
    link.url,
    link.url,
    link.url,
    undefined
  ]);
  expect(chars(result).map((c) => c.bold)).toEqual([undefined, true, true, undefined, undefined]);
  expect(
    new TextDecoder().decode(new OoxmlPackage(result).part('word/_rels/document.xml.rels'))
  ).toContain('a=1&amp;b=2');
  const before = new OoxmlPackage(original),
    after = new OoxmlPackage(result);
  for (const name of before
    .names()
    .filter(
      (n) => !['word/document.xml', 'word/_rels/document.xml.rels', 'word/styles.xml'].includes(n)
    ))
    expect(after.part(name)).toEqual(before.part(name));
  expect(new TextDecoder().decode(after.part('word/styles.xml'))).toContain(
    'w:type="character" w:styleId="Hyperlink"'
  );
  expect(engine.export(result).document).toEqual(result);
});

it('edits linked text and its style without dropping the destination', () => {
  const result = engine.apply(engine.apply(source(), [link]).document, [
    { type: 'replaceTextRange', blockId: 'p2', start: 2, count: 1, text: '新' },
    { type: 'setRunStyle', blockId: 'p2', start: 2, count: 1, italic: true }
  ]).document;
  expect(block(result)).toMatchObject({ text: '前😀新接后', editable: true });
  expect(chars(result)[2]).toMatchObject({ text: '新', link: link.url, bold: true, italic: true });
});

it('changes and removes only the selected part of an existing link', () => {
  const linked = engine.apply(source(), [link]).document;
  const changed = engine.apply(linked, [
    { ...link, start: 2, count: 1, expectedText: '链', url: 'mailto:person@example.com' }
  ]).document;
  expect(chars(changed).map((c) => c.link)).toEqual([
    undefined,
    link.url,
    'mailto:person@example.com',
    link.url,
    undefined
  ]);
  const removed = engine.apply(changed, [
    { ...link, start: 2, count: 1, expectedText: '链', url: null }
  ]).document;
  expect(chars(removed).map((c) => c.link)).toEqual([
    undefined,
    link.url,
    undefined,
    link.url,
    undefined
  ]);
  expect(chars(removed)[2]).toMatchObject({ text: '链', bold: true });
});

it('reuses identical relationships and supports local bookmarks without an external relationship', () => {
  const twice = engine.apply(source(), [
    link,
    { ...link, start: 4, count: 1, expectedText: '后' }
  ]).document;
  const xml = new TextDecoder().decode(
    new OoxmlPackage(twice).part('word/_rels/document.xml.rels')
  );
  expect(xml.match(/TargetMode="External"/g)).toHaveLength(1);
  const anchored = engine.apply(twice, [{ ...link, url: '#Section_1' }]).document;
  expect(chars(anchored)[1]!.link).toBe('#Section_1');
});

it.each([
  'javascript:alert(1)',
  'data:text/html,test',
  'file:///tmp/test',
  'https://user:pass@example.com',
  'https://example.com/\nother',
  'relative/path'
])('rejects unsafe or ambiguous link target %s', (url) => {
  expect(() => engine.apply(source(), [{ ...link, url }])).toThrow();
});

it('rejects stale selected text and grapheme splits before changing native bytes', () => {
  expect(() => engine.apply(source(), [{ ...link, expectedText: '😀错误' }])).toThrow(
    /no longer matches/
  );
  const emoji = engine.apply(source(), [
    { type: 'setTextBody', blockId: 'p2', text: 'A👨‍👩‍👧‍👦B' }
  ]).document;
  expect(() => engine.apply(emoji, [{ ...link, start: 1, count: 1, expectedText: '👨' }])).toThrow(
    /grapheme/
  );
  expect(block(emoji).text).toBe('A👨‍👩‍👧‍👦B');
});

it('keeps selected-text Agent permission bounded for hyperlink commands', () => {
  const scope = {
    documentId: 'word',
    version: 1,
    digest: 'a'.repeat(64),
    format: 'docx' as const,
    blockId: 'p2',
    startCharacter: 1,
    endCharacter: 4
  };
  expect(scopesAuthorize([scope], 'word', 'transact', [link])).toBe(true);
  expect(scopesAuthorize([scope], 'word', 'transact', [{ ...link, start: 0 }])).toBe(false);
  expect(scopesAuthorize([scope], 'word', 'transact', [{ ...link, count: 0 }])).toBe(false);
  expect(
    scopesAuthorize([scope], 'word', 'transact', [
      { type: 'replaceTextRange', blockId: 'p2', start: 1, count: 3, text: '新' },
      { ...link, start: 1, count: 1, expectedText: '新' }
    ])
  ).toBe(true);
  expect(
    scopesAuthorize([scope], 'word', 'transact', [
      { type: 'replaceTextRange', blockId: 'p2', start: 1, count: 3, text: '新' },
      link
    ])
  ).toBe(false);
});

it('preserves namespaces scoped to imported hyperlink wrappers when removing a partial link', () => {
  const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const bytes = (s: string) => new TextEncoder().encode(s);
  const imported = new OoxmlPackage(source()).replaceParts({
    'word/document.xml': bytes(
      `<w:document xmlns:w="${W}" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"><w:body><w:p w14:paraId="00000002"><w:hyperlink xmlns:q="${W}" xmlns:r="${R}" r:id="link"><q:r><q:rPr><q:b/></q:rPr><q:t>前😀后</q:t></q:r></w:hyperlink></w:p></w:body></w:document>`
    ),
    'word/_rels/document.xml.rels': bytes(
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="link" Type="${R}/hyperlink" TargetMode="External" Target="https://example.com"/></Relationships>`
    )
  });
  const removed = engine.apply(imported, [
    { ...link, start: 1, count: 1, expectedText: '😀', url: null }
  ]).document;
  expect(block(removed)).toMatchObject({ text: '前😀后', editable: true });
  expect(chars(removed)).toEqual([
    { text: '前', bold: true, link: 'https://example.com' },
    { text: '😀', bold: true, link: undefined },
    { text: '后', bold: true, link: 'https://example.com' }
  ]);
});

it('never exposes unsafe imported destinations as navigable links', () => {
  const linked = engine.apply(source(), [link]).document;
  const archive = new OoxmlPackage(linked);
  const unsafe = archive.replace(
    'word/_rels/document.xml.rels',
    new TextEncoder().encode(
      new TextDecoder()
        .decode(archive.part('word/_rels/document.xml.rels'))
        .replace('https://example.com/path?a=1&amp;b=2', 'javascript:alert(1)')
    )
  );
  expect(chars(unsafe).every((char) => char.link === undefined)).toBe(true);
  expect(block(unsafe).text).toBe('前😀链接后');
});

it('declares the relationship content type when the imported package has no rels default', () => {
  const archive = new OoxmlPackage(source());
  const text = new TextDecoder()
    .decode(archive.part('[Content_Types].xml'))
    .replace(/<Default Extension="rels"[^>]*\/>/, '');
  const imported = archive.replace('[Content_Types].xml', new TextEncoder().encode(text));
  const linked = engine.apply(imported, [link]).document;
  expect(new TextDecoder().decode(new OoxmlPackage(linked).part('[Content_Types].xml'))).toContain(
    'PartName="/word/_rels/document.xml.rels"'
  );
  expect(chars(linked)[1]!.link).toBe(link.url);
});

it('removes displaced URL relationships only after their last document reference is removed', () => {
  const shared = engine.apply(source(), [
    link,
    { ...link, start: 4, count: 1, expectedText: '后' }
  ]).document;
  const partial = engine.apply(shared, [{ ...link, url: null }]).document;
  const relations = (content: Uint8Array) =>
    new TextDecoder().decode(new OoxmlPackage(content).part('word/_rels/document.xml.rels'));
  expect(relations(partial)).toContain('https://example.com/path');
  const removed = engine.apply(partial, [
    { ...link, start: 4, count: 1, expectedText: '后', url: null }
  ]).document;
  expect(relations(removed)).not.toContain('https://example.com/path');
  expect(block(removed).text).toBe('前😀链接后');
});
