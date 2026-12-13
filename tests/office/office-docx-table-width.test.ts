import { describe, expect, test } from 'vitest';
import { zipFromParts } from '@keeco/office-kernel';
import { DocxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/docx-format.js';
import { OoxmlPackage } from '../../packages/plugins/src/modules/office/service/src/ooxml-package.js';

const bytes = (value: string): Uint8Array => new TextEncoder().encode(value);
const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

function fixture(): Uint8Array {
  const document = `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="${WORD}"><w:body>
  <w:p><w:r><w:t>Intro</w:t></w:r></w:p>
  <w:tbl>
    <w:tblPr><w:tblW w:w="4000" w:type="dxa"/></w:tblPr>
    <w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid>
    <w:tr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>B</w:t></w:r></w:p></w:tc></w:tr>
  </w:tbl>
  <w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>
</w:body></w:document>`;
  return zipFromParts({ 'word/document.xml': bytes(document) });
}

const documentXml = (document: Uint8Array) =>
  new TextDecoder().decode(new OoxmlPackage(document).part('word/document.xml'));
const table = (engine: DocxFormatEngine, document: Uint8Array) =>
  (engine.inspect(document).metadata['blocks'] as Array<Record<string, unknown>>).find(
    (block) => block['type'] === 'table'
  );

describe('Word table width', () => {
  test('sets a fixed width in points as dxa', () => {
    const engine = new DocxFormatEngine();
    const result = engine.apply(fixture(), [
      { type: 'setTableWidth', blockId: 'p2', widthPt: 300 }
    ]);
    expect(documentXml(result.document)).toContain('<w:tblW w:w="6000" w:type="dxa"/>');
    expect(table(engine, result.document)?.['widthPt']).toBe(300);
  });

  test('sets a percentage of the text column as pct', () => {
    const engine = new DocxFormatEngine();
    const result = engine.apply(fixture(), [{ type: 'setTableWidth', blockId: 'p2', percent: 75 }]);
    expect(documentXml(result.document)).toContain('<w:tblW w:w="3750" w:type="pct"/>');
    expect(table(engine, result.document)?.['widthPercent']).toBe(75);
  });

  test('sizes to content with auto', () => {
    const engine = new DocxFormatEngine();
    const result = engine.apply(fixture(), [
      { type: 'setTableWidth', blockId: 'p2', mode: 'auto' }
    ]);
    expect(documentXml(result.document)).toContain('<w:tblW w:w="0" w:type="auto"/>');
    expect(table(engine, result.document)?.['widthMode']).toBe('auto');
    expect(table(engine, result.document)?.['widthPt']).toBeUndefined();
  });

  test('spans the text column with full', () => {
    const engine = new DocxFormatEngine();
    const result = engine.apply(fixture(), [
      { type: 'setTableWidth', blockId: 'p2', mode: 'full' }
    ]);
    expect(documentXml(result.document)).toContain('<w:tblW w:w="5000" w:type="pct"/>');
    expect(table(engine, result.document)?.['widthMode']).toBe('full');
    expect(table(engine, result.document)?.['widthPercent']).toBe(100);
  });

  test('keeps the grid and cell widths unchanged', () => {
    const engine = new DocxFormatEngine();
    const xml = documentXml(
      engine.apply(fixture(), [{ type: 'setTableWidth', blockId: 'p2', widthPt: 200 }]).document
    );
    expect(xml).toContain('<w:gridCol w:w="2000"/><w:gridCol w:w="2000"/>');
  });

  test('refuses a paragraph that is not inside a table', () => {
    const engine = new DocxFormatEngine();
    expect(() =>
      engine.apply(fixture(), [{ type: 'setTableWidth', blockId: 'p1', widthPt: 200 }])
    ).toThrow(/inside a Word table/);
  });

  test('validates the command shape', () => {
    const engine = new DocxFormatEngine();
    expect(() => engine.apply(fixture(), [{ type: 'setTableWidth', blockId: 'p2' }])).toThrow(
      /Word table width needs blockId/
    );
    // Two width sources at once is ambiguous.
    expect(() =>
      engine.apply(fixture(), [{ type: 'setTableWidth', blockId: 'p2', widthPt: 200, percent: 50 }])
    ).toThrow(/Word table width needs blockId/);
    expect(() =>
      engine.apply(fixture(), [{ type: 'setTableWidth', blockId: 'p2', percent: 0 }])
    ).toThrow(/Word table width needs blockId/);
    expect(() =>
      engine.apply(fixture(), [{ type: 'setTableWidth', blockId: 'p2', mode: 'stretch' }])
    ).toThrow(/Word table width needs blockId/);
  });

  test('lists the command in capabilities', () => {
    const engine = new DocxFormatEngine();
    expect(engine.capabilities().commands).toContain('setTableWidth');
  });
});
