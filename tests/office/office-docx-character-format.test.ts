import { expect, it } from 'vitest';
import { zipFromParts } from '@keeco/office-kernel';
import { DocxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/docx-format.js';
import { OoxmlPackage } from '../../packages/plugins/src/modules/office/service/src/ooxml-package.js';
import { scopesAuthorize } from '../../packages/plugins/src/modules/office/service/src/review-scope.js';
const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const bytes = (value: string) => new TextEncoder().encode(value);
const engine = new DocxFormatEngine();
const fixture = () =>
  zipFromParts({
    'word/document.xml': bytes(
      `<w:document xmlns:w="${word}" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" xmlns:x="urn:keep"><w:body><w:p w14:paraId="00000001"><w:pPr><w:pStyle w:val="Body"/></w:pPr><w:r><w:rPr><w:u w:val="single"/><w:dstrike/><w:lang w:val="zh-CN"/><x:keep/></w:rPr><w:t>A😀BC</w:t></w:r></w:p><w:p w14:paraId="00000002"><w:r><w:t>untouched</w:t></w:r></w:p></w:body></w:document>`
    ),
    'word/styles.xml': bytes(
      `<w:styles xmlns:w="${word}"><w:style w:type="paragraph" w:styleId="Body"><w:name w:val="Body"/><w:rPr><w:strike/><w:highlight w:val="yellow"/><w:vertAlign w:val="superscript"/><w:sz w:val="24"/></w:rPr></w:style></w:styles>`
    ),
    'custom/keep.bin': new Uint8Array([1, 2, 3])
  });
it('checks the exact range text before formatting, including non-BMP characters and punctuation', () => {
  const source = fixture();
  expect(() =>
    engine.apply(source, [
      {
        type: 'setRunStyle',
        blockId: 'p1',
        start: 1,
        count: 1,
        expectedText: '😀B',
        fontSizePt: 16
      }
    ])
  ).toThrow('Word formatting range does not match expectedText');
  const result = engine.apply(source, [
    {
      type: 'setRunStyle',
      blockId: 'p1',
      start: 1,
      count: 2,
      expectedText: '😀B',
      fontSizePt: 16
    }
  ]);
  expect(result.metadata['blocks']).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        text: 'A😀BC',
        runs: expect.arrayContaining([
          expect.objectContaining({
            text: '😀B',
            format: expect.objectContaining({ underline: true, fontSizePt: 16 })
          })
        ])
      })
    ])
  );
});

