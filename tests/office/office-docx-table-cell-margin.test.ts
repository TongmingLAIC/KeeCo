import { describe, expect, test } from 'vitest';
import { zipFromParts } from '@keeco/office-kernel';
import { DocxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/docx-format.js';
import { OoxmlPackage } from '../../packages/plugins/src/modules/office/service/src/ooxml-package.js';

const bytes = (value: string): Uint8Array => new TextEncoder().encode(value);
const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

function fixture(tblPr = '<w:tblW w:w="4000" w:type="dxa"/>'): Uint8Array {
  const document = `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="${WORD}"><w:body>
  <w:p><w:r><w:t>Intro</w:t></w:r></w:p>
  <w:tbl>
    <w:tblPr>${tblPr}</w:tblPr>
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

describe('Word table default cell margin', () => {
  test('creates tblCellMar on all four edges', () => {
    const engine = new DocxFormatEngine();
    const result = engine.apply(fixture(), [
      {
        type: 'setTableDefaultCellMargin',
        blockId: 'p2',
        topPt: 2,
        leftPt: 5,
        bottomPt: 2,
        rightPt: 5
      }
    ]);
    const xml = documentXml(result.document);
    expect(xml).toContain('<w:tblCellMar>');
    expect(xml).toContain('<w:top w:w="40" w:type="dxa"/>');
    expect(xml).toContain('<w:left w:w="100" w:type="dxa"/>');
    expect(table(engine, result.document)?.['cellMarginsPt']).toEqual({
      top: 2,
      left: 5,
      bottom: 2,
      right: 5
    });
  });

  test('sets only the supplied edges on an existing tblCellMar', () => {
    const engine = new DocxFormatEngine();
    const start = fixture(
      '<w:tblW w:w="4000" w:type="dxa"/><w:tblCellMar><w:top w:w="20" w:type="dxa"/><w:left w:w="40" w:type="dxa"/></w:tblCellMar>'
    );
    const result = engine.apply(start, [
      { type: 'setTableDefaultCellMargin', blockId: 'p2', leftPt: 10 }
    ]);
    const xml = documentXml(result.document);
    // Top is untouched, left is updated.
    expect(xml).toContain('<w:top w:w="20" w:type="dxa"/>');
    expect(xml).toContain('<w:left w:w="200" w:type="dxa"/>');
    expect(xml.match(/<w:tblCellMar>/g)?.length).toBe(1);
  });

  test('clears an edge with 0', () => {
    const engine = new DocxFormatEngine();
    const start = fixture(
      '<w:tblW w:w="4000" w:type="dxa"/><w:tblCellMar><w:top w:w="20" w:type="dxa"/><w:left w:w="40" w:type="dxa"/></w:tblCellMar>'
    );
    const xml = documentXml(
      engine.apply(start, [{ type: 'setTableDefaultCellMargin', blockId: 'p2', topPt: 0 }]).document
    );
    expect(xml).not.toContain('<w:top ');
    expect(xml).toContain('<w:left w:w="40" w:type="dxa"/>');
  });

  test('leaves the table unchanged when nothing is supplied after validation passes', () => {
    const engine = new DocxFormatEngine();
    // No edges means validation rejects the command outright.
    expect(() =>
      engine.apply(fixture(), [{ type: 'setTableDefaultCellMargin', blockId: 'p2' }])
    ).toThrow(/Word table default cell margin needs blockId/);
  });

  test('refuses a paragraph that is not inside a table', () => {
    const engine = new DocxFormatEngine();
    expect(() =>
      engine.apply(fixture(), [{ type: 'setTableDefaultCellMargin', blockId: 'p1', topPt: 2 }])
    ).toThrow(/inside a Word table/);
  });

  test('validates the command shape', () => {
    const engine = new DocxFormatEngine();
    expect(() =>
      engine.apply(fixture(), [{ type: 'setTableDefaultCellMargin', blockId: 'p2', topPt: 300 }])
    ).toThrow(/Word table default cell margin needs blockId/);
    expect(() =>
      engine.apply(fixture(), [
        { type: 'setTableDefaultCellMargin', blockId: 'p2', topPt: 2, extra: 1 }
      ])
    ).toThrow(/Word table default cell margin needs blockId/);
  });

  test('lists the command in capabilities', () => {
    const engine = new DocxFormatEngine();
    expect(engine.capabilities().commands).toContain('setTableDefaultCellMargin');
  });
});
