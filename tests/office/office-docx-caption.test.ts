import { expect, it } from 'vitest';
import { DocxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/docx-format.js';
import { OoxmlPackage } from '../../packages/plugins/src/modules/office/service/src/ooxml-package.js';

const engine = new DocxFormatEngine();
const documentXml = (content: Uint8Array) =>
  new TextDecoder().decode(new OoxmlPackage(content).part('word/document.xml'));
type Block = { blockId: string; type?: string; text: string; style?: string; editable: boolean };

it('inserts a Caption-styled paragraph that counts up per label', () => {
  const base = engine.apply(engine.create('题注', 'blank').document, [
    { type: 'insertParagraph', text: '正文' }
  ]);
  const anchor = (engine.inspect(base.document).metadata.blocks as Block[]).find(
    (block) => block.text === '正文'
  )!;
  const first = engine.apply(base.document, [
    { type: 'insertCaption', afterBlockId: anchor.blockId, label: '图', text: '流程示意' }
  ]);
  const firstBlocks = engine.inspect(first.document).metadata.blocks as Block[];
  const caption = firstBlocks.find((block) => block.text.startsWith('图 '))!;
  expect(caption.text).toBe('图 1 流程示意');
  expect(caption.style).toBe('Caption');
  expect(caption.editable).toBe(true);
  expect(documentXml(first.document)).toContain('w:val="Caption"');

  const second = engine.apply(first.document, [
    { type: 'insertCaption', afterBlockId: caption.blockId, label: '图', text: '第二张' }
  ]);
  const texts = (engine.inspect(second.document).metadata.blocks as Block[]).map(
    (block) => block.text
  );
  expect(texts).toContain('图 1 流程示意');
  expect(texts).toContain('图 2 第二张');
});

it('keeps separate counters per label and appends without an anchor', () => {
  const result = engine.apply(engine.create('题注', 'blank').document, [
    { type: 'insertCaption', label: '图', text: 'A' },
    { type: 'insertCaption', label: '表', text: 'B' },
    { type: 'insertCaption', label: '图', text: 'C' }
  ]);
  // The blank template opens with a title paragraph; captions append after it.
  const texts = (engine.inspect(result.document).metadata.blocks as Block[])
    .filter((block) => block.style === 'Caption')
    .map((block) => block.text);
  expect(texts).toEqual(['图 1 A', '表 1 B', '图 2 C']);
});

it('does not count a body paragraph that merely opens with the label', () => {
  // "图 书馆…" is body text, not a caption, so the first real caption is 图 1.
  const base = engine.apply(engine.create('题注', 'blank').document, [
    { type: 'insertParagraph', text: '图 书馆开放时间' }
  ]).document;
  const anchor = (engine.inspect(base).metadata.blocks as Block[]).find(
    (block) => block.text === '图 书馆开放时间'
  )!;
  const result = engine.apply(base, [
    { type: 'insertCaption', afterBlockId: anchor.blockId, label: '图', text: '第一张' }
  ]).document;
  const captions = (engine.inspect(result).metadata.blocks as Block[])
    .filter((block) => block.style === 'Caption')
    .map((block) => block.text);
  expect(captions).toEqual(['图 1 第一张']);
});

it('rejects an empty label and a missing anchor', () => {
  const blank = engine.create('题注', 'blank').document;
  expect(() => engine.apply(blank, [{ type: 'insertCaption', label: '  ', text: '' }])).toThrow();
  expect(() =>
    engine.apply(blank, [{ type: 'insertCaption', afterBlockId: 'p999', label: '图', text: '' }])
  ).toThrow(/p999/);
});