it('exposes executable paragraph spacing and whole-heading formatting examples', () => {
  const capabilities = engine.capabilities();
  const schemas = capabilities['commandSchemas'] as Record<
    string,
    { properties: Record<string, unknown> }
  >;
  expect(schemas['setParagraphStyle']?.properties).toHaveProperty('lineSpacingPercent');
  expect(schemas['setRunStyle']?.properties).toHaveProperty('expectedText');
  const source = engine.create('Heading', 'blank').document;
  const blocks = engine.inspect(source).metadata['blocks'] as { blockId: string }[];
  const result = engine.apply(source, [
    { type: 'setTextBody', blockId: blocks[0]!.blockId, text: '“交付😀物”' },
    { type: 'setRunStyle', blockId: blocks[0]!.blockId, fontSizePt: 16, bold: true }
  ]);
  const heading = (
    result.metadata['blocks'] as { text: string; runs: { text: string; format: object }[] }[]
  )[0]!;
  expect(heading.text).toBe('“交付😀物”');
  expect(
    heading.runs.every(
      (run) =>
        (run.format as { fontSizePt: number; bold: boolean }).fontSizePt === 16 &&
        (run.format as { bold: boolean }).bold
    )
  ).toBe(true);
});
it('writes native character properties only in the selected scalar range and preserves other package data', () => {
  const source = fixture();
  const result = engine.apply(source, [
    {
      type: 'setRunStyle',
      blockId: 'p1',
      start: 1,
      count: 1,
      strike: false,
      highlight: 'cyan',
      verticalAlign: 'subscript'
    }
  ]);
  expect(result.metadata['blocks']).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        blockId: 'p1',
        text: 'A😀BC',
        textBaseFormat: expect.objectContaining({
          strike: true,
          highlight: 'yellow',
          verticalAlign: 'superscript'
        }),
        runs: [
          // The fixture run carries <w:dstrike/>, so the untouched runs keep a
          // double strikethrough; setting strike:false on the middle run clears
          // it there (single and double strike are mutually exclusive).
          { text: 'A', format: { underline: true, doubleStrike: true } },
          {
            text: '😀',
            format: {
              underline: true,
              strike: false,
              doubleStrike: false,
              highlight: 'cyan',
              verticalAlign: 'subscript'
            }
          },
          { text: 'BC', format: { underline: true, doubleStrike: true } }
        ]
      })
    ])
  );
  const original = new OoxmlPackage(source),
    changed = new OoxmlPackage(result.document);
  expect(changed.part('custom/keep.bin')).toEqual(original.part('custom/keep.bin'));
  expect(changed.part('word/styles.xml')).toEqual(original.part('word/styles.xml'));
  const xml = new TextDecoder().decode(changed.part('word/document.xml'));
  expect(xml).toContain('<w:highlight w:val="cyan"');
  expect(xml).toContain('<w:vertAlign w:val="subscript"');
  expect(xml).toContain('<w:dstrike w:val="0"');
  expect(xml.match(/<x:keep/g)).toHaveLength(3);
  expect(xml).toContain('<w:t>untouched</w:t>');
  expect(engine.inspect(result.document).metadata).toEqual(result.metadata);
});
it('resets highlight and script explicitly, then clear-format restores inherited properties', () => {
  const result = engine.apply(fixture(), [
    {
      type: 'setRunStyle',
      blockId: 'p1',
      start: 1,
      count: 1,
      strike: false,
      highlight: 'none',
      verticalAlign: 'baseline'
    }
  ]);
  expect(result.metadata['blocks']).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        runs: expect.arrayContaining([
          expect.objectContaining({
            text: '😀',
            format: expect.objectContaining({
              highlight: 'none',
              verticalAlign: 'baseline',
              strike: false
            })
          })
        ])
      })
    ])
  );
  const cleared = engine.apply(result.document, [
    { type: 'setRunStyle', blockId: 'p1', start: 1, count: 1, clearFormatting: true }
  ]);
  expect(cleared.metadata['blocks']).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        textBaseFormat: expect.objectContaining({
          strike: true,
          highlight: 'yellow',
          verticalAlign: 'superscript'
        }),
        runs: expect.arrayContaining([{ text: '😀', format: {} }])
      })
    ])
  );
});
it('rejects unknown colors, vertical positions and non-boolean strike without changing source bytes', () => {
  const source = fixture(),
    before = source.slice();
  for (const fields of [
    { highlight: '#ffff00' },
    { highlight: 'Yellow' },
    { verticalAlign: 'super' },
    { strike: 'true' },
    { clearFormatting: true, highlight: 'yellow' }
  ])
    expect(() =>
      engine.apply(source, [{ type: 'setRunStyle', blockId: 'p1', start: 1, count: 1, ...fields }])
    ).toThrow();
  expect(source).toEqual(before);
});
it('keeps new formatting inside Agent text-range grants', () => {
  const scope = {
    documentId: 'doc',
    version: 1,
    digest: 'a'.repeat(64),
    format: 'docx' as const,
    blockId: 'p1',
    startCharacter: 1,
    endCharacter: 2
  };
  expect(
    scopesAuthorize([scope], 'doc', 'transact', [
      {
        ...{
          type: 'setRunStyle',
          blockId: 'p1',
          start: 1,
          count: 1,
          strike: true,
          highlight: 'yellow',
          verticalAlign: 'superscript'
        }
      }
    ])
  ).toBe(true);
  expect(
    scopesAuthorize([scope], 'doc', 'transact', [
      { ...{ type: 'setRunStyle', blockId: 'p1', start: 0, count: 2, highlight: 'yellow' } }
    ])
  ).toBe(false);
});

it('writes and reads a character shading fill, and clears it with none', () => {
  const source = fixture();
  const styled = engine.apply(source, [
    { type: 'setRunStyle', blockId: 'p1', start: 1, count: 2, shading: '#FFE699' }
  ]).document;
  const xml = new TextDecoder().decode(new OoxmlPackage(styled).part('word/document.xml'));
  // Word stores character shading as a solid `clear` fill with an auto pattern color.
  expect(xml).toContain('<w:shd w:val="clear" w:color="auto" w:fill="FFE699"/>');
  const inspected = engine.inspect(styled);
  const block = (
    inspected.metadata as {
      blocks: { blockId: string; runs?: { format?: Record<string, unknown> }[] }[];
    }
  ).blocks.find((item) => item.blockId === 'p1');
  expect(block?.runs?.some((run) => run.format?.['shading'] === '#FFE699')).toBe(true);

  // `none` writes an explicit auto fill so the run stops carrying a color.
  const cleared = engine.apply(styled, [
    { type: 'setRunStyle', blockId: 'p1', start: 1, count: 2, shading: 'none' }
  ]).document;
  const clearedXml = new TextDecoder().decode(new OoxmlPackage(cleared).part('word/document.xml'));
  expect(clearedXml).toContain('w:fill="auto"');
  expect(clearedXml).not.toContain('FFE699');

  // An invalid fill is refused before any bytes change.
  expect(() =>
    engine.apply(source, [{ type: 'setRunStyle', blockId: 'p1', shading: 'yellow' }])
  ).toThrow(/formatting/i);
});

it('accepts shading inside a paragraph style too, so whole paragraphs can be filled', () => {
  const styled = engine.apply(fixture(), [
    { type: 'setParagraphStyle', blockId: 'p1', shading: '#DEEAFB' }
  ]).document;
  const xml = new TextDecoder().decode(new OoxmlPackage(styled).part('word/document.xml'));
  expect(xml).toContain('w:fill="DEEAFB"');
});
