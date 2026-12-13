import { expect, it } from 'vitest';
import { zipFromParts } from '@keeco/office-kernel';
import { DocxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/docx-format.js';
import { OoxmlPackage } from '../../packages/plugins/src/modules/office/service/src/ooxml-package.js';
import { scopesAuthorize } from '../../packages/plugins/src/modules/office/service/src/review-scope.js';
const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const bytes = (value: string) => new TextEncoder().encode(value);
function fixture() {
  return zipFromParts({
    'word/document.xml': bytes(
      `<w:document xmlns:w="${word}" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" xmlns:x="urn:retained"><w:body><w:p w14:paraId="00000001"><w:pPr><w:pStyle w:val="Body"/><w:jc w:val="center"/><w:numPr><w:numId w:val="8"/></w:numPr></w:pPr><w:r><w:rPr><w:b/><w:color w:val="FF0000"/><w:highlight w:val="yellow"/><w:rFonts w:ascii="Arial"/><w:lang w:val="fr-FR"/><w:noProof/><x:retained/></w:rPr><w:t>A😀BC</w:t></w:r></w:p><w:p w14:paraId="00000002"><w:r><w:t>untouched</w:t></w:r></w:p></w:body></w:document>`
    ),
    'word/styles.xml': bytes(
      `<w:styles xmlns:w="${word}"><w:style w:type="paragraph" w:styleId="Body"><w:name w:val="Body"/><w:rPr><w:b w:val="0"/><w:sz w:val="21"/><w:rFonts w:ascii="Calibri"/><w:color w:val="223344"/></w:rPr></w:style></w:styles>`
    ),
    'custom/untouched.bin': new Uint8Array([1, 2, 3])
  });
}
const engine = new DocxFormatEngine();
it('clears only selected scalar text formatting and restores inherited character defaults', () => {
  const source = fixture();
  const result = engine.apply(source, [
    { type: 'setRunStyle', blockId: 'p1', start: 1, count: 2, clearFormatting: true }
  ]);
  expect(result.metadata['blocks']).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        blockId: 'p1',
        text: 'A😀BC',
        style: 'Body',
        textBaseFormat: expect.objectContaining({
          bold: false,
          fontSizePt: 10.5,
          fontLatin: 'Calibri',
          textColor: '#223344',
          align: 'center'
        }),
        runs: [
          {
            text: 'A',
            format: expect.objectContaining({
              bold: true,
              textColor: '#FF0000',
              highlight: 'yellow',
              fontLatin: 'Arial',
              noProof: true
            })
          },
          // noProof is a proofing flag, not character formatting, so clearFormatting
          // leaves it in place; the untouched runs keep it too.
          { text: '😀B', format: { noProof: true } },
          {
            text: 'C',
            format: expect.objectContaining({
              bold: true,
              textColor: '#FF0000',
              highlight: 'yellow',
              fontLatin: 'Arial',
              noProof: true
            })
          }
        ]
      })
    ])
  );
  const after = new OoxmlPackage(result.document);
  const xml = new TextDecoder().decode(after.part('word/document.xml'));
  expect(xml).toContain(
    '<w:lang w:val="fr-FR"/><w:noProof/><x:retained/></w:rPr><w:t xml:space="preserve">😀B</w:t>'
  );
  expect(xml).toContain('<w:jc w:val="center"/><w:numPr><w:numId w:val="8"/></w:numPr>');
  expect(after.part('word/styles.xml')).toEqual(new OoxmlPackage(source).part('word/styles.xml'));
  expect(after.part('custom/untouched.bin')).toEqual(
    new OoxmlPackage(source).part('custom/untouched.bin')
  );
});
it('clears a whole paragraph, accepts an already clear range, and allows subsequent formatting', () => {
  const result = engine.apply(fixture(), [
    { type: 'setRunStyle', blockId: 'p1', clearFormatting: true },
    { type: 'setRunStyle', blockId: 'p1', start: 1, count: 2, clearFormatting: true },
    { type: 'setRunStyle', blockId: 'p1', start: 1, count: 2, italic: true }
  ]);
  expect(result.metadata['blocks']).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        blockId: 'p1',
        runs: [
          // noProof survives clearFormatting (a proofing flag, not formatting).
          { text: 'A', format: { noProof: true } },
          { text: '😀B', format: { italic: true, noProof: true } },
          { text: 'C', format: { noProof: true } }
        ]
      })
    ])
  );
});
it('rejects ambiguous or out-of-bounds clears and keeps exact selection authority', () => {
  for (const command of [
    { type: 'setRunStyle', blockId: 'p1', clearFormatting: false },
    { type: 'setRunStyle', blockId: 'p1', clearFormatting: true, bold: true },
    { type: 'setRunStyle', blockId: 'p1', clearFormatting: true, start: 2, count: 99 },
    { type: 'setParagraphStyle', blockId: 'p1', clearFormatting: true }
  ])
    expect(() => engine.apply(fixture(), [command])).toThrow();
  const scope = {
    documentId: 'doc',
    version: 1,
    digest: 'a'.repeat(64),
    format: 'docx' as const,
    blockId: 'p1',
    startCharacter: 1,
    endCharacter: 3
  };
  expect(
    scopesAuthorize([scope], 'doc', 'transact', [
      { ...{ type: 'setRunStyle', blockId: 'p1', start: 1, count: 2, clearFormatting: true } }
    ])
  ).toBe(true);
  expect(
    scopesAuthorize([scope], 'doc', 'transact', [
      { ...{ type: 'setRunStyle', blockId: 'p1', clearFormatting: true } }
    ])
  ).toBe(false);
});
