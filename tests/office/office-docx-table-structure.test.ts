import { describe, expect, test } from 'vitest';
import { zipFromParts } from '@keeco/office-kernel';
import { DocxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/docx-format.js';
import { OoxmlPackage } from '../../packages/plugins/src/modules/office/service/src/ooxml-package.js';

const bytes = (value: string): Uint8Array => new TextEncoder().encode(value);
const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';

function contentTypes(): Uint8Array {
  return bytes(
    `<Types xmlns="${CONTENT_TYPES}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`
  );
}

/** A body paragraph p10, then a 2×2 regular table t1 whose first cell holds p11. */
function tableFixture(): Uint8Array {
  const cell = (id: string, text: string) =>
    `<w:tc><w:tcPr><w:tcW w:w="2000" w:type="dxa"/></w:tcPr>` +
    `<w:p w14:paraId="${id}"><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`;
  const document = `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="${WORD}" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml">
<w:body>
  <w:p w14:paraId="0000000A"><w:r><w:t>Intro</w:t></w:r></w:p>
  <w:tbl><w:tblPr><w:tblW w:w="4000" w:type="dxa"/></w:tblPr>
    <w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid>
    <w:tr>${cell('0000000B', 'A1')}${cell('0000000C', 'B1')}</w:tr>
    <w:tr>${cell('0000000D', 'A2')}${cell('0000000E', 'B2')}</w:tr>
  </w:tbl>
  <w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1800" w:bottom="1440" w:left="1800"/></w:sectPr>
</w:body></w:document>`;
  return zipFromParts({
    '[Content_Types].xml': contentTypes(),
    'word/_rels/document.xml.rels': bytes(`<Relationships xmlns="${PACKAGE_REL}"/>`),
    'word/document.xml': bytes(document)
  });
}

function table(metadata: Record<string, unknown>) {
  return (metadata['blocks'] as Array<Record<string, unknown>>).find(
    (block) => block['blockId'] === 't1'
  )!;
}

function xml(document: Uint8Array): string {
  return new TextDecoder().decode(new OoxmlPackage(document).part('word/document.xml'));
}

describe('Word table row/column structure edits', () => {
  test('appends a row and inserts a row above an existing one', () => {
    const engine = new DocxFormatEngine();
    const appended = engine.apply(tableFixture(), [{ type: 'insertTableRow', blockId: 'p11' }]);
    expect(table(appended.metadata)).toMatchObject({ rows: 3, columns: 2 });
    expect(
      (appended.metadata['blocks'] as Array<Record<string, unknown>>).filter(
        (block) => block['table'] === 't1'
      )
    ).toHaveLength(6);

    const before = engine.apply(tableFixture(), [
      { type: 'insertTableRow', blockId: 'p11', atRow: 0 }
    ]);
    // A new empty row now precedes the original first row (A1/B1), which moves to row 1.
    const cells = (before.metadata['blocks'] as Array<Record<string, unknown>>).filter(
      (block) => block['table'] === 't1'
    );
    const a1 = cells.find((block) => block['text'] === 'A1')!;
    expect(a1['row']).toBe(1);
  });

  test('deletes a row, moving later rows up', () => {
    const engine = new DocxFormatEngine();
    const result = engine.apply(tableFixture(), [
      { type: 'deleteTableRow', blockId: 'p11', row: 0 }
    ]);
    expect(table(result.metadata)).toMatchObject({ rows: 1 });
    const cells = (result.metadata['blocks'] as Array<Record<string, unknown>>).filter(
      (block) => block['table'] === 't1'
    );
    const a2 = cells.find((block) => block['text'] === 'A2')!;
    expect(a2['row']).toBe(0);
    expect(cells.some((block) => block['text'] === 'A1')).toBe(false);
  });

  test('inserts and deletes a column across every row and the grid', () => {
    const engine = new DocxFormatEngine();
    const inserted = engine.apply(tableFixture(), [
      { type: 'insertTableColumn', blockId: 'p11', atColumn: 1 }
    ]);
    expect(table(inserted.metadata)).toMatchObject({ columns: 3, rows: 2 });
    expect(xml(inserted.document).match(/<w:gridCol /g)?.length).toBe(3);

    const deleted = engine.apply(tableFixture(), [
      { type: 'deleteTableColumn', blockId: 'p11', column: 0 }
    ]);
    expect(table(deleted.metadata)).toMatchObject({ columns: 1 });
    const cells = (deleted.metadata['blocks'] as Array<Record<string, unknown>>).filter(
      (block) => block['table'] === 't1'
    );
    expect(cells.map((block) => block['text']).sort()).toEqual(['B1', 'B2']);
    expect(xml(deleted.document).match(/<w:gridCol /g)?.length).toBe(1);
  });

  test('refuses to drop the last row or the last column', () => {
    const engine = new DocxFormatEngine();
    const singleRow = engine.apply(tableFixture(), [
      { type: 'deleteTableRow', blockId: 'p11', row: 0 }
    ]);
    // Row 0's paragraph is gone; the surviving row's first cell is p13 (A2).
    expect(() =>
      engine.apply(singleRow.document, [{ type: 'deleteTableRow', blockId: 'p13', row: 0 }])
    ).toThrow(/retain a row/);

    const singleColumn = engine.apply(tableFixture(), [
      { type: 'deleteTableColumn', blockId: 'p11', column: 0 }
    ]);
    // Column 0's cells (p11, p13) are gone; the surviving first cell is p12 (B1).
    expect(() =>
      engine.apply(singleColumn.document, [
        { type: 'deleteTableColumn', blockId: 'p12', column: 0 }
      ])
    ).toThrow(/retain a column/);
  });

  test('refuses merged or irregular grids for column edits', () => {
    const engine = new DocxFormatEngine();
    const merged = zipFromParts({
      '[Content_Types].xml': contentTypes(),
      'word/_rels/document.xml.rels': bytes(`<Relationships xmlns="${PACKAGE_REL}"/>`),
      'word/document.xml': bytes(
        `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="${WORD}" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"><w:body>
  <w:tbl><w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid>
    <w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p w14:paraId="0000000B"><w:r><w:t>A</w:t></w:r></w:p></w:tc></w:tr>
  </w:tbl>
  <w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>
</w:body></w:document>`
      )
    });
    expect(() => engine.apply(merged, [{ type: 'insertTableColumn', blockId: 'p11' }])).toThrow(
      /merged or irregular/
    );
  });

  test('refuses every structure edit on a regular-width grid with vertically merged cells', () => {
    const engine = new DocxFormatEngine();
    const merged = zipFromParts({
      '[Content_Types].xml': contentTypes(),
      'word/_rels/document.xml.rels': bytes(`<Relationships xmlns="${PACKAGE_REL}"/>`),
      'word/document.xml': bytes(
        `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="${WORD}" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"><w:body>
  <w:tbl><w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid>
    <w:tr>
      <w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p w14:paraId="0000000B"/></w:tc>
      <w:tc><w:p w14:paraId="0000000C"/></w:tc>
    </w:tr>
    <w:tr>
      <w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p w14:paraId="0000000D"/></w:tc>
      <w:tc><w:p w14:paraId="0000000E"/></w:tc>
    </w:tr>
  </w:tbl>
  <w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>
</w:body></w:document>`
      )
    });
    for (const command of [
      { type: 'insertTableRow', blockId: 'p11' },
      { type: 'deleteTableRow', blockId: 'p11', row: 0 },
      { type: 'insertTableColumn', blockId: 'p11' },
      { type: 'deleteTableColumn', blockId: 'p11', column: 0 }
    ])
      expect(() => engine.apply(merged, [command])).toThrow(/merged or irregular/);
  });

  test('rejects invalid positions and non-table blocks', () => {
    const engine = new DocxFormatEngine();
    expect(() =>
      engine.apply(tableFixture(), [{ type: 'insertTableRow', blockId: 'p11', atRow: 9 }])
    ).toThrow(/row position is invalid/);
    expect(() =>
      engine.apply(tableFixture(), [{ type: 'deleteTableColumn', blockId: 'p11', column: 9 }])
    ).toThrow(/column is invalid/);
    expect(() =>
      engine.apply(tableFixture(), [{ type: 'insertTableRow', blockId: 'p10' }])
    ).toThrow(/inside a Word table/);
  });

  test('advertises the structure commands in capabilities and schemas', () => {
    const engine = new DocxFormatEngine();
    const caps = engine.capabilities() as {
      commands: string[];
      commandSchemas: Record<string, unknown>;
    };
    for (const name of [
      'insertTableRow',
      'deleteTableRow',
      'insertTableColumn',
      'deleteTableColumn'
    ]) {
      expect(caps.commands).toContain(name);
      expect(caps.commandSchemas[name]).toBeDefined();
    }
  });
});
