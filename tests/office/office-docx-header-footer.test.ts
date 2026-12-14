import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';
import { DocxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/docx-format.js';
import { OoxmlPackage } from '../../packages/plugins/src/modules/office/service/src/ooxml-package.js';

const engine = new DocxFormatEngine();
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const blank = () => engine.create('页眉页脚', 'blank').document;

type Header = { kind: string; type: string; text: string };
const templateHeaders = (content: Uint8Array) =>
  (engine.inspect(content).metadata.templateProfile as { headers: Header[] }).headers;

describe('insertHeaderFooter', () => {
  it.each(['header', 'footer'] as const)('writes and registers a default %s story', (target) => {
    const result = engine.apply(blank(), [
      { type: 'insertHeaderFooter', target, text: '机密文件' }
    ]).document;
    const archive = new OoxmlPackage(result);
    const part = `word/${target}1.xml`;
    const story = decode(archive.part(part));
    expect(story.startsWith('<?xml')).toBe(true);
    expect(story).toContain(`<w:${target === 'header' ? 'hdr' : 'ftr'} xmlns:w=`);
    expect(story).toContain('<w:jc w:val="center"/>');
    expect(story).toContain('>机密文件</w:t>');
    expect(decode(archive.part('[Content_Types].xml'))).toContain(
      `<Override PartName="/${part}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${target}+xml"/>`
    );
    expect(decode(archive.part('word/_rels/document.xml.rels'))).toContain(
      `Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${target}"`
    );
    const document = decode(archive.part('word/document.xml'));
    const sectPr = document.slice(document.indexOf('<w:sectPr'));
    expect(sectPr.indexOf(`${target}Reference`)).toBeGreaterThan(-1);
    expect(sectPr.indexOf(`${target}Reference`)).toBeLessThan(sectPr.indexOf('pgSz'));
    expect(templateHeaders(result)).toContainEqual({
      kind: target,
      type: 'default',
      text: '机密文件',
      align: 'center'
    });
    expect(engine.inspect(result).metadata['pageStories']).toEqual([
      { [target]: [{ align: 'center', runs: [{ text: '机密文件' }] }] }
    ]);
  });

  it('appends a new line to an existing story and keeps other parts intact', () => {
    const inserted = engine.apply(blank(), [
      { type: 'insertHeaderFooter', target: 'header', text: '第一行' }
    ]).document;
    const before = new OoxmlPackage(inserted);
    const twice = engine.apply(inserted, [
      { type: 'insertHeaderFooter', target: 'header', text: '第二行' }
    ]).document;
    const after = new OoxmlPackage(twice);
    expect(decode(after.part('word/header1.xml'))).toContain('>第一行</w:t>');
    expect(decode(after.part('word/header1.xml'))).toContain('>第二行</w:t>');
    expect(after.names()).toEqual(before.names());
    for (const name of before.names())
      if (name !== 'word/header1.xml') expect(after.part(name)).toEqual(before.part(name));
    expect(engine.inspect(twice).metadata['pageStories']).toEqual([
      {
        header: [
          { align: 'center', runs: [{ text: '第一行' }] },
          { align: 'center', runs: [{ text: '第二行' }] }
        ]
      }
    ]);
  });

  it('escapes markup in the text', () => {
    const result = engine.apply(blank(), [
      { type: 'insertHeaderFooter', target: 'footer', text: 'A & B <C>' }
    ]).document;
    const footer = decode(new OoxmlPackage(result).part('word/footer1.xml'));
    expect(footer).toContain('A &amp; B &lt;C&gt;');
    expect(footer).not.toContain('<C>');
  });

  it('adds a header and a footer without colliding on part names or ids', () => {
    const both = engine.apply(blank(), [
      { type: 'insertHeaderFooter', target: 'header', text: '页眉文字' },
      { type: 'insertHeaderFooter', target: 'footer', text: '页脚文字' }
    ]).document;
    const archive = new OoxmlPackage(both);
    expect(archive.has('word/header1.xml')).toBe(true);
    expect(archive.has('word/footer1.xml')).toBe(true);
    const rels = decode(archive.part('word/_rels/document.xml.rels'));
    expect(rels).toContain('Id="rIdOfficePageNumber1"');
    expect(rels).toContain('Id="rIdOfficePageNumber2"');
    const document = decode(archive.part('word/document.xml'));
    const sectPr = document.slice(document.indexOf('<w:sectPr'));
    expect(sectPr.indexOf('headerReference')).toBeLessThan(sectPr.indexOf('footerReference'));
  });

  it('coexists with a page number in the same story', () => {
    const result = engine.apply(blank(), [
      { type: 'insertHeaderFooter', target: 'footer', text: '公司名称' },
      { type: 'insertPageNumber', target: 'footer' }
    ]).document;
    const footer = decode(new OoxmlPackage(result).part('word/footer1.xml'));
    expect(footer).toContain('>公司名称</w:t>');
    expect(footer).toContain('> PAGE <');
    expect(engine.inspect(result).metadata['pageStories']).toEqual([
      {
        footer: [
          { align: 'center', runs: [{ text: '公司名称' }] },
          { align: 'center', runs: [{ field: 'page' }] }
        ]
      }
    ]);
  });

  it.each([
    {
      target: 'header',
      command: { type: 'insertHeaderFooter', target: 'header', text: 'Confidential' },
      added: { text: 'Confidential' }
    },
    {
      target: 'footer',
      command: { type: 'insertPageNumber', target: 'footer' },
      added: { field: 'page' }
    }
  ])('preserves the inherited $target when adding content', ({ target, command, added }) => {
    const firstSection = engine.apply(blank(), [
      { type: 'insertHeaderFooter', target, text: 'Annual report' },
      { type: 'insertParagraph', text: 'Second section' }
    ]).document;
    const blocks = engine.inspect(firstSection).metadata['blocks'] as Array<{
      blockId: string;
      text: string;
    }>;
    const twoSections = engine.apply(firstSection, [
      {
        type: 'insertSectionBreak',
        blockId: blocks[0]!.blockId,
        expectedText: blocks[0]!.text,
        breakType: 'nextPage'
      }
    ]).document;
    const documentPart = 'word/document.xml';
    const archive = new OoxmlPackage(twoSections);
    const xml = decode(archive.part(documentPart));
    const lastSection = xml.lastIndexOf('<w:sectPr');
    const linked = archive.replace(
      documentPart,
      new TextEncoder().encode(
        xml.slice(0, lastSection) +
          xml.slice(lastSection).replace(new RegExp(`<w:${target}Reference[^>]*/>`), '')
      )
    );
    const originalStory = { align: 'center', runs: [{ text: 'Annual report' }] };
    expect(engine.inspect(linked).metadata['pageStories']).toEqual([
      { [target]: [originalStory] },
      { [target]: [originalStory] }
    ]);

    const saved = engine.apply(linked, [command]).document;
    const expected = { [target]: [originalStory, { align: 'center', runs: [added] }] };
    expect(engine.inspect(saved).metadata['pageStories']).toEqual([expected, expected]);
    const before = new OoxmlPackage(linked);
    const after = new OoxmlPackage(saved);
    expect(after.names()).toEqual(before.names());
    for (const part of before.names()) {
      if (part !== `word/${target}1.xml`) expect(after.part(part)).toEqual(before.part(part));
    }
  });

  it('reads the first-page header a titlePg section sets', () => {
    // A default header, then rewrite the section to titlePg and add a first-page
    // header reference to the same story part, so the first-page variant is read.
    const inserted = engine.apply(blank(), [
      { type: 'insertHeaderFooter', target: 'header', text: '正文页眉' }
    ]).document;
    const archive = new OoxmlPackage(inserted);
    const document = decode(archive.part('word/document.xml'));
    const defaultRef = /<w:headerReference[^>]*w:type="default"[^>]*\/>/.exec(document)![0];
    const firstRef = defaultRef.replace('w:type="default"', 'w:type="first"');
    const rewritten = document
      .replace(defaultRef, `${defaultRef}${firstRef}`)
      .replace('<w:sectPr', '<w:sectPr><w:titlePg/>');
    const patched = archive.replace('word/document.xml', new TextEncoder().encode(rewritten));
    const stories = engine.inspect(patched).metadata['pageStories'] as Array<
      Record<string, unknown>
    >;
    expect(stories[0]!['header']).toEqual([{ align: 'center', runs: [{ text: '正文页眉' }] }]);
    expect(stories[0]!['firstHeader']).toEqual([{ align: 'center', runs: [{ text: '正文页眉' }] }]);
  });

  it('reads an even-page header only when settings.xml enables evenAndOddHeaders', () => {
    // A default header, then add an even-page reference to the same story part.
    const inserted = engine.apply(blank(), [
      { type: 'insertHeaderFooter', target: 'header', text: '正文页眉' }
    ]).document;
    const archive = new OoxmlPackage(inserted);
    const document = decode(archive.part('word/document.xml'));
    const defaultRef = /<w:headerReference[^>]*w:type="default"[^>]*\/>/.exec(document)![0];
    const evenRef = defaultRef.replace('w:type="default"', 'w:type="even"');
    const rewritten = document.replace(defaultRef, `${defaultRef}${evenRef}`);
    const withEven = archive.replace('word/document.xml', new TextEncoder().encode(rewritten));
    // Without the setting the even reference is ignored.
    expect(
      (engine.inspect(withEven).metadata['pageStories'] as Array<Record<string, unknown>>)[0]![
        'evenHeader'
      ]
    ).toBeUndefined();
    // Turn the flag on in a fresh settings part.
    const settings = new TextEncoder().encode(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
        '<w:evenAndOddHeaders/></w:settings>'
    );
    const withSettings = new OoxmlPackage(withEven).replaceParts({
      'word/settings.xml': settings
    });
    const stories = engine.inspect(withSettings).metadata['pageStories'] as Array<
      Record<string, unknown>
    >;
    expect(stories[0]!['evenHeader']).toEqual([{ align: 'center', runs: [{ text: '正文页眉' }] }]);
  });

  it('rejects an invalid command shape', () => {
    const document = blank();
    for (const command of [
      { type: 'insertHeaderFooter', target: 'current', text: 'x' },
      { type: 'insertHeaderFooter', target: 'header' },
      { type: 'insertHeaderFooter', target: 'header', text: '' },
      { type: 'insertHeaderFooter', target: 'header', text: 'x'.repeat(1025) },
      { type: 'insertHeaderFooter', target: 'header', text: 'x', blockId: 'p1' },
      { type: 'insertHeaderFooter', target: 'header', text: 42 }
    ])
      expect(() => engine.apply(document, [command])).toThrow(/header\/footer text|invalid/i);
  });

  it('exposes a matching JSON schema', () => {
    const schemas = engine.capabilities()['commandSchemas'] as Record<string, object>;
    expect(schemas['insertHeaderFooter']).toBeDefined();
    const validate = new Ajv().compile(schemas['insertHeaderFooter']!);
    expect(validate({ type: 'insertHeaderFooter', target: 'header', text: '页眉' })).toBe(true);
    expect(validate({ type: 'insertHeaderFooter', target: 'footer', text: '页脚' })).toBe(true);
    expect(validate({ type: 'insertHeaderFooter', target: 'header' })).toBe(false);
    expect(validate({ type: 'insertHeaderFooter', target: 'header', text: '' })).toBe(false);
    expect(validate({ type: 'insertHeaderFooter', target: 'current', text: 'x' })).toBe(false);
    expect(
      validate({ type: 'insertHeaderFooter', target: 'header', text: 'x', blockId: 'p1' })
    ).toBe(false);
  });
});
