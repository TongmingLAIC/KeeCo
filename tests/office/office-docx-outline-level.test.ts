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

function outlineOf(source: Uint8Array, blockId: string): number | undefined {
  const blocks = engine.inspect(source).metadata['blocks'] as {
    blockId: string;
    outlineLevel?: number;
  }[];
  return blocks.find((block) => block.blockId === blockId)?.outlineLevel;
}

it('writes a paragraph outline level and reads it back', () => {
  const source = engine.create('大纲', 'blank').document;
  const blockId = firstParagraphId(source);
  const result = engine.apply(source, [{ type: 'setParagraphStyle', blockId, outlineLevel: 1 }]);
  expect(outlineOf(result.document, blockId)).toBe(1);

  // Setting level 9 demotes it back to body text.
  const demoted = engine.apply(result.document, [
    { type: 'setParagraphStyle', blockId, outlineLevel: 9 }
  ]);
  expect(outlineOf(demoted.document, blockId)).toBe(9);
});

it('declares outlineLevel in the setParagraphStyle schema', () => {
  const schemas = engine.capabilities()['commandSchemas'] as Record<
    string,
    { properties: Record<string, unknown> }
  >;
  expect(schemas['setParagraphStyle']?.properties).toHaveProperty('outlineLevel');
});

it('rejects an outline level outside 0–9 or a non-integer', () => {
  const source = engine.create('校验', 'blank').document;
  const blockId = firstParagraphId(source);
  expect(() =>
    engine.apply(source, [{ type: 'setParagraphStyle', blockId, outlineLevel: 10 }])
  ).toThrow();
  expect(() =>
    engine.apply(source, [{ type: 'setParagraphStyle', blockId, outlineLevel: 1.5 }])
  ).toThrow();
});
