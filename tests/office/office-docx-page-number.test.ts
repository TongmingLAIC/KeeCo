import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';
import { DocxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/docx-format.js';
import { OoxmlPackage } from '../../packages/plugins/src/modules/office/service/src/ooxml-package.js';

const engine = new DocxFormatEngine();
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const blank = () => engine.create('页码', 'blank').document;

type Header = { kind: string; type: string; text: string };
const templateHeaders = (content: Uint8Array) =>
  (engine.inspect(content).metadata.templateProfile as { headers: Header[] }).headers;

describe('insertPageNumber', () => {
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

  it('refuses to overwrite an existing footer that lacks a page field', () => {
    // Replace the generated PAGE footer with ordinary text, then re-run: the
    // engine must preserve the user's footer rather than clobber it.
    const inserted = engine.apply(blank(), [
      { type: 'insertPageNumber', target: 'footer' }
    ]).document;
    const custom = new TextEncoder().encode(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
        `<w:p><w:r><w:t>机密文件</w:t></w:r></w:p></w:ftr>`
    );
    const withCustomFooter = new OoxmlPackage(inserted).replace('word/footer1.xml', custom);
    expect(() =>
      engine.apply(withCustomFooter, [{ type: 'insertPageNumber', target: 'footer' }])
    ).toThrow(/页脚/);
    expect(decode(new OoxmlPackage(withCustomFooter).part('word/footer1.xml'))).toBe(
      decode(custom)
    );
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
