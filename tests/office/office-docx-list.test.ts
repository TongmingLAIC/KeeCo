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
  format?: { numberingId?: string; listLevel?: number };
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

it('restarts numbering at 1 for a new same-format list', () => {
  const doc = engine.apply(engine.create('列表', 'blank').document, [
    { type: 'insertParagraph', text: '甲' },
    { type: 'insertParagraph', text: '乙' },
    { type: 'insertParagraph', text: '丙' }
  ]);
  const blocks = engine.inspect(doc.document).metadata.blocks as Block[];
  const id = (text: string) => blocks.find((block) => block.text === text)!.blockId;
  // First list: 甲 1., 乙 2. Then 丙 starts a fresh list.
  const listed = engine.apply(doc.document, [
    { type: 'setParagraphList', blockId: id('甲'), format: 'decimal' },
    { type: 'setParagraphList', blockId: id('乙'), format: 'decimal' },
    { type: 'setParagraphList', blockId: id('丙'), format: 'decimal', restart: true }
  ]);
  const result = engine.inspect(listed.document).metadata.blocks as Block[];
  expect(result.find((block) => block.text === '甲')!.list?.label).toBe('1.');
  expect(result.find((block) => block.text === '乙')!.list?.label).toBe('2.');
  expect(result.find((block) => block.text === '丙')!.list?.label).toBe('1.');
  // Restart adds a second w:num but reuses the one abstractNum.
  const numbering = partText(listed.document, 'word/numbering.xml');
  expect(numbering.match(/<w:num /g)?.length).toBe(2);
  expect(numbering.match(/<w:abstractNum /g)?.length).toBe(1);
});

