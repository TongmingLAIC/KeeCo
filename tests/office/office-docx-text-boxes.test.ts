import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';
import { DocxFormatEngine } from '../../packages/office/src/docx-format.js';
import { OoxmlPackage } from '../../packages/office/src/ooxml-package.js';

const engine = new DocxFormatEngine();
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const blank = () => engine.create('文本框', 'blank').document;
const documentXml = (content: Uint8Array) =>
  decode(new OoxmlPackage(content).part('word/document.xml'));
const blocks = (content: Uint8Array) =>
  engine.inspect(content).metadata.blocks as Array<Record<string, unknown>>;

describe('insertTextBox', () => {
  it('writes the text into a nested wps:txbxContent story', () => {
    const first = blocks(blank())[0]!;
    const saved = engine.apply(blank(), [
      {
        type: 'insertTextBox',
        afterBlockId: String(first['blockId']),
        widthPt: 144,
        heightPt: 108,
        text: '重点提示'
      }
    ]).document;
    const xml = documentXml(saved);
    expect(xml).toContain('<wps:txbx>');
    expect(xml).toContain('<w:txbxContent>');
    expect(xml).toContain('重点提示');
    expect(xml).toContain('cx="1828800"'); // 144pt * 12700
    const boxBlock = blocks(saved).find((block) => block['textBoxes']);
    expect(boxBlock?.['textBoxes']).toEqual([{ text: '重点提示', widthPt: 144, heightPt: 108 }]);
    // The nested story is not body text, so the object paragraph reads empty.
    expect(boxBlock?.['text']).toBe('');
    expect(boxBlock?.['editable']).toBe(false);
  });

  it('keeps surrounding text paragraphs editable with unchanged offsets', () => {
    const source = engine.apply(blank(), [
      { type: 'insertParagraph', text: '第二段正文' }
    ]).document;
    const before = blocks(source);
    const first = before[0]!;
    const second = before.find((block) => block['text'] === '第二段正文')!;
    const saved = engine.apply(source, [
      {
        type: 'insertTextBox',
        afterBlockId: String(first['blockId']),
        widthPt: 120,
        heightPt: 60,
        text: '旁注'
      }
    ]).document;
    const after = blocks(saved);
    const textBlocks = after.filter(
      (block) => block['type'] === 'paragraph' && !block['textBoxes']
    );
    expect(textBlocks.map((block) => block['text'])).toEqual(['文本框', '第二段正文']);
    expect(textBlocks.every((block) => block['editable'] === true)).toBe(true);
    expect(second['blockId']).toBeDefined();
  });

  it('does not let the nested story paragraphs consume body paragraph ids', () => {
    let doc = blank();
    doc = engine.apply(doc, [{ type: 'insertParagraph', text: '正文A' }]).document;
    const first = blocks(doc)[0]!;
    doc = engine.apply(doc, [
      {
        type: 'insertTextBox',
        afterBlockId: String(first['blockId']),
        widthPt: 100,
        heightPt: 50,
        text: '框一'
      }
    ]).document;
    const boxA = blocks(doc).find((block) => block['textBoxes'])!;
    doc = engine.apply(doc, [
      {
        type: 'insertTextBox',
        afterBlockId: String(boxA['blockId']),
        widthPt: 100,
        heightPt: 50,
        text: '框二'
      }
    ]).document;
    const after = blocks(doc);
    const ids = after.map((block) => String(block['blockId']));
    // Sequential ids stay small: the nested story never triggers the hash
    // fallback that pollutes the paragraph-id counter.
    for (const id of ids) expect(Number(id.slice(1))).toBeLessThan(100);
    expect(new Set(ids).size).toBe(ids.length);
    expect(after.filter((block) => block['textBoxes']).length).toBe(2);
  });

  it('appends before the trailing section when afterBlockId is omitted', () => {
    const saved = engine.apply(blank(), [
      { type: 'insertTextBox', widthPt: 100, heightPt: 50, text: '末尾' }
    ]).document;
    expect(documentXml(saved)).toContain('末尾');
    expect(blocks(saved).some((block) => block['textBoxes'])).toBe(true);
  });

  it('rejects empty text, out-of-range size and a missing anchor', () => {
    const first = String(blocks(blank())[0]!['blockId']);
    expect(() =>
      engine.apply(blank(), [
        { type: 'insertTextBox', afterBlockId: first, widthPt: 10, heightPt: 10, text: '' }
      ])
    ).toThrow();
    expect(() =>
      engine.apply(blank(), [
        { type: 'insertTextBox', afterBlockId: first, widthPt: 0, heightPt: 10, text: 'x' }
      ])
    ).toThrow();
    expect(() =>
      engine.apply(blank(), [
        { type: 'insertTextBox', afterBlockId: 'p999', widthPt: 10, heightPt: 10, text: 'x' }
      ])
    ).toThrow();
  });

  it('validates the insertTextBox command schema', () => {
    const schema = (engine.capabilities()['commandSchemas'] as Record<string, object>)
      .insertTextBox;
    expect(schema).toBeDefined();
    const validate = new Ajv({ strict: false }).compile(schema!);
    expect(validate({ type: 'insertTextBox', widthPt: 72, heightPt: 72, text: 'x' })).toBe(true);
    expect(validate({ type: 'insertTextBox', widthPt: 72, heightPt: 72, text: '' })).toBe(false);
  });
});
