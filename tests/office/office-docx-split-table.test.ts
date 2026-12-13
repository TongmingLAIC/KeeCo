import { describe, expect, test } from 'vitest';
import { zipFromParts } from '@keeco/office-kernel';
import { DocxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/docx-format.js';
import { OoxmlPackage } from '../../packages/plugins/src/modules/office/service/src/ooxml-package.js';

const bytes = (value: string): Uint8Array => new TextEncoder().encode(value);
const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';

function tableFixture(): Uint8Array {
  const document = `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="${WORD}" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml">
<w:body>
  <w:p w14:paraId="00000001"><w:r><w:t>Intro</w:t></w:r></w:p>
  <w:tbl>
    <w:tblPr><w:tblStyle w:val="ThemeTable"/><w:tblW w:w="4000" w:type="dxa"/></w:tblPr>
    <w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid>
    <w:tr><w:tc><w:p w14:paraId="00000002"><w:r><w:t>A1</w:t></w:r></w:p></w:tc><w:tc><w:p w14:paraId="00000003"><w:r><w:t>B1</w:t></w:r></w:p></w:tc></w:tr>
    <w:tr><w:tc><w:p w14:paraId="00000004"><w:r><w:t>A2</w:t></w:r></w:p></w:tc><w:tc><w:p w14:paraId="00000005"><w:r><w:t>B2</w:t></w:r></w:p></w:tc></w:tr>
    <w:tr><w:tc><w:p w14:paraId="00000006"><w:r><w:t>A3</w:t></w:r></w:p></w:tc><w:tc><w:p w14:paraId="00000007"><w:r><w:t>B3</w:t></w:r></w:p></w:tc></w:tr>
  </w:tbl>
  <w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>
</w:body></w:document>`;
  return zipFromParts({
    '[Content_Types].xml': bytes(
      `<Types xmlns="${CONTENT_TYPES}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`
    ),
    'word/_rels/document.xml.rels': bytes(`<Relationships xmlns="${PACKAGE_REL}"/>`),
    'word/document.xml': bytes(document)
  });
}

const tables = (metadata: Record<string, unknown>) =>
  (metadata['blocks'] as Array<Record<string, unknown>>).filter(
    (block) => block['type'] === 'table'
  );

describe('Word table split', () => {
  test('splits a table before the selected row and keeps the grid on both halves', () => {
    const engine = new DocxFormatEngine();
    const result = engine.apply(tableFixture(), [{ type: 'splitTable', blockId: 'p4' }]);
    expect(tables(result.metadata)).toMatchObject([
      { rows: 1, columns: 2 },
      { rows: 2, columns: 2 }
    ]);
    const cells = (result.metadata['blocks'] as Array<Record<string, unknown>>).filter(
      (block) => block['type'] === 'cell'
    );
    const tableIds = tables(result.metadata).map((table) => table['blockId']);
    expect(tableIds).toHaveLength(2);
    const firstTable = cells.filter((cell) => cell['table'] === tableIds[0]);
    const secondTable = cells.filter((cell) => cell['table'] === tableIds[1]);
    expect(firstTable.map((cell) => cell['text'])).toEqual(['A1', 'B1']);
    expect(secondTable.map((cell) => cell['text'])).toEqual(['A2', 'B2', 'A3', 'B3']);
    const xml = new TextDecoder().decode(
      new OoxmlPackage(result.document).part('word/document.xml')
    );
    // Both halves keep the original table properties and column grid.
    expect(xml.match(/<w:tblStyle w:val="ThemeTable"\/>/g)).toHaveLength(2);
    expect(xml.match(/<w:tblGrid>/g)).toHaveLength(2);
    expect(xml.match(/<w:gridCol w:w="2000"\/>/g)).toHaveLength(4);
  });

  test('refuses to split before the first row', () => {
    const engine = new DocxFormatEngine();
    expect(() => engine.apply(tableFixture(), [{ type: 'splitTable', blockId: 'p2' }])).toThrow(
      /first row/
    );
  });

  test('rejects a split target that is not inside a table', () => {
    const engine = new DocxFormatEngine();
    expect(() => engine.apply(tableFixture(), [{ type: 'splitTable', blockId: 'p1' }])).toThrow(
      /Word table row/
    );
  });

  test('validates the command shape', () => {
    const engine = new DocxFormatEngine();
    expect(() => engine.apply(tableFixture(), [{ type: 'splitTable' }])).toThrow(
      /Word table split needs blockId/
    );
    expect(() =>
      engine.apply(tableFixture(), [{ type: 'splitTable', blockId: 'p4', rows: 1 }])
    ).toThrow(/Word table split needs blockId/);
  });
});