it('rejects a non-boolean restart and ignores restart for none', () => {
  const doc = engine.create('列表', 'blank').document;
  const blockId = (engine.inspect(doc).metadata.blocks as Block[])[0]!.blockId;
  expect(() =>
    engine.apply(doc, [
      { type: 'setParagraphList', blockId, format: 'decimal', restart: 'yes' as never }
    ])
  ).toThrow();
  const cleared = engine.apply(doc, [
    { type: 'setParagraphList', blockId, format: 'none', restart: true }
  ]);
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

it('exposes a paragraph direct list level and numbering id so the editor can step depth', () => {
  const created = engine.apply(engine.create('级别', 'blank').document, [
    { type: 'insertParagraph', text: '项' }
  ]);
  const block = (engine.inspect(created.document).metadata.blocks as Block[]).find(
    (item) => item.text === '项'
  )!;
  const leveled = engine.apply(created.document, [
    { type: 'setParagraphList', blockId: block.blockId, format: 'decimal', level: 2 }
  ]);
  const listed = (engine.inspect(leveled.document).metadata.blocks as Block[]).find(
    (item) => item.blockId === block.blockId
  )!;
  expect(listed.format?.listLevel).toBe(2);
  expect(listed.format?.numberingId).toBeDefined();
  const numbering = engine.inspect(leveled.document).metadata.numbering as Array<{
    numId: string;
    levels: Array<{ level: number; format: string }>;
  }>;
  const definition = numbering.find((entry) => entry.numId === listed.format!.numberingId);
  expect(definition?.levels.find((level) => level.level === 2)?.format).toBe('decimal');
});

it('writes a decimalZero lvlText whose markers render as 01. 02. 03.', () => {
  const doc = engine.apply(engine.create('补零', 'blank').document, [
    { type: 'insertParagraph', text: '甲' },
    { type: 'insertParagraph', text: '乙' },
    { type: 'insertParagraph', text: '丙' }
  ]);
  const blocks = engine.inspect(doc.document).metadata.blocks as Block[];
  const id = (text: string) => blocks.find((block) => block.text === text)!.blockId;

  const listed = engine.apply(doc.document, [
    { type: 'setParagraphList', blockId: id('甲'), format: 'decimalZero' },
    { type: 'setParagraphList', blockId: id('乙'), format: 'decimalZero' },
    { type: 'setParagraphList', blockId: id('丙'), format: 'decimalZero' }
  ]);
  const result = engine.inspect(listed.document).metadata.blocks as Block[];
  const label = (text: string) => result.find((block) => block.text === text)!.list?.label;
  expect(label('甲')).toBe('01.');
  expect(label('乙')).toBe('02.');
  expect(label('丙')).toBe('03.');

  // OOXML accepts only %1-%9 as level placeholders and leaves the zero padding
  // to w:numFmt, so a "%01." lvlText is a literal in Word and in our renderer.
  const numbering = partText(listed.document, 'word/numbering.xml');
  expect(numbering).toContain('<w:numFmt w:val="decimalZero"/>');
  expect(numbering).toContain('<w:lvlText w:val="%1."/>');
  expect(numbering).not.toContain('%0');
});

it('pads a nested decimalZero level through its level placeholder', () => {
  const doc = engine.apply(engine.create('补零嵌套', 'blank').document, [
    { type: 'insertParagraph', text: '甲' },
    { type: 'insertParagraph', text: '乙' }
  ]);
  const blocks = engine.inspect(doc.document).metadata.blocks as Block[];
  const id = (text: string) => blocks.find((block) => block.text === text)!.blockId;

  const listed = engine.apply(doc.document, [
    { type: 'setParagraphList', blockId: id('甲'), format: 'decimalZero', level: 1 },
    { type: 'setParagraphList', blockId: id('乙'), format: 'decimalZero', level: 1 }
  ]);
  const result = engine.inspect(listed.document).metadata.blocks as Block[];
  const label = (text: string) => result.find((block) => block.text === text)!.list?.label;
  expect(label('甲')).toBe('01.');
  expect(label('乙')).toBe('02.');

  const numbering = partText(listed.document, 'word/numbering.xml');
  expect(numbering).toContain('<w:lvlText w:val="%2."/>');
  expect(numbering).not.toContain('%0');
});

it('continues the most recently restarted numbered sequence', () => {
  const source = engine.apply(
    engine.create('Restart', 'blank').document,
    ['A', 'B', 'C', 'D'].map((text) => ({ type: 'insertParagraph', text }))
  ).document;
  const blocks = (engine.inspect(source).metadata.blocks as Block[]).filter((block) =>
    ['A', 'B', 'C', 'D'].includes(block.text)
  );
  const saved = engine.apply(
    source,
    blocks.map((block, index) => ({
      type: 'setParagraphList',
      blockId: block.blockId,
      format: 'decimal',
      ...(index === 2 ? { restart: true } : {})
    }))
  ).document;
  const listed = (engine.inspect(saved).metadata.blocks as Block[]).filter((block) =>
    ['A', 'B', 'C', 'D'].includes(block.text)
  );
  expect(listed.map((block) => block.list?.label)).toEqual(['1.', '2.', '1.', '2.']);
});

it('keeps reading order for paragraphs one batch inserts after the same heading', () => {
  const outline = engine.apply(engine.create('大纲', 'blank').document, [
    { type: 'insertParagraph', text: '第一节', style: 'Heading1' },
    { type: 'insertParagraph', text: '第二节', style: 'Heading1' }
  ]);
  const heading = (engine.inspect(outline.document).metadata.blocks as Block[]).find(
    (block) => block.text === '第一节'
  )!.blockId;
  const filled = engine.apply(outline.document, [
    { type: 'insertParagraph', afterBlockId: heading, text: '甲' },
    { type: 'insertParagraph', afterBlockId: heading, text: '乙' },
    { type: 'insertParagraph', afterBlockId: heading, text: '丙' }
  ]);
  const texts = (engine.inspect(filled.document).metadata.blocks as Block[])
    .map((block) => block.text)
    .filter(Boolean);
  expect(texts.slice(-5)).toEqual(['第一节', '甲', '乙', '丙', '第二节']);
});
