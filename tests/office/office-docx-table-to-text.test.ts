import { describe, expect, test } from 'vitest';
import { zipFromParts } from '@keeco/office-kernel';
import { DocxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/docx-format.js';
import { OoxmlPackage } from '../../packages/plugins/src/modules/office/service/src/ooxml-package.js';

const bytes = (value: string): Uint8Array => new TextEncoder().encode(value);
const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

function document(body: string): Uint8Array {
  return zipFromParts({
    'word/document.xml': bytes(
      `<w:document xmlns:w="${WORD}" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>`
    )
  });
}

function plainTable(): Uint8Array {
  return document(
    `<w:p w14:paraId="00000001"><w:r><w:t>Intro</w:t></w:r></w:p>` +
      `<w:tbl><w:tblPr><w:tblW w:w="4000" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid>` +
      `<w:tr><w:tc><w:p w14:paraId="00000002"><w:r><w:t>A1</w:t></w:r></w:p></w:tc><w:tc><w:p w14:paraId="00000003"><w:r><w:t>B1</w:t></w:r></w:p></w:tc></w:tr>` +
      `<w:tr><w:tc><w:p w14:paraId="00000004"><w:r><w:t>A2</w:t></w:r></w:p></w:tc><w:tc><w:p w14:paraId="00000005"><w:r><w:t>B2</w:t></w:r></w:p></w:tc></w:tr>` +
      `</w:tbl>`
  );
}

const xml = (documentBytes: Uint8Array) =>
  new TextDecoder().decode(new OoxmlPackage(documentBytes).part('word/document.xml'));

const blockTexts = (metadata: Record<string, unknown>) =>
  (metadata['blocks'] as Array<Record<string, unknown>>)
    .filter((block) => block['type'] === 'paragraph')
    .map((block) => block['text']);

describe('Word table to text', () => {
  test('converts each row to a tab-joined paragraph and removes the table', () => {
    const engine = new DocxFormatEngine();
    const result = engine.apply(plainTable(), [{ type: 'convertTableToText', blockId: 'p2' }]);
    expect(blockTexts(result.metadata)).toEqual(['Intro', 'A1\tB1', 'A2\tB2']);
    expect(xml(result.document)).not.toContain('<w:tbl>');
  });

  test('joins cells with a comma when asked', () => {
    const engine = new DocxFormatEngine();
    const result = engine.apply(plainTable(), [
      { type: 'convertTableToText', blockId: 'p2', separator: 'comma' }
    ]);
    expect(blockTexts(result.metadata)).toEqual(['Intro', 'A1,B1', 'A2,B2']);
  });

  test('puts each cell on its own paragraph with the paragraph separator', () => {
    const engine = new DocxFormatEngine();
    const result = engine.apply(plainTable(), [
      { type: 'convertTableToText', blockId: 'p2', separator: 'paragraph' }
    ]);
    expect(blockTexts(result.metadata)).toEqual(['Intro', 'A1', 'B1', 'A2', 'B2']);
  });

  test('refuses a table with merged cells', () => {
    const engine = new DocxFormatEngine();
    const merged = document(
      `<w:tbl><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid>` +
        `<w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p w14:paraId="00000002"><w:r><w:t>A</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`
    );
    expect(() => engine.apply(merged, [{ type: 'convertTableToText', blockId: 'p2' }])).toThrow(
      /merged cells/
    );
  });

  test('refuses a cell with more than one paragraph', () => {
    const engine = new DocxFormatEngine();
    const multi = document(
      `<w:tbl><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid>` +
        `<w:tr><w:tc><w:p w14:paraId="00000002"><w:r><w:t>A</w:t></w:r></w:p><w:p w14:paraId="00000003"><w:r><w:t>B</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`
    );
    expect(() => engine.apply(multi, [{ type: 'convertTableToText', blockId: 'p2' }])).toThrow(
      /exactly one plain paragraph/
    );
  });

  test('refuses embedded objects inside a text run', () => {
    const engine = new DocxFormatEngine();
    const embedded = document(
      `<w:tbl><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid>` +
        `<w:tr><w:tc><w:p w14:paraId="00000002"><w:r><w:t>A</w:t><w:drawing><wp:inline xmlns:wp="urn:test"/></w:drawing></w:r></w:p></w:tc></w:tr></w:tbl>`
    );
    expect(() => engine.apply(embedded, [{ type: 'convertTableToText', blockId: 'p2' }])).toThrow(
      /exactly one plain paragraph/
    );
  });

  test('refuses a paragraph that is not inside a table', () => {
    const engine = new DocxFormatEngine();
    expect(() =>
      engine.apply(plainTable(), [{ type: 'convertTableToText', blockId: 'p1' }])
    ).toThrow(/inside a Word table/);
  });

  test('validates the command shape', () => {
    const engine = new DocxFormatEngine();
    expect(() => engine.apply(plainTable(), [{ type: 'convertTableToText' }])).toThrow(
      /table-to-text needs blockId/
    );
    expect(() =>
      engine.apply(plainTable(), [
        { type: 'convertTableToText', blockId: 'p2', separator: 'semicolon' }
      ])
    ).toThrow(/table-to-text needs blockId/);
  });
});
