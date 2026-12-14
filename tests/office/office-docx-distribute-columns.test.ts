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

const xml = (documentBytes: Uint8Array) =>
  new TextDecoder().decode(new OoxmlPackage(documentBytes).part('word/document.xml'));

const gridWidths = (documentBytes: Uint8Array) =>
  [...xml(documentBytes).matchAll(/<w:gridCol w:w="(\d+)"/g)].map((match) => Number(match[1]));

describe('Word distribute table columns', () => {
  test('gives three uneven columns an equal share of the total width', () => {
    const engine = new DocxFormatEngine();
    const source = document(
      `<w:tbl><w:tblPr><w:tblW w:w="6000" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w:w="1000"/><w:gridCol w:w="2000"/><w:gridCol w:w="3000"/></w:tblGrid>` +
        `<w:tr><w:tc><w:tcPr><w:tcW w:w="1000" w:type="dxa"/></w:tcPr><w:p w14:paraId="00000002"><w:r><w:t>A</w:t></w:r></w:p></w:tc>` +
        `<w:tc><w:tcPr><w:tcW w:w="2000" w:type="dxa"/></w:tcPr><w:p w14:paraId="00000003"><w:r><w:t>B</w:t></w:r></w:p></w:tc>` +
        `<w:tc><w:tcPr><w:tcW w:w="3000" w:type="dxa"/></w:tcPr><w:p w14:paraId="00000004"><w:r><w:t>C</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`
    );
    const result = engine.apply(source, [{ type: 'distributeTableColumns', blockId: 'p2' }]);
    expect(gridWidths(result.document)).toEqual([2000, 2000, 2000]);
    // Each cell's tcW is rewritten to its share too.
    expect(xml(result.document)).not.toContain('w:w="1000"');
    expect((xml(result.document).match(/<w:tcW w:w="2000"/g) ?? []).length).toBe(3);
  });

  test('folds the remainder into the last column so the total is exact', () => {
    const engine = new DocxFormatEngine();
    const source = document(
      `<w:tbl><w:tblGrid><w:gridCol w:w="1000"/><w:gridCol w:w="1000"/><w:gridCol w:w="1000"/></w:tblGrid>` +
        `<w:tr><w:tc><w:p w14:paraId="00000002"><w:r><w:t>A</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`
    );
    const result = engine.apply(source, [{ type: 'distributeTableColumns', blockId: 'p2' }]);
    // 3000 / 3 = 1000 each, exact.
    expect(gridWidths(result.document)).toEqual([1000, 1000, 1000]);
    const remainder = document(
      `<w:tbl><w:tblGrid><w:gridCol w:w="1000"/><w:gridCol w:w="1001"/></w:tblGrid>` +
        `<w:tr><w:tc><w:p w14:paraId="00000002"><w:r><w:t>A</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`
    );
    const folded = engine.apply(remainder, [{ type: 'distributeTableColumns', blockId: 'p2' }]);
    // 2001 / 2 = 1000 each, +1 to the last column.
    expect(gridWidths(folded.document)).toEqual([1000, 1001]);
  });

  test('falls back to tblW when grid widths are missing', () => {
    const engine = new DocxFormatEngine();
    const source = document(
      `<w:tbl><w:tblPr><w:tblW w:w="3000" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol/><w:gridCol/><w:gridCol/></w:tblGrid>` +
        `<w:tr><w:tc><w:p w14:paraId="00000002"><w:r><w:t>A</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`
    );
    const result = engine.apply(source, [{ type: 'distributeTableColumns', blockId: 'p2' }]);
    expect(gridWidths(result.document)).toEqual([1000, 1000, 1000]);
  });

  test('gives a merged cell the combined width of its span', () => {
    const engine = new DocxFormatEngine();
    const source = document(
      `<w:tbl><w:tblGrid><w:gridCol w:w="1000"/><w:gridCol w:w="1000"/><w:gridCol w:w="1000"/></w:tblGrid>` +
        `<w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p w14:paraId="00000002"><w:r><w:t>AB</w:t></w:r></w:p></w:tc>` +
        `<w:tc><w:p w14:paraId="00000003"><w:r><w:t>C</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`
    );
    const result = engine.apply(source, [{ type: 'distributeTableColumns', blockId: 'p2' }]);
    expect(gridWidths(result.document)).toEqual([1000, 1000, 1000]);
    // The spanning cell takes two shares.
    expect(xml(result.document)).toContain('<w:tcW w:w="2000" w:type="dxa"/>');
  });

  test('refuses a paragraph that is not inside a table', () => {
    const engine = new DocxFormatEngine();
    const source = document(`<w:p w14:paraId="00000001"><w:r><w:t>Body</w:t></w:r></w:p>`);
    expect(() => engine.apply(source, [{ type: 'distributeTableColumns', blockId: 'p1' }])).toThrow(
      /inside a Word table/
    );
  });

  test('validates the command shape', () => {
    const engine = new DocxFormatEngine();
    const source = document(
      `<w:tbl><w:tblGrid><w:gridCol w:w="1000"/></w:tblGrid><w:tr><w:tc><w:p w14:paraId="00000002"><w:r><w:t>A</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`
    );
    expect(() => engine.apply(source, [{ type: 'distributeTableColumns' }])).toThrow(
      /column distribution needs blockId/
    );
  });
});
