import { expect, it } from 'vitest';
import { DocxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/docx-format.js';

const engine = new DocxFormatEngine();

function firstParagraphId(source: Uint8Array): string {
  const blocks = engine.inspect(source).metadata['blocks'] as {
    blockId: string;
    type: string;
  }[];
  return blocks.find((block) => block.type === 'paragraph')!.blockId;
}

function blockOf(source: Uint8Array, blockId: string) {
  const blocks = engine.inspect(source).metadata['blocks'] as {
    blockId: string;
    pageBreakBefore?: boolean;
    format?: { pageBreakBefore?: boolean };
  }[];
  return blocks.find((block) => block.blockId === blockId)!;
}

it('toggles pageBreakBefore on a paragraph and reads it back', () => {
  const source = engine.create('分页', 'blank').document;
  const blockId = firstParagraphId(source);
  const on = engine.apply(source, [{ type: 'setParagraphStyle', blockId, pageBreakBefore: true }]);
  expect(blockOf(on.document, blockId).pageBreakBefore).toBe(true);
  expect(blockOf(on.document, blockId).format?.pageBreakBefore).toBe(true);

  const off = engine.apply(on.document, [
    { type: 'setParagraphStyle', blockId, pageBreakBefore: false }
  ]);
  expect(blockOf(off.document, blockId).pageBreakBefore).toBeFalsy();
});

it('declares pageBreakBefore in the setParagraphStyle schema', () => {
  const schemas = engine.capabilities()['commandSchemas'] as Record<
    string,
    { properties: Record<string, unknown> }
  >;
  expect(schemas['setParagraphStyle']?.properties).toHaveProperty('pageBreakBefore');
});

it('rejects a non-boolean pageBreakBefore', () => {
  const source = engine.create('校验', 'blank').document;
  const blockId = firstParagraphId(source);
  expect(() =>
    engine.apply(source, [
      { type: 'setParagraphStyle', blockId, pageBreakBefore: 'yes' as unknown as boolean }
    ])
  ).toThrow();
});
