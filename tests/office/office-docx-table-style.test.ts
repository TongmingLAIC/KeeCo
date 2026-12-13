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
    <w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid>
    <w:tr><w:tc><w:p><w:r><w:t>Cell</w:t></w:r></w:p></w:tc></w:tr>
  </w:tbl>
  <w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>
</w:body></w:document>`;
  const styles = `<w:styles xmlns:w="${WORD}"><w:style w:type="paragraph" w:styleId="Normal" w:default="1"/><w:style w:type="table" w:styleId="ThemeTable"><w:name w:val="Theme Table"/></w:style><w:style w:type="table" w:styleId="GridTable"><w:name w:val="Grid Table"/></w:style></w:styles>`;
  return zipFromParts({
    'word/document.xml': bytes(document),
    'word/styles.xml': bytes(styles)
  });
}

const documentXml = (document: Uint8Array) =>
  new TextDecoder().decode(new OoxmlPackage(document).part('word/document.xml'));

describe('Word table style', () => {
  test('lists declared table styles in the inspect view', () => {
    const engine = new DocxFormatEngine();
    const metadata = engine.inspect(fixture()).metadata as Record<string, unknown>;
    const styles = metadata['tableStyles'] as Array<Record<string, unknown>>;
    expect(styles.map((style) => style['styleId'])).toEqual(['ThemeTable', 'GridTable']);
  });

  test('applies a declared table style and then clears it', () => {
    const engine = new DocxFormatEngine();
    const applied = engine.apply(fixture(), [
      { type: 'setTableStyle', blockId: 'p2', styleId: 'ThemeTable' }
    ]);
    expect(documentXml(applied.document)).toContain('<w:tblStyle w:val="ThemeTable"/>');
    // Direct table width stays when the style is applied.
    expect(documentXml(applied.document)).toContain('<w:tblW w:w="4000" w:type="dxa"/>');
    const cleared = engine.apply(applied.document, [
      { type: 'setTableStyle', blockId: 'p2', styleId: '' }
    ]);
    expect(documentXml(cleared.document)).not.toContain('tblStyle');
    expect(documentXml(cleared.document)).toContain('<w:tblW w:w="4000" w:type="dxa"/>');
  });

  test('refuses a style id that the document does not declare', () => {
    const engine = new DocxFormatEngine();
    expect(() =>
      engine.apply(fixture(), [{ type: 'setTableStyle', blockId: 'p2', styleId: 'Missing' }])
    ).toThrow(/not declared/);
  });

  test('refuses a paragraph that is not inside a table', () => {
    const engine = new DocxFormatEngine();
    expect(() =>
      engine.apply(fixture(), [{ type: 'setTableStyle', blockId: 'p1', styleId: 'ThemeTable' }])
    ).toThrow(/inside a Word table/);
  });

  test('validates the command shape', () => {
    const engine = new DocxFormatEngine();
    expect(() => engine.apply(fixture(), [{ type: 'setTableStyle', blockId: 'p2' }])).toThrow(
      /Word table style needs blockId/
    );
    expect(() =>
      engine.apply(fixture(), [
        { type: 'setTableStyle', blockId: 'p2', styleId: 'ThemeTable', extra: 1 }
      ])
    ).toThrow(/Word table style needs blockId/);
  });
});
