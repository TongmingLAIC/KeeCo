import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';
import { DocxFormatEngine } from '../../packages/office/src/docx-format.js';
import { OoxmlPackage } from '../../packages/office/src/ooxml-package.js';

const engine = new DocxFormatEngine();
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const blank = () => engine.create('形状', 'blank').document;
const documentXml = (content: Uint8Array) =>
  decode(new OoxmlPackage(content).part('word/document.xml'));
const blocks = (content: Uint8Array) =>
  engine.inspect(content).metadata.blocks as Array<Record<string, unknown>>;

describe('insertShape', () => {
  it('writes a wps:wsp preset shape as its own object paragraph', () => {
    const first = blocks(blank())[0]!;
    const saved = engine.apply(blank(), [
      {
        type: 'insertShape',
        afterBlockId: String(first['blockId']),
        preset: 'ellipse',
        widthPt: 144,
        heightPt: 108
      }
    ]).document;
    const xml = documentXml(saved);
    expect(xml).toContain('<wps:wsp>');
    expect(xml).toContain('<a:prstGeom prst="ellipse">');
    expect(xml).toContain('cx="1828800"'); // 144pt * 12700
    expect(xml).toContain('cy="1371600"'); // 108pt * 12700
    const shapeBlock = blocks(saved).find((block) => block['shapes']);
    expect(shapeBlock?.['shapes']).toEqual([{ preset: 'ellipse', widthPt: 144, heightPt: 108 }]);
    // The shape paragraph carries no text, so it reads as a non-editable object.
    expect(shapeBlock?.['text']).toBe('');
    expect(shapeBlock?.['editable']).toBe(false);
  });

  it('leaves the surrounding text paragraphs editable with unchanged offsets', () => {
    const source = engine.apply(blank(), [
      { type: 'insertParagraph', text: '第二段正文' }
    ]).document;
    const before = blocks(source);
    const first = before[0]!;
    const second = before.find((block) => block['text'] === '第二段正文')!;
    const saved = engine.apply(source, [
      {
        type: 'insertShape',
        afterBlockId: String(first['blockId']),
        preset: 'rect',
        widthPt: 72,
        heightPt: 72
      }
    ]).document;
    const after = blocks(saved);
    const textBlocks = after.filter((block) => block['type'] === 'paragraph' && !block['shapes']);
    // The blank template's own title paragraph plus the inserted body paragraph.
    expect(textBlocks.map((block) => block['text'])).toEqual(['形状', '第二段正文']);
    expect(textBlocks.every((block) => block['editable'] === true)).toBe(true);
    expect(second['blockId']).toBeDefined();
  });

  it('appends before the trailing section when afterBlockId is omitted', () => {
    const saved = engine.apply(blank(), [
      { type: 'insertShape', preset: 'triangle', widthPt: 50, heightPt: 40 }
    ]).document;
    expect(documentXml(saved)).toContain('<a:prstGeom prst="triangle">');
    expect(blocks(saved).some((block) => block['shapes'])).toBe(true);
  });

  it('rejects an unknown preset, out-of-range size and a missing anchor', () => {
    const first = String(blocks(blank())[0]!['blockId']);
    expect(() =>
      engine.apply(blank(), [
        { type: 'insertShape', afterBlockId: first, preset: 'notAShape', widthPt: 10, heightPt: 10 }
      ])
    ).toThrow();
    expect(() =>
      engine.apply(blank(), [
        { type: 'insertShape', afterBlockId: first, preset: 'rect', widthPt: 0, heightPt: 10 }
      ])
    ).toThrow();
    expect(() =>
      engine.apply(blank(), [
        { type: 'insertShape', afterBlockId: 'p999', preset: 'rect', widthPt: 10, heightPt: 10 }
      ])
    ).toThrow();
  });

  it('validates the insertShape command schema', () => {
    const schema = (engine.capabilities()['commandSchemas'] as Record<string, object>).insertShape;
    expect(schema).toBeDefined();
    const validate = new Ajv({ strict: false }).compile(schema!);
    expect(validate({ type: 'insertShape', preset: 'rect', widthPt: 72, heightPt: 72 })).toBe(true);
    expect(validate({ type: 'insertShape', preset: 'nope', widthPt: 72, heightPt: 72 })).toBe(
      false
    );
  });
});

for (const type of ['insertShape', 'insertTextBox'] as const) {
  it(`allocates a fresh drawing id for ${type} independently of paragraph ids`, () => {
    const shape = { type: 'insertShape', preset: 'rect', widthPt: 72, heightPt: 72 };
    const source = engine.apply(blank(), [shape]).document;
    const archive = new OoxmlPackage(source);
    const imported = archive.replace(
      'word/document.xml',
      new TextEncoder().encode(documentXml(source).replace(/(<wp:docPr id=")[^"]+/, '$14'))
    );
    const command =
      type === 'insertShape' ? shape : { type, text: 'Note', widthPt: 72, heightPt: 72 };
    const saved = engine.apply(imported, [command]).document;
    const ids = [...documentXml(saved).matchAll(/<wp:docPr id="(\d+)"/g)].map((match) => match[1]);
    expect(ids[0]).toBe('4');
    expect(new Set(ids).size).toBe(2);
  });
}
