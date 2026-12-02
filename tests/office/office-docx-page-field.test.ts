import { expect, it } from 'vitest';
import { DocxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/docx-format.js';
import { OoxmlPackage } from '../../packages/plugins/src/modules/office/service/src/ooxml-package.js';

const engine = new DocxFormatEngine();
const documentXml = (content: Uint8Array) =>
  new TextDecoder().decode(new OoxmlPackage(content).part('word/document.xml'));
type Block = { blockId: string; text: string; editable: boolean };

const doc = () =>
  engine.apply(engine.create('页码', 'blank').document, [
    { type: 'insertParagraph', text: '第一段' },
    { type: 'insertParagraph', text: '第二段' }
  ]).document;

const PAGE_RUNS =
  '<w:r><w:fldChar w:fldCharType="begin"/></w:r>' +
  '<w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>' +
  '<w:r><w:fldChar w:fldCharType="end"/></w:r>';

it('inserts a PAGE field at the caret, splitting the run and keeping its rPr', () => {
  const styled = engine.apply(doc(), [{ type: 'setRunStyle', blockId: 'p2', bold: true }]).document;
  const result = engine.apply(styled, [
    { type: 'insertPageField', blockId: 'p2', at: 1, expectedText: '第一段' }
  ]).document;
  const xml = documentXml(result);
  expect(xml).toContain(PAGE_RUNS);
  // The field sits between the two halves of the split run; each half keeps rPr.
  const first = xml.indexOf('<w:t xml:space="preserve">第</w:t>');
  const field = xml.indexOf(PAGE_RUNS);
  const second = xml.indexOf('<w:t xml:space="preserve">一段</w:t>');
  expect(first).toBeGreaterThan(-1);
  expect(field).toBeGreaterThan(first);
  expect(second).toBeGreaterThan(field);
  expect(xml.slice(0, first)).toContain('<w:b w:val="1"/>');
  expect(xml.slice(field, second)).toContain('<w:b w:val="1"/>');
  // The field adds no text: block text and editability are unchanged.
  const blocks = engine.inspect(result).metadata.blocks as Block[];
  expect(blocks.find((b) => b.blockId === 'p2')).toMatchObject({
    text: '第一段',
    editable: true
  });
});

it('defaults the caret to the paragraph end and supports offset 0', () => {
  const end = engine.apply(doc(), [
    { type: 'insertPageField', blockId: 'p2', expectedText: '第一段' }
  ]).document;
  const endXml = documentXml(end);
  expect(endXml.indexOf(PAGE_RUNS)).toBeGreaterThan(
    endXml.indexOf('<w:t xml:space="preserve">第一段</w:t>')
  );
  const start = engine.apply(doc(), [
    { type: 'insertPageField', blockId: 'p3', at: 0, expectedText: '第二段' }
  ]).document;
  const startXml = documentXml(start);
  expect(startXml.indexOf(PAGE_RUNS)).toBeLessThan(
    startXml.indexOf('<w:t xml:space="preserve">第二段</w:t>')
  );
});

it('inserts into an empty paragraph', () => {
  const withEmpty = engine.apply(doc(), [{ type: 'insertParagraph', text: '' }]).document;
  const blocks = engine.inspect(withEmpty).metadata.blocks as Block[];
  const empty = blocks.find((b) => b.text === '')!;
  const result = engine.apply(withEmpty, [
    { type: 'insertPageField', blockId: empty.blockId, expectedText: '' }
  ]).document;
  expect(documentXml(result)).toContain(PAGE_RUNS);
});

it('rejects a stale expectedText or an out-of-range caret', () => {
  expect(() =>
    engine.apply(doc(), [{ type: 'insertPageField', blockId: 'p2', expectedText: '别的文本' }])
  ).toThrow(/expectedText/i);
  expect(() =>
    engine.apply(doc(), [{ type: 'insertPageField', blockId: 'p2', at: 4, expectedText: '第一段' }])
  ).toThrow(/exceeds/i);
});

it('validates the command shape', () => {
  expect(() =>
    engine.apply(doc(), [
      { type: 'insertPageField', blockId: 'p2', expectedText: '第一段', at: -1 }
    ])
  ).toThrow(/caret offset/i);
  expect(() =>
    engine.apply(doc(), [{ type: 'insertPageField', blockId: 'x', expectedText: '第一段' }])
  ).toThrow(/caret offset|blockId/i);
  expect(() => engine.apply(doc(), [{ type: 'insertPageField', blockId: 'p2' }])).toThrow(
    /expectedText|caret offset/i
  );
});

it('the field adds no text, so a following insert can still target the paragraph', () => {
  // The field runs carry no text, so the paragraph text and offsets are
  // unchanged and a second command (here another field) still applies.
  const once = engine.apply(doc(), [
    { type: 'insertPageField', blockId: 'p2', at: 1, expectedText: '第一段' }
  ]).document;
  const twice = engine.apply(once, [
    { type: 'insertPageField', blockId: 'p2', at: 1, expectedText: '第一段' }
  ]).document;
  const count = [...documentXml(twice).matchAll(/fldCharType="begin"/g)].length;
  expect(count).toBe(2);
});
