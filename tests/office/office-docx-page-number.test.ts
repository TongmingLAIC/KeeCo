import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';
import { DocxFormatEngine } from '../../packages/office/src/docx-format.js';
import { OoxmlPackage } from '../../packages/office/src/ooxml-package.js';

const engine = new DocxFormatEngine();
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const blank = () => engine.create('页码', 'blank').document;

type Header = { kind: string; type: string; text: string };
const templateHeaders = (content: Uint8Array) =>
  (engine.inspect(content).metadata.templateProfile as { headers: Header[] }).headers;

describe('insertPageNumber', () => {
  it.each(['header', 'footer'] as const)(
    'removes only %s PAGE fields and can set them again',
    (target) => {
      const inserted = engine.apply(blank(), [
        { type: 'insertPageNumber', target: 'header' },
        { type: 'insertPageNumber', target: 'footer' }
      ]).document;
      const part = `word/${target}1.xml`;
      const original = new OoxmlPackage(inserted);
      const xml = decode(original.part(part)).replace(
        /(<w:(?:hdr|ftr)[^>]*>)/,
        '$1<w:p><w:r><w:t>原有文字</w:t></w:r></w:p>'
      );
      const source = original.replace(part, new TextEncoder().encode(xml));
      const removed = engine.apply(source, [{ type: 'removePageNumber', target }]).document;
      const after = new OoxmlPackage(removed);
      expect(decode(after.part(part))).toContain('原有文字');
      expect(decode(after.part(part))).not.toContain('PAGE');
      const before = new OoxmlPackage(source);
      expect(after.names()).toEqual(before.names());
      for (const name of before.names())
        if (name !== part) expect(after.part(name)).toEqual(before.part(name));
      expect(engine.apply(removed, [{ type: 'removePageNumber', target }]).document).toEqual(
        removed
      );
      const reset = engine.apply(removed, [{ type: 'insertPageNumber', target }]).document;
      expect(decode(new OoxmlPackage(reset).part(part))).toBe(xml);
    }
  );

  it.each(['simple', 'complex'])(
    'removes a %s PAGE field inside a mixed paragraph without removing other fields',
    (kind) => {
      const inserted = engine.apply(blank(), [
        { type: 'insertPageNumber', target: 'header' }
      ]).document;
      const field =
        kind === 'simple'
          ? '<w:fldSimple w:instr=" PAGE "><w:r><w:t>7</w:t></w:r></w:fldSimple>'
          : '<w:r><w:t>前缀</w:t><w:fldChar w:fldCharType="begin"/><w:instrText> PA</w:instrText></w:r>' +
            '<w:r><w:instrText>GE </w:instrText><w:fldChar w:fldCharType="separate"/><w:t>7</w:t><w:fldChar w:fldCharType="end"/><w:t>后缀</w:t></w:r>';
      const xml =
        '<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p>' +
        '<w:r><w:t>第</w:t></w:r>' +
        field +
        '<w:r><w:t>页</w:t></w:r>' +
        '<w:fldSimple w:instr=" NUMPAGES "><w:r><w:t>9</w:t></w:r></w:fldSimple></w:p></w:hdr>';
      const source = new OoxmlPackage(inserted).replace(
        'word/header1.xml',
        new TextEncoder().encode(xml)
      );
      const result = engine.apply(source, [
        { type: 'removePageNumber', target: 'header' }
      ]).document;
      const output = decode(new OoxmlPackage(result).part('word/header1.xml'));
      expect(output).toContain('<w:t>第</w:t>');
      expect(output).toContain('<w:t>页</w:t>');
      expect(output).toContain(' NUMPAGES ');
      expect(output).not.toContain('<w:t>7</w:t>');
      if (kind === 'complex') {
        expect(output).toContain('前缀');
        expect(output).toContain('后缀');
        expect(output).not.toContain('fldChar');
      }
      expect(engine.inspect(result).metadata['pageStories']).toBeDefined();
    }
  );

  it('removing an absent page number does not create package parts', () => {
    const source = blank();
    expect(engine.apply(source, [{ type: 'removePageNumber', target: 'header' }]).document).toEqual(
      source
    );
  });

  it('exposes uncached PAGE fields and existing story text for the editor', () => {
    const source = engine.apply(blank(), [{ type: 'insertPageNumber', target: 'header' }]).document;
    const part =
      '<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<w:p><w:r><w:t>原页眉</w:t></w:r></w:p></w:hdr>';
    const custom = new OoxmlPackage(source).replace(
      'word/header1.xml',
      new TextEncoder().encode(part)
    );
    const result = engine.apply(custom, [{ type: 'insertPageNumber', target: 'header' }]).document;
    const metadata = engine.inspect(result).metadata;
    expect(metadata['pageStories']).toEqual([
      { header: [{ runs: [{ text: '原页眉' }] }, { align: 'center', runs: [{ field: 'page' }] }] }
    ]);
    expect((metadata['blocks'] as Array<{ sectionIndex: number }>)[0]?.sectionIndex).toBe(0);
  });

  it('writes a real PAGE field footer and registers it', () => {
    const result = engine.apply(blank(), [{ type: 'insertPageNumber', target: 'footer' }]).document;
    const archive = new OoxmlPackage(result);
    const footer = decode(archive.part('word/footer1.xml'));
    expect(footer).toContain('w:fldCharType="begin"');
    expect(footer).toContain('> PAGE <');
    expect(footer).toContain('w:fldCharType="end"');
    expect(footer).toContain('w:val="center"');
    // Content type and relationship are registered.
    expect(decode(archive.part('[Content_Types].xml'))).toContain(
      '<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>'
    );
    expect(decode(archive.part('word/_rels/document.xml.rels'))).toContain(
      'Id="rIdOfficePageNumber1"'
    );
    // footerReference must precede pgSz to satisfy CT_SectPr ordering.
    const document = decode(archive.part('word/document.xml'));
    expect(document).toContain(
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
    );
    const sectPr = document.slice(document.indexOf('<w:sectPr'));
    expect(sectPr.indexOf('footerReference')).toBeGreaterThan(-1);
    expect(sectPr.indexOf('footerReference')).toBeLessThan(sectPr.indexOf('pgSz'));
    expect(templateHeaders(result)).toContainEqual({
      kind: 'footer',
      type: 'default',
      text: '',
      align: 'center'
    });
  });

  it('is idempotent: a second call changes nothing', () => {
    const once = engine.apply(blank(), [{ type: 'insertPageNumber', target: 'footer' }]).document;
    const twice = engine.apply(once, [{ type: 'insertPageNumber', target: 'footer' }]).document;
    const archive = new OoxmlPackage(twice);
    const document = decode(archive.part('word/document.xml'));
    expect(document.match(/footerReference/g)?.length).toBe(1);
    expect(decode(archive.part('[Content_Types].xml')).match(/footer1\.xml/g)?.length).toBe(1);
    expect([...twice]).toEqual([...once]);
  });

  it('treats a themed footer that already has a PAGE field as a no-op', () => {
    // The shipped `plain` theme's default footer is already a page number.
    const themed = engine.create('主题', 'plain').document;
    const footerBefore = decode(new OoxmlPackage(themed).part('word/footer1.xml'));
    const applied = engine.apply(themed, [{ type: 'insertPageNumber', target: 'footer' }]).document;
    const archive = new OoxmlPackage(applied);
    // No new footer part and no second reference; the shipped bytes are intact.
    expect(archive.names().filter((name) => name.startsWith('word/footer'))).toEqual([
      'word/footer1.xml',
      'word/footer2.xml',
      'word/footer3.xml'
    ]);
    expect(decode(archive.part('word/footer1.xml'))).toBe(footerBefore);
    // No second default reference was added to any section.
    const countReferences = (bytes: Uint8Array) =>
      decode(new OoxmlPackage(bytes).part('word/document.xml')).match(/footerReference/g)?.length;
    expect(countReferences(applied)).toBe(countReferences(themed));
  });

  it.each(['header', 'footer'] as const)(
    'appends a page number without changing existing %s content or other parts',
    (target) => {
      // Replace the generated field with ordinary content, then re-run.
      const inserted = engine.apply(blank(), [{ type: 'insertPageNumber', target }]).document;
      const custom = new TextEncoder().encode(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
          `<w:${target === 'header' ? 'hdr' : 'ftr'} xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
          `<w:p><w:r><w:t>机密文件</w:t></w:r></w:p></w:${target === 'header' ? 'hdr' : 'ftr'}>`
      );
      const part = `word/${target}1.xml`;
      const source = new OoxmlPackage(inserted).replace(part, custom);
      const before = new OoxmlPackage(source);
      const result = engine.apply(source, [{ type: 'insertPageNumber', target }]).document;
      const after = new OoxmlPackage(result);
      expect(decode(after.part(part))).toContain('<w:p><w:r><w:t>机密文件</w:t></w:r></w:p>');
      expect(decode(after.part(part))).toContain('> PAGE <');
      expect(after.names()).toEqual(before.names());
      for (const name of before.names()) {
        if (name !== part) expect(after.part(name)).toEqual(before.part(name));
      }
      expect(engine.apply(result, [{ type: 'insertPageNumber', target }]).document).toEqual(result);
    }
  );

  it.each([
    '<hdr xmlns="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>',
    '<x:hdr xmlns:x="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><x:p><x:r><x:t>原页眉</x:t></x:r></x:p></x:hdr>'
  ])('appends to externally authored header XML: %s', (xml) => {
    const inserted = engine.apply(blank(), [
      { type: 'insertPageNumber', target: 'header' }
    ]).document;
    const source = new OoxmlPackage(inserted).replace(
      'word/header1.xml',
      new TextEncoder().encode(xml)
    );
    const result = engine.apply(source, [{ type: 'insertPageNumber', target: 'header' }]).document;
    const header = decode(new OoxmlPackage(result).part('word/header1.xml'));
    expect(header).toContain('> PAGE <');
    if (xml.includes('原页眉')) expect(header).toContain('<x:t>原页眉</x:t>');
    expect(engine.inspect(result).metadata.templateProfile).toBeDefined();
    expect(engine.apply(result, [{ type: 'insertPageNumber', target: 'header' }]).document).toEqual(
      result
    );
  });

  it('preserves an existing simple PAGE field without inserting a duplicate', () => {
    const inserted = engine.apply(blank(), [
      { type: 'insertPageNumber', target: 'header' }
    ]).document;
    const xml =
      '<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:fldSimple w:instr=" PAGE "><w:r><w:t>1</w:t></w:r></w:fldSimple></w:p></w:hdr>';
    const source = new OoxmlPackage(inserted).replace(
      'word/header1.xml',
      new TextEncoder().encode(xml)
    );
    expect(engine.apply(source, [{ type: 'insertPageNumber', target: 'header' }]).document).toEqual(
      source
    );
    expect(engine.inspect(source).metadata['pageStories']).toEqual([
      { header: [{ runs: [{ field: 'page' }] }] }
    ]);
  });

  it('exposes a matching JSON schema that rejects unsupported targets', () => {
    const schemas = engine.capabilities()['commandSchemas'] as Record<string, object>;
    expect(schemas['insertPageNumber']).toBeDefined();
    const validate = new Ajv().compile(schemas['insertPageNumber']!);
    expect(validate({ type: 'insertPageNumber', target: 'footer' })).toBe(true);
    expect(validate({ type: 'insertPageNumber', target: 'header' })).toBe(true);
    expect(validate({ type: 'insertPageNumber' })).toBe(false);
    expect(validate({ type: 'insertPageNumber', target: 'current' })).toBe(false);
    expect(validate({ type: 'insertPageNumber', target: 'footer', blockId: 'p1' })).toBe(false);
    const remove = new Ajv().compile(schemas['removePageNumber']!);
    expect(remove({ type: 'removePageNumber', target: 'header' })).toBe(true);
    expect(remove({ type: 'removePageNumber', target: 'footer' })).toBe(true);
    expect(remove({ type: 'removePageNumber' })).toBe(false);
    expect(remove({ type: 'removePageNumber', target: 'current' })).toBe(false);
  });

  it('writes a real PAGE field header when target is header', () => {
    const result = engine.apply(blank(), [{ type: 'insertPageNumber', target: 'header' }]).document;
    const archive = new OoxmlPackage(result);
    const header = decode(archive.part('word/header1.xml'));
    expect(header.startsWith('<?xml')).toBe(true);
    expect(header).toContain('<w:hdr xmlns:w=');
    expect(header).toContain('w:fldCharType="begin"');
    expect(header).toContain('> PAGE <');
    expect(decode(archive.part('[Content_Types].xml'))).toContain(
      '<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>'
    );
    expect(decode(archive.part('word/_rels/document.xml.rels'))).toContain(
      'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header"'
    );
    const document = decode(archive.part('word/document.xml'));
    const sectPr = document.slice(document.indexOf('<w:sectPr'));
    expect(sectPr.indexOf('headerReference')).toBeGreaterThan(-1);
    expect(sectPr.indexOf('headerReference')).toBeLessThan(sectPr.indexOf('pgSz'));
    expect(templateHeaders(result)).toContainEqual({
      kind: 'header',
      type: 'default',
      text: '',
      align: 'center'
    });
  });

  it('adds a header and a footer without colliding on part names or ids', () => {
    const both = engine.apply(blank(), [
      { type: 'insertPageNumber', target: 'header' },
      { type: 'insertPageNumber', target: 'footer' }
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
    expect(sectPr.indexOf('footerReference')).toBeLessThan(sectPr.indexOf('pgSz'));
    expect(templateHeaders(both).map((entry) => `${entry.kind}:${entry.type}`)).toEqual([
      'header:default',
      'footer:default'
    ]);
  });

  it('validates the command shape', () => {
    const document = blank();
    for (const command of [
      { type: 'insertPageNumber', target: 'current' },
      { type: 'insertPageNumber', target: 'footer', blockId: 'p1' },
      { type: 'insertPageNumber' }
    ])
      expect(() => engine.apply(document, [command])).toThrow(/page number|invalid/i);
  });

  it('keeps the footer reference after a later setPageLayout', () => {
    const inserted = engine.apply(blank(), [
      { type: 'insertPageNumber', target: 'footer' }
    ]).document;
    const relaid = engine.apply(inserted, [
      { type: 'setPageLayout', pageLayout: { pageSize: 'Letter' } }
    ]).document;
    const document = decode(new OoxmlPackage(relaid).part('word/document.xml'));
    const sectPr = document.slice(document.indexOf('<w:sectPr'));
    expect(sectPr.indexOf('footerReference')).toBeGreaterThan(-1);
    expect(sectPr.indexOf('footerReference')).toBeLessThan(sectPr.indexOf('pgSz'));
    expect(templateHeaders(relaid)).toContainEqual({
      kind: 'footer',
      type: 'default',
      text: '',
      align: 'center'
    });
  });

  it('survives a setPageLayout that runs first', () => {
    const relaid = engine.apply(blank(), [
      { type: 'setPageLayout', pageLayout: { orientation: 'landscape' } }
    ]).document;
    const inserted = engine.apply(relaid, [
      { type: 'insertPageNumber', target: 'footer' }
    ]).document;
    const document = decode(new OoxmlPackage(inserted).part('word/document.xml'));
    const sectPr = document.slice(document.indexOf('<w:sectPr'));
    expect(sectPr.indexOf('footerReference')).toBeLessThan(sectPr.indexOf('pgSz'));
    expect(templateHeaders(inserted)).toContainEqual({
      kind: 'footer',
      type: 'default',
      text: '',
      align: 'center'
    });
  });
});
