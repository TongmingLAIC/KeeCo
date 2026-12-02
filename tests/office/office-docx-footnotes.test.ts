import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';
import { zipFromParts } from '@keeco/office-kernel';
import { DocxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/docx-format.js';
import { OoxmlPackage } from '../../packages/plugins/src/modules/office/service/src/ooxml-package.js';

const engine = new DocxFormatEngine();
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

type Block = { blockId: string; type: string; text: string; editable: boolean; runs?: unknown[] };

/** A blank document with one known paragraph at p2 and the document part decoded. */
const withParagraph = (text: string) =>
  engine.apply(engine.create('脚注', 'blank').document, [{ type: 'insertParagraph', text }])
    .document;

const blocksOf = (content: Uint8Array) => engine.inspect(content).metadata.blocks as Block[];

const notesOf = (content: Uint8Array) =>
  engine.inspect(content).metadata.notes as Array<{
    id: number;
    kind: 'footnote' | 'endnote';
    text: string;
  }>;

describe('insertFootnote / insertEndnote', () => {
  it('creates footnotes.xml with separators and a registered part', () => {
    const result = engine.apply(withParagraph('正文'), [
      { type: 'insertFootnote', blockId: 'p2', at: 0, text: '见附录' }
    ]).document;
    const archive = new OoxmlPackage(result);
    expect(archive.has('word/footnotes.xml')).toBe(true);
    const part = decode(archive.part('word/footnotes.xml'));
    expect(part).toContain('<w:footnote w:type="separator" w:id="-1">');
    expect(part).toContain('<w:footnote w:type="continuationSeparator" w:id="0">');
    expect(part).toContain('<w:footnote w:id="1">');
    expect(part).toContain('>见附录</w:t>');
    expect(decode(archive.part('[Content_Types].xml'))).toContain(
      `<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>`
    );
    expect(decode(archive.part('word/_rels/document.xml.rels'))).toContain(
      'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes"'
    );
    const document = decode(archive.part('word/document.xml'));
    expect(document).toContain('<w:footnoteReference w:id="1"/>');
  });

  it('reports the note and a note-bearing run, keeping the paragraph editable', () => {
    const result = engine.apply(withParagraph('正文'), [
      { type: 'insertFootnote', blockId: 'p2', at: 0, text: '见附录' }
    ]).document;
    expect(notesOf(result)).toEqual([{ id: 1, kind: 'footnote', text: '见附录' }]);
    const paragraph = blocksOf(result).find((block) => block.blockId === 'p2')!;
    expect(paragraph.editable).toBe(true);
    expect(paragraph.runs).toContainEqual(
      expect.objectContaining({ text: '', note: { kind: 'footnote', id: 1 } })
    );
  });

  it('gives each new footnote the next id without collision', () => {
    const once = engine.apply(withParagraph('正文'), [
      { type: 'insertFootnote', blockId: 'p2', at: 0, text: '第一' }
    ]).document;
    const twice = engine.apply(once, [
      { type: 'insertFootnote', blockId: 'p2', at: 0, text: '第二' }
    ]).document;
    expect(notesOf(twice)).toEqual([
      { id: 1, kind: 'footnote', text: '第一' },
      { id: 2, kind: 'footnote', text: '第二' }
    ]);
    const document = decode(new OoxmlPackage(twice).part('word/document.xml'));
    expect(document).toContain('<w:footnoteReference w:id="1"/>');
    expect(document).toContain('<w:footnoteReference w:id="2"/>');
  });

  it('places the reference at the requested offset inside the text', () => {
    const result = engine.apply(withParagraph('甲乙'), [
      { type: 'insertFootnote', blockId: 'p2', at: 1, text: '注' }
    ]).document;
    const document = decode(new OoxmlPackage(result).part('word/document.xml'));
    const refAt = document.indexOf('<w:footnoteReference w:id="1"/>');
    expect(refAt).toBeGreaterThan(-1);
    // The first character sits before the reference; the second after it.
    expect(document.indexOf('>甲<')).toBeLessThan(refAt);
    expect(document.lastIndexOf('>乙<')).toBeGreaterThan(refAt);
  });

  it('writes endnotes.xml for insertEndnote', () => {
    const result = engine.apply(withParagraph('正文'), [
      { type: 'insertEndnote', blockId: 'p2', at: 0, text: '尾注文字' }
    ]).document;
    const archive = new OoxmlPackage(result);
    expect(archive.has('word/endnotes.xml')).toBe(true);
    expect(decode(archive.part('word/endnotes.xml'))).toContain('>尾注文字</w:t>');
    expect(decode(archive.part('word/document.xml'))).toContain('<w:endnoteReference w:id="1"/>');
    expect(notesOf(result)).toEqual([{ id: 1, kind: 'endnote', text: '尾注文字' }]);
  });

  it('rejects an invalid note command', () => {
    const document = withParagraph('正文');
    for (const command of [
      { type: 'insertFootnote', blockId: 'x', text: 'a' },
      { type: 'insertFootnote', blockId: 'p2', text: '' },
      { type: 'insertFootnote', blockId: 'p2', at: -1, text: 'a' },
      { type: 'insertFootnote', blockId: 'p2', text: 'a', extra: true }
    ])
      expect(() => engine.apply(document, [command as never])).toThrow(/note|invalid|characters/i);
  });

  it('writes the reference run with the document prefix, not a hard-coded w:', () => {
    // A document authored with a non-"w" Word namespace must get a reference
    // run in that same prefix, or Word reports a corrupt document.
    const w = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
    const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const pkgRel = 'http://schemas.openxmlformats.org/package/2006/relationships';
    const ct = 'http://schemas.openxmlformats.org/package/2006/content-types';
    const bytes = (value: string) => new TextEncoder().encode(value);
    const document = zipFromParts({
      '[Content_Types].xml': bytes(
        `<Types xmlns="${ct}"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`
      ),
      'word/document.xml': bytes(
        `<w0:document xmlns:w0="${w}" xmlns:r="${rel}"><w0:body><w0:p><w0:r><w0:t>正文</w0:t></w0:r></w0:p></w0:body></w0:document>`
      ),
      'word/_rels/document.xml.rels': bytes(`<Relationships xmlns="${pkgRel}"/>`)
    });
    const block = (engine.inspect(document).metadata.blocks as Block[]).find(
      (item) => item.text === '正文'
    )!;
    const result = engine.apply(document, [
      { type: 'insertFootnote', blockId: block.blockId, at: 0, text: '注' }
    ]).document;
    const xml = decode(new OoxmlPackage(result).part('word/document.xml'));
    // The reference run follows the document's w0: prefix.
    expect(xml).toContain('<w0:footnoteReference w0:id="1"/>');
    expect(xml).not.toContain('<w:footnoteReference');
    // The note part itself is always written with the w: prefix.
    expect(decode(new OoxmlPackage(result).part('word/footnotes.xml'))).toContain(
      '<w:footnote w:id="1">'
    );
  });

  it('exposes a matching JSON schema', () => {
    const schemas = engine.capabilities()['commandSchemas'] as Record<string, object>;
    for (const type of ['insertFootnote', 'insertEndnote'] as const) {
      expect(schemas[type]).toBeDefined();
      const validate = new Ajv().compile(schemas[type]!);
      expect(validate({ type, blockId: 'p2', text: '注' })).toBe(true);
      expect(validate({ type, blockId: 'p2', at: 1, text: '注' })).toBe(true);
      expect(validate({ type, blockId: 'p2' })).toBe(false);
      expect(validate({ type, blockId: 'p2', text: '' })).toBe(false);
      expect(validate({ type, blockId: 'p2', at: -1, text: '注' })).toBe(false);
    }
  });
});
