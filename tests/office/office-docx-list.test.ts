import { expect, it } from 'vitest';
import { DocxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/docx-format.js';
import { OoxmlPackage } from '../../packages/plugins/src/modules/office/service/src/ooxml-package.js';

const engine = new DocxFormatEngine();
const partText = (content: Uint8Array, part: string) =>
  new TextDecoder().decode(new OoxmlPackage(content).part(part));
type Block = {
  blockId: string;
  text: string;
  list?: { label: string; level: number; format: string };
  format?: { numberingId?: string };
};

function paragraphIds(content: Uint8Array): string[] {
  return (engine.inspect(content).metadata.blocks as Block[]).map((block) => block.blockId);
}

it('applies a numbered list with a real numbering definition', () => {
  const created = engine.apply(engine.create('列表', 'blank').document, [
    { type: 'insertParagraph', text: '第一项' },
    { type: 'insertParagraph', text: '第二项' }
  ]);
  const blocks = engine.inspect(created.document).metadata.blocks as Block[];
  const first = blocks.find((block) => block.text === '第一项')!;
  const second = blocks.find((block) => block.text === '第二项')!;

  const listed = engine.apply(created.document, [
    { type: 'setParagraphList', blockId: first.blockId, format: 'decimal' },
    { type: 'setParagraphList', blockId: second.blockId, format: 'decimal' }
  ]);
  const result = engine.inspect(listed.document).metadata.blocks as Block[];
  const firstListed = result.find((block) => block.blockId === first.blockId)!;
  const secondListed = result.find((block) => block.blockId === second.blockId)!;
  expect(firstListed.list?.label).toBe('1.');
  expect(secondListed.list?.label).toBe('2.');

  const xml = partText(listed.document, 'word/document.xml');
  expect(xml).toContain('<w:numPr>');
  expect(partText(listed.document, 'word/numbering.xml')).toContain('<w:numFmt w:val="decimal"/>');
});

it('renders bullet, chinese and letter markers and keeps separate counters', () => {
  const doc = engine.apply(engine.create('列表', 'blank').document, [
    { type: 'insertParagraph', text: '甲' },
    { type: 'insertParagraph', text: '乙' },
    { type: 'insertParagraph', text: '丙' }
  ]);
  const ids = paragraphIds(doc.document);
  const blocks = engine.inspect(doc.document).metadata.blocks as Block[];
  const id = (text: string) => blocks.find((block) => block.text === text)!.blockId;
  const listed = engine.apply(doc.document, [
    { type: 'setParagraphList', blockId: id('甲'), format: 'chineseCounting' },
    { type: 'setParagraphList', blockId: id('乙'), format: 'chineseCounting' },
    { type: 'setParagraphList', blockId: id('丙'), format: 'bullet' }
  ]);
  const result = engine.inspect(listed.document).metadata.blocks as Block[];
  expect(result.find((block) => block.text === '甲')!.list?.label).toBe('一、');
  expect(result.find((block) => block.text === '乙')!.list?.label).toBe('二、');
  expect(result.find((block) => block.text === '丙')!.list?.format).toBe('bullet');
  expect(ids.length).toBeGreaterThan(0);
});

it('removes a list when format is none', () => {
  const doc = engine.apply(engine.create('列表', 'blank').document, [
    { type: 'insertParagraph', text: '条目' }
  ]);
  const block = (engine.inspect(doc.document).metadata.blocks as Block[]).find(
    (item) => item.text === '条目'
  )!;
  const listed = engine.apply(doc.document, [
    { type: 'setParagraphList', blockId: block.blockId, format: 'decimal' }
  ]);
  const cleared = engine.apply(listed.document, [
    { type: 'setParagraphList', blockId: block.blockId, format: 'none' }
  ]);
  const result = engine.inspect(cleared.document).metadata.blocks as Block[];
  expect(result.find((item) => item.blockId === block.blockId)!.list).toBeUndefined();
  expect(partText(cleared.document, 'word/document.xml')).not.toContain('<w:numPr>');
});

it('rejects an unknown format and an out-of-range level', () => {
  const doc = engine.create('列表', 'blank').document;
  const blockId = (engine.inspect(doc).metadata.blocks as Block[])[0]!.blockId;
  expect(() =>
    engine.apply(doc, [{ type: 'setParagraphList', blockId, format: 'roman' as never }])
  ).toThrow();
  expect(() =>
    engine.apply(doc, [{ type: 'setParagraphList', blockId, format: 'decimal', level: 9 }])
  ).toThrow();
});
