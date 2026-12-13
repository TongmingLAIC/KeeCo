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
    <w:tr><w:tc><w:p><w:r><w:t>C</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>D</w:t></w:r></w:p></w:tc></w:tr>
  </w:tbl>
  <w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>
</w:body></w:document>`;
  return zipFromParts({ 'word/document.xml': bytes(document) });
}

const documentXml = (document: Uint8Array) =>
  new TextDecoder().decode(new OoxmlPackage(document).part('word/document.xml'));

describe('Word table borders', () => {
  test('boxes every edge with a single line and keeps the table width', () => {
    const engine = new DocxFormatEngine();
    const result = engine.apply(fixture(), [
      { type: 'setTableBorders', blockId: 'p2', border: 'box' }
    ]);
    const xml = documentXml(result.document);
    expect(xml).toContain('<w:tblBorders>');
    for (const edge of ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'])
      expect(xml).toContain(`<w:${edge} w:val="single" w:sz="4" w:space="0" w:color="auto"/>`);
    expect(xml).toContain('<w:tblW w:w="4000" w:type="dxa"/>');
  });

  test('frames only the perimeter for outer', () => {
    const engine = new DocxFormatEngine();
    const xml = documentXml(
      engine.apply(fixture(), [{ type: 'setTableBorders', blockId: 'p2', border: 'outer' }])
        .document
    );
    expect(xml).toContain('<w:top ');
    expect(xml).toContain('<w:bottom ');
    expect(xml).not.toContain('insideH');
    expect(xml).not.toContain('insideV');
  });

  test('recolours the edges from the given colour', () => {
    const engine = new DocxFormatEngine();
    const xml = documentXml(
      engine.apply(fixture(), [
        { type: 'setTableBorders', blockId: 'p2', border: 'box', color: '#ff0000' }
      ]).document
    );
    expect(xml).toContain('w:color="FF0000"');
  });

  test('removes the direct borders with none', () => {
    const engine = new DocxFormatEngine();
    const boxed = engine.apply(fixture(), [
      { type: 'setTableBorders', blockId: 'p2', border: 'box' }
    ]);
    const cleared = engine.apply(boxed.document, [
      { type: 'setTableBorders', blockId: 'p2', border: 'none' }
    ]);
    expect(documentXml(cleared.document)).not.toContain('tblBorders');
  });

  test('replaces an existing direct border set instead of duplicating it', () => {
    const engine = new DocxFormatEngine();
    const boxed = engine.apply(fixture(), [
      { type: 'setTableBorders', blockId: 'p2', border: 'box' }
    ]);
    const outer = engine.apply(boxed.document, [
      { type: 'setTableBorders', blockId: 'p2', border: 'outer' }
    ]);
    const xml = documentXml(outer.document);
    expect(xml.match(/<w:tblBorders>/g)?.length).toBe(1);
    expect(xml).not.toContain('insideH');
  });

  test('refuses a paragraph that is not inside a table', () => {
    const engine = new DocxFormatEngine();
    expect(() =>
      engine.apply(fixture(), [{ type: 'setTableBorders', blockId: 'p1', border: 'box' }])
    ).toThrow(/inside a Word table/);
  });

  test('validates the command shape', () => {
    const engine = new DocxFormatEngine();
    expect(() => engine.apply(fixture(), [{ type: 'setTableBorders', blockId: 'p2' }])).toThrow(
      /Word table borders need blockId/
    );
    expect(() =>
      engine.apply(fixture(), [{ type: 'setTableBorders', blockId: 'p2', border: 'dotted' }])
    ).toThrow(/Word table borders need blockId/);
    // A colour on a cleared table has nothing to recolour.
    expect(() =>
      engine.apply(fixture(), [
        { type: 'setTableBorders', blockId: 'p2', border: 'none', color: '#000000' }
      ])
    ).toThrow(/Word table borders need blockId/);
    expect(() =>
      engine.apply(fixture(), [{ type: 'setTableBorders', blockId: 'p2', border: 'box', extra: 1 }])
    ).toThrow(/Word table borders need blockId/);
  });

  test('reports the applied border on the inspected table', () => {
    const engine = new DocxFormatEngine();
    const boxed = engine.apply(fixture(), [
      { type: 'setTableBorders', blockId: 'p2', border: 'box' }
    ]);
    const tables = (document: Uint8Array) =>
      engine.inspect(document).metadata['blocks'] as Array<Record<string, unknown>>;
    expect(tables(boxed.document).find((block) => block['type'] === 'table')?.['border']).toBe(
      'box'
    );
    const outer = engine.apply(fixture(), [
      { type: 'setTableBorders', blockId: 'p2', border: 'outer' }
    ]);
    expect(tables(outer.document).find((block) => block['type'] === 'table')?.['border']).toBe(
      'outer'
    );
    expect(
      tables(fixture()).find((block) => block['type'] === 'table')?.['border']
    ).toBeUndefined();
  });

  test('lists the command in capabilities', () => {
    const engine = new DocxFormatEngine();
    expect(engine.capabilities().commands).toContain('setTableBorders');
  });
});
