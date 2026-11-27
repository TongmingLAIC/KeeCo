import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { parseZip, zipFromParts } from '@keeco/office-kernel';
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

function documentFixture(): Uint8Array {
  const document = `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="${WORD}" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml">
<w:body>
  <w:p w14:paraId="0000000A"><w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
    <w:r><w:t>Hello</w:t></w:r><w:r><w:tab/><w:t xml:space="preserve"> world</w:t></w:r>
  </w:p>
  <w:tbl><w:tr><w:tc><w:p w14:paraId="0000000B"><w:r><w:t>Cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
  <w:sectPr><w:pgSz w:w="11906" w:h="16838" w:code="9"/><w:pgMar w:top="1440" w:right="1800" w:bottom="1440" w:left="1800" w:header="720"/></w:sectPr>
</w:body></w:document>`;
  const core =
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Sample</dc:title></cp:coreProperties>';
  return zipFromParts({
    '[Content_Types].xml': contentTypes(),
    'word/_rels/document.xml.rels': bytes(`<Relationships xmlns="${PACKAGE_REL}"/>`),
    'word/document.xml': bytes(document),
    'docProps/core.xml': bytes(core),
    'custom/unknown.bin': Uint8Array.from([1, 2, 3])
  });
}

describe('Word format computation', () => {
  test('keeps composed headings with their body and enables paragraph widow control', () => {
    const engine = new DocxFormatEngine();
    const result = engine.compose(engine.create('Report', 'blank').document, {
      kind: 'docx',
      title: 'Report',
      replaceExisting: true,
      blocks: [
        { type: 'paragraph', style: 'Heading1', text: 'Research' },
        { type: 'paragraph', text: 'Body' }
      ]
    });
    const xml = new TextDecoder().decode(
      new OoxmlPackage(result.document).part('word/document.xml')
    );
    expect(xml).toContain(
      '<w:pStyle w:val="Heading1"/><w:keepNext/><w:keepLines/><w:widowControl/>'
    );
    expect(xml).toContain('<w:pPr><w:widowControl/></w:pPr>');
  });

  test('writes real list numbering and preserves it across paragraph text edits', () => {
    const engine = new DocxFormatEngine();
    const created = engine.compose(engine.create('List sample', 'blank').document, {
      kind: 'docx',
      title: 'List sample',
      replaceExisting: true,
      blocks: [
        { type: 'paragraph', text: 'Bring a book', style: 'ListBullet' },
        { type: 'paragraph', text: 'Bring a pen', style: 'ListBullet' },
        { type: 'paragraph', text: 'First', style: 'ListNumber' },
        { type: 'paragraph', text: 'Second', style: 'ListNumber' }
      ]
    });
    const blocks = created.metadata['blocks'] as Array<{
      blockId: string;
      text: string;
      list?: { label: string };
    }>;
    expect(blocks.slice(1).map((block) => block.list?.label)).toEqual(['•', '•', '1.', '2.']);
    const packageBefore = new OoxmlPackage(created.document);
    expect(packageBefore.names()).toContain('word/numbering.xml');
    const edited = engine.apply(created.document, [
      { type: 'setTextBody', blockId: blocks[1]!.blockId, text: 'Bring two books' }
    ]);
    const packageAfter = new OoxmlPackage(edited.document);
    expect(packageAfter.part('word/numbering.xml')).toEqual(
      packageBefore.part('word/numbering.xml')
    );
    expect((edited.metadata['blocks'] as typeof blocks)[1]).toMatchObject({
      text: 'Bring two books',
      list: { label: '•' }
    });
  });

  test('inspects original paragraphs, table cells, layout and title without rewriting the package', () => {
    const source = documentFixture();
    const result = new DocxFormatEngine().inspect(source);
    expect(result.document).toBe(source);
    expect(result.metadata).toMatchObject({
      kind: 'docx',
      title: 'Sample',
      blocks: [
        {
          blockId: 'p10',
          type: 'paragraph',
          text: 'Hello\t world',
          style: 'Heading1',
          editable: true
        },
        { blockId: 'p11', type: 'cell', text: 'Cell', table: 't1', row: 0, column: 0 },
        { blockId: 't1', type: 'table', rows: 1, columns: 1 }
      ],
      pageLayout: { pageSize: 'A4', orientation: 'portrait', marginTopPt: 72 },
      statistics: { paragraphs: 2, tables: 1, characters: 16 }
    });
  });

  test('marks paragraphs with embedded links preserve-only', () => {
    const source = zipFromParts({
      'word/document.xml': bytes(
        `<w:document xmlns:w="${WORD}"><w:body><w:p><w:hyperlink><w:r><w:t>Linked</w:t></w:r></w:hyperlink></w:p></w:body></w:document>`
      )
    });
    const inspected = new DocxFormatEngine().inspect(source);
    expect(inspected.metadata).toMatchObject({
      blocks: [{ blockId: 'p1', text: 'Linked', editable: false }]
    });
  });

  test('creates an editable report template with its own Word parts and exact-byte export', () => {
    const engine = new DocxFormatEngine();
    const created = engine.create('Quarterly review', 'report');
    const inspected = engine.inspect(created.document);
    expect(inspected.metadata).toMatchObject({
      title: 'Quarterly review',
      statistics: { paragraphs: 9, tables: 0 }
    });
    expect(
      (inspected.metadata['blocks'] as Array<{ text: string }>).map((block) => block.text)
    ).toContain('二、主要进展');
    const exported = engine.export(created.document);
    expect(exported.document).toBe(created.document);
    expect(new OoxmlPackage(created.document).has('word/styles.xml')).toBe(true);
    expect(
      (inspected.metadata['styles'] as Array<Record<string, unknown>>).slice(0, 2)
    ).toMatchObject([
      { id: 'Normal', default: true, format: { fontSizePt: 10.5 } },
      { id: 'Title', format: { fontSizePt: 28, bold: true } }
    ]);
    expect((inspected.metadata['blocks'] as Array<Record<string, unknown>>)[0]).toMatchObject({
      style: 'Title',
      format: { fontSizePt: 28, bold: true }
    });
  });

  test('fills an empty report paragraph without corrupting its XML', () => {
    const engine = new DocxFormatEngine();
    const created = engine.create('协作接入验证文档', 'report');
    const edited = engine.apply(created.document, [
      { type: 'setTextBody', blockId: 'p3', text: 'Cordis Office 已在协作中装载。' }
    ]);
    expect((edited.metadata['blocks'] as Array<Record<string, unknown>>)[2]).toMatchObject({
      blockId: 'p3',
      text: 'Cordis Office 已在协作中装载。',
      editable: true
    });
    const xml = new TextDecoder().decode(
      new OoxmlPackage(edited.document).part('word/document.xml')
    );
    expect(xml).toContain('<w:p w14:paraId="00000003"><w:r>');
    expect(xml).toContain('</w:r></w:p>');
  });

  test('replaces a scalar range without flattening unaffected runs or unknown parts', () => {
    const engine = new DocxFormatEngine();
    const original = documentFixture();
    const result = engine.apply(original, [
      { type: 'replaceTextRange', blockId: 'p10', start: 7, count: 5, text: 'team' }
    ]);
    expect((result.metadata['blocks'] as Array<Record<string, unknown>>)[0]).toMatchObject({
      blockId: 'p10',
      text: 'Hello\t team',
      editable: true
    });
    const sourceParts = new Map(parseZip(original).entries.map((entry) => [entry.name, entry]));
    const updatedParts = new Map(
      parseZip(result.document).entries.map((entry) => [entry.name, entry])
    );
    expect(updatedParts.get('custom/unknown.bin')?.localRecord).toEqual(
      sourceParts.get('custom/unknown.bin')?.localRecord
    );
    const xml = new TextDecoder().decode(
      new OoxmlPackage(result.document).part('word/document.xml')
    );
    expect(xml).toContain('<w:t>Hello</w:t>');
    expect(xml).toContain('<w:tab/>');
    expect(xml).toContain(' team');
  });

  test('gives imported paragraphs persistent IDs and refuses to flatten hyperlinks', () => {
    const engine = new DocxFormatEngine();
    const plain = zipFromParts({
      'word/document.xml': bytes(
        `<w:document xmlns:w="${WORD}"><w:body><w:p><w:r><w:t>Old</w:t></w:r></w:p></w:body></w:document>`
      )
    });
    const edited = engine.apply(plain, [{ type: 'setTextBody', blockId: 'p1', text: 'New' }]);
    expect(edited.metadata).toMatchObject({ blocks: [{ blockId: 'p1', text: 'New' }] });
    expect(
      new TextDecoder().decode(new OoxmlPackage(edited.document).part('word/document.xml'))
    ).toContain('w14:paraId="00000001"');
    const linked = zipFromParts({
      'word/document.xml': bytes(
        `<w:document xmlns:w="${WORD}"><w:body><w:p><w:hyperlink><w:r><w:t>Linked</w:t></w:r></w:hyperlink></w:p></w:body></w:document>`
      )
    });
    expect(() =>
      engine.apply(linked, [{ type: 'setTextBody', blockId: 'p1', text: 'New' }])
    ).toThrow();
  });

  test('searches selected table cells and marks split graphemes unsafe', () => {
    const engine = new DocxFormatEngine();
    const source = documentFixture();
    expect(engine.search(source, 'Cell', 't1')).toMatchObject({
      document: source,
      metadata: {
        textSearch: {
          matchCount: 1,
          replaceable: true,
          locations: [{ blockId: 'p11', startCharacter: 0, endCharacter: 4, replaceable: true }]
        }
      }
    });
    const combining = zipFromParts({
      'word/document.xml': bytes(
        `<w:document xmlns:w="${WORD}"><w:body><w:p><w:r><w:t>a\u0301</w:t></w:r></w:p></w:body></w:document>`
      )
    });
    expect(engine.search(combining, 'a').metadata).toMatchObject({
      textSearch: {
        matchCount: 1,
        replaceable: false,
        locations: [{ blockId: 'p1', replaceable: false }]
      }
    });
  });

  test('bulk replacement checks the exact baseline count and preserves unaffected parts', () => {
    const engine = new DocxFormatEngine();
    const source = documentFixture();
    expect(() =>
      engine.apply(source, [
        { type: 'replaceAllText', find: 'l', replacement: 'L', expectedMatches: 3 }
      ])
    ).toThrow();
    const result = engine.apply(source, [
      { type: 'replaceAllText', find: 'l', replacement: 'L', expectedMatches: 5 }
    ]);
    expect((result.metadata['blocks'] as Array<Record<string, unknown>>).slice(0, 2)).toMatchObject(
      [
        { blockId: 'p10', text: 'HeLLo\t worLd' },
        { blockId: 'p11', text: 'CeLL' }
      ]
    );
    expect([...new OoxmlPackage(result.document).part('custom/unknown.bin')]).toEqual([1, 2, 3]);
    const scoped = engine.apply(source, [
      { type: 'replaceAllText', find: 'l', replacement: 'L', expectedMatches: 3, blockIds: ['p10'] }
    ]);
    expect((scoped.metadata['blocks'] as Array<Record<string, unknown>>).slice(0, 2)).toMatchObject(
      [{ text: 'HeLLo\t worLd' }, { text: 'Cell' }]
    );
  });

  test('inserts paragraphs at an anchor and before the final section', () => {
    const engine = new DocxFormatEngine();
    const source = documentFixture();
    const result = engine.apply(source, [
      { type: 'insertParagraph', afterBlockId: 'p10', style: 'Heading1', text: 'Middle' },
      { type: 'insertParagraph', text: 'Last' }
    ]);
    const blocks = result.metadata['blocks'] as Array<Record<string, unknown>>;
    expect(blocks.map((block) => block['text']).filter((text) => text !== undefined)).toEqual([
      'Hello\t world',
      'Middle',
      'Cell',
      'Last'
    ]);
    expect(blocks[0]).toMatchObject({ blockId: 'p10' });
    expect(blocks[1]).toMatchObject({ style: 'Heading1', editable: true });
    const xml = new TextDecoder().decode(
      new OoxmlPackage(result.document).part('word/document.xml')
    );
    expect(xml.indexOf('Last')).toBeLessThan(xml.indexOf('<w:sectPr>'));
    expect([...new OoxmlPackage(result.document).part('custom/unknown.bin')]).toEqual([1, 2, 3]);
  });

  test('inserts into both empty and self-closing Word bodies', () => {
    const engine = new DocxFormatEngine();
    for (const body of ['<w:body></w:body>', '<w:body/>']) {
      const source = zipFromParts({
        'word/document.xml': bytes(`<w:document xmlns:w="${WORD}">${body}</w:document>`)
      });
      const result = engine.apply(source, [{ type: 'insertParagraph', text: 'First' }]);
      expect(result.metadata).toMatchObject({ blocks: [{ text: 'First', editable: true }] });
    }
  });

  test('deletes a paragraph but protects the last paragraph in a table cell', () => {
    const engine = new DocxFormatEngine();
    const source = documentFixture();
    expect(() => engine.apply(source, [{ type: 'deleteParagraph', blockId: 'p11' }])).toThrow();
    const result = engine.apply(source, [{ type: 'deleteParagraph', blockId: 'p10' }]);
    expect(
      (result.metadata['blocks'] as Array<Record<string, unknown>>).map((block) => block['blockId'])
    ).toEqual(['p11', 't1']);
  });

  test('inserts Word tables across pages with editable stable cell paragraphs', () => {
    const engine = new DocxFormatEngine();
    const result = engine.apply(documentFixture(), [
      { type: 'insertTable', afterBlockId: 'p10', rows: 2, columns: 3 }
    ]);
    const blocks = result.metadata['blocks'] as Array<Record<string, unknown>>;
    expect(blocks.filter((block) => block['type'] === 'table')).toMatchObject([
      { blockId: 't1', rows: 2, columns: 3 },
      { blockId: 't2', rows: 1, columns: 1 }
    ]);
    expect(blocks.filter((block) => block['table'] === 't1')).toHaveLength(6);
    expect(
      blocks.filter((block) => block['table'] === 't1').every((block) => block['editable'])
    ).toBe(true);
    const longTable = engine.apply(documentFixture(), [
      { type: 'insertTable', rows: 21, columns: 1 }
    ]);
    expect(
      (longTable.metadata['blocks'] as Array<Record<string, unknown>>).filter(
        (block) => block['table'] === 't2'
      )
    ).toHaveLength(21);
  });

  test('updates page size and margins without dropping other section attributes', () => {
    const engine = new DocxFormatEngine();
    const source = documentFixture();
    const result = engine.apply(source, [
      {
        type: 'setPageLayout',
        pageLayout: { pageSize: 'Letter', orientation: 'landscape', marginLeftPt: 36 }
      }
    ]);
    expect(result.metadata).toMatchObject({
      pageLayout: {
        pageSize: 'Letter',
        orientation: 'landscape',
        widthPt: 792,
        heightPt: 612,
        marginLeftPt: 36,
        marginRightPt: 90
      }
    });
    expect([...new OoxmlPackage(result.document).part('custom/unknown.bin')]).toEqual([1, 2, 3]);
    const xml = new TextDecoder().decode(
      new OoxmlPackage(result.document).part('word/document.xml')
    );
    expect(xml).toContain('w:code="9"');
    expect(xml).toContain('w:header="720"');
    expect(() =>
      engine.apply(source, [
        { type: 'setPageLayout', pageLayout: { marginLeftPt: 288, marginRightPt: 288 } }
      ])
    ).toThrow();
  });

  test('sets and restores the section text columns', () => {
    const engine = new DocxFormatEngine();
    const source = documentFixture();
    const result = engine.apply(source, [{ type: 'setPageLayout', pageLayout: { columns: 2 } }]);
    expect(result.metadata).toMatchObject({ pageLayout: { columns: 2 } });
    const xml = new TextDecoder().decode(
      new OoxmlPackage(result.document).part('word/document.xml')
    );
    expect(xml).toContain('w:num="2"');
    const restored = engine.apply(result.document, [
      { type: 'setPageLayout', pageLayout: { columns: 1 } }
    ]);
    expect(restored.metadata).toMatchObject({ pageLayout: { columns: 1 } });
    expect(
      new TextDecoder().decode(new OoxmlPackage(restored.document).part('word/document.xml'))
    ).toContain('w:num="1"');
    expect(() =>
      engine.apply(source, [{ type: 'setPageLayout', pageLayout: { columns: 10 } }])
    ).toThrow(/page layout/);
  });

  test('adds page layout to a Word document without a section', () => {
    const engine = new DocxFormatEngine();
    const source = zipFromParts({
      'word/document.xml': bytes(`<w:document xmlns:w="${WORD}"><w:body/></w:document>`)
    });
    const result = engine.apply(source, [
      { type: 'setPageLayout', pageLayout: { pageSize: 'Letter' } }
    ]);
    expect(result.metadata).toMatchObject({ pageLayout: { pageSize: 'Letter', widthPt: 612 } });
  });

  test('reports paragraph spacing and alignment alongside inherited style properties', () => {
    const engine = new DocxFormatEngine();
    const source = zipFromParts({
      'word/document.xml': bytes(
        `<w:document xmlns:w="${WORD}"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/><w:spacing w:line="360" w:before="240" w:after="120"/><w:ind w:firstLineChars="200"/><w:jc w:val="both"/></w:pPr><w:r><w:t>Styled</w:t></w:r></w:p></w:body></w:document>`
      ),
      'word/styles.xml': bytes(
        `<w:styles xmlns:w="${WORD}"><w:style w:type="paragraph" w:styleId="Normal" w:default="1"><w:rPr><w:sz w:val="22"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading1"><w:basedOn w:val="Normal"/><w:rPr><w:b/></w:rPr></w:style></w:styles>`
      )
    });
    expect(engine.inspect(source).metadata).toMatchObject({
      blocks: [
        {
          style: 'Heading1',
          format: {
            fontSizePt: 11,
            bold: true,
            align: 'justify',
            lineSpacingPercent: 150,
            spaceBeforePt: 12,
            spaceAfterPt: 6,
            firstLineChars: 2
          }
        }
      ]
    });
  });

  test('sets and clears the paragraph left indent in characters', () => {
    const engine = new DocxFormatEngine();
    const source = zipFromParts({
      'word/document.xml': bytes(
        `<w:document xmlns:w="${WORD}"><w:body><w:p><w:r><w:t>缩进</w:t></w:r></w:p></w:body></w:document>`
      )
    });
    const indented = engine.apply(source, [
      { type: 'setParagraphStyle', blockId: 'p1', leftChars: 2 }
    ]);
    expect(indented.metadata).toMatchObject({ blocks: [{ format: { leftChars: 2 } }] });
    expect(
      new TextDecoder().decode(new OoxmlPackage(indented.document).part('word/document.xml'))
    ).toContain('w:leftChars="200"');
    const cleared = engine.apply(indented.document, [
      { type: 'setParagraphStyle', blockId: 'p1', leftChars: 0 }
    ]);
    expect(cleared.metadata).toMatchObject({ blocks: [{ format: { leftChars: 0 } }] });
    expect(() =>
      engine.apply(source, [{ type: 'setParagraphStyle', blockId: 'p1', leftChars: 21 }])
    ).toThrow(/paragraph formatting/);
  });

  test('inserts a horizontal line and clears it from a paragraph', () => {
    const engine = new DocxFormatEngine();
    const documentXml = (content: Uint8Array) =>
      new TextDecoder().decode(new OoxmlPackage(content).part('word/document.xml'));
    const source = zipFromParts({
      '[Content_Types].xml': contentTypes(),
      'word/document.xml': bytes(
        `<w:document xmlns:w="${WORD}" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"><w:body><w:p w14:paraId="00000001"><w:r><w:t>上方</w:t></w:r></w:p></w:body></w:document>`
      )
    });
    const divided = engine.apply(source, [
      { type: 'insertParagraph', text: '', afterBlockId: 'p1', border: 'horizontal' }
    ]);
    // The line is an empty paragraph carrying a single bottom border.
    expect(documentXml(divided.document)).toContain('<w:pBdr><w:bottom w:val="single"');
    expect(divided.metadata).toMatchObject({
      blocks: [
        { text: '上方' },
        { text: '', format: { border: 'horizontal' } },
        { text: '', format: {} }
      ]
    });

    // setParagraphStyle adds and removes the border on an existing paragraph.
    const ruled = engine.apply(source, [
      { type: 'setParagraphStyle', blockId: 'p1', border: 'horizontal' }
    ]);
    expect(ruled.metadata).toMatchObject({ blocks: [{ format: { border: 'horizontal' } }] });
    const cleared = engine.apply(ruled.document, [
      { type: 'setParagraphStyle', blockId: 'p1', border: 'none' }
    ]);
    expect(cleared.metadata).toMatchObject({ blocks: [{ format: {} }] });
    expect(documentXml(cleared.document)).toContain('w:val="none"');

    // A line cannot carry text, and unknown border values are rejected.
    expect(() =>
      engine.apply(source, [
        { type: 'insertParagraph', text: 'x', afterBlockId: 'p1', border: 'horizontal' }
      ])
    ).toThrow(/paragraph insertion/);
    expect(() =>
      engine.apply(source, [
        // An unknown border value must be rejected at runtime.
        { type: 'setParagraphStyle', blockId: 'p1', border: 'double' }
      ])
    ).toThrow(/paragraph formatting/);
  });

  test.each([false, true])(
    'preserves other borders and extensions with an existing bottom: %s',
    (hasBottom) => {
      const engine = new DocxFormatEngine();
      const retained = [
        '<w:top w:val="double" w:sz="12"/>',
        '<w:left w:val="single"/>',
        '<w:right w:val="dashed"/>',
        '<w:between w:val="single"/>',
        '<ext:custom ext:value="keep"/>'
      ];
      const source = zipFromParts({
        '[Content_Types].xml': contentTypes(),
        'word/document.xml': bytes(
          `<w:document xmlns:w="${WORD}" xmlns:ext="urn:border-extension"><w:body><w:p><w:pPr><w:pBdr ext:owner="keep">${retained.slice(0, 2).join('')}${hasBottom ? '<w:bottom w:val="double" ext:detail="keep"/>' : ''}${retained.slice(2).join('')}</w:pBdr></w:pPr><w:r><w:t>边框</w:t></w:r></w:p></w:body></w:document>`
        )
      });
      let document = source;
      for (const border of ['horizontal', 'none'] as const) {
        const result = engine.apply(document, [
          { type: 'setParagraphStyle', blockId: 'p1', border }
        ]);
        const xml = new TextDecoder().decode(
          new OoxmlPackage(result.document).part('word/document.xml')
        );
        for (const markup of retained) expect(xml).toContain(markup);
        expect(xml).toContain('<w:pBdr ext:owner="keep">');
        if (hasBottom) expect(xml).toContain('ext:detail="keep"');
        expect(xml.match(/<w:bottom\b/g)).toHaveLength(1);
        expect(xml).toContain(`w:val="${border === 'horizontal' ? 'single' : 'none'}"`);
        expect(xml.indexOf('<w:left')).toBeLessThan(xml.indexOf('<w:bottom'));
        expect(xml.indexOf('<w:bottom')).toBeLessThan(xml.indexOf('<w:right'));
        document = result.document;
      }
    }
  );

  test('keeps one divider when splitting adjacent paragraphs and allows text after a terminal divider', () => {
    const engine = new DocxFormatEngine();
    const source = zipFromParts({
      '[Content_Types].xml': contentTypes(),
      'word/document.xml': bytes(
        `<w:document xmlns:w="${WORD}"><w:body><w:p><w:r><w:t>正文</w:t></w:r></w:p></w:body></w:document>`
      )
    });
    const inserted = engine.apply(source, [
      { type: 'insertParagraph', afterBlockId: 'p1', text: '', border: 'horizontal' }
    ]);
    const blocks = inserted.metadata['blocks'] as {
      blockId: string;
      text: string;
      format: { border?: string };
    }[];
    expect(blocks).toHaveLength(3);
    expect(blocks[1]!.format.border).toBe('horizontal');
    expect(blocks[2]!.format.border).toBeUndefined();
    const typed = engine.apply(inserted.document, [
      { type: 'setTextBody', blockId: blocks[2]!.blockId, text: '线后正文' }
    ]);
    expect(typed.metadata).toMatchObject({
      blocks: [{ text: '正文' }, { text: '' }, { text: '线后正文' }]
    });
    for (const index of [0, 1]) {
      const split = engine.apply(inserted.document, [
        {
          type: 'splitParagraph',
          blockId: blocks[index]!.blockId,
          start: [...blocks[index]!.text].length,
          count: 0,
          expectedText: blocks[index]!.text
        }
      ]);
      const splitBlocks = split.metadata['blocks'] as typeof blocks;
      expect(splitBlocks.filter((block) => block.format.border === 'horizontal')).toHaveLength(1);
      expect(splitBlocks[index + 1]!.format.border).toBeUndefined();
    }
    const middle = engine.apply(inserted.document, [
      { type: 'insertParagraph', afterBlockId: 'p1', text: '', border: 'horizontal' }
    ]);
    expect(middle.metadata['blocks']).toHaveLength(4);
  });

  test('places the paragraph border after pStyle when both apply', () => {
    const engine = new DocxFormatEngine();
    const source = zipFromParts({
      '[Content_Types].xml': contentTypes(),
      'word/document.xml': bytes(
        `<w:document xmlns:w="${WORD}"><w:body><w:p><w:r><w:t>标题</w:t></w:r></w:p></w:body></w:document>`
      ),
      'word/styles.xml': bytes(
        `<w:styles xmlns:w="${WORD}"><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style></w:styles>`
      )
    });
    const result = engine.apply(source, [
      { type: 'setParagraphStyle', blockId: 'p1', style: 'Heading1', border: 'horizontal' }
    ]);
    const xml = new TextDecoder().decode(
      new OoxmlPackage(result.document).part('word/document.xml')
    );
    // CT_PPr order: pStyle precedes pBdr.
    expect(xml.indexOf('<w:pStyle')).toBeLessThan(xml.indexOf('<w:pBdr'));
    expect(xml).toContain('<w:pBdr><w:bottom');
  });

  test('places a new border after numbering and before paragraph spacing', () => {
    const engine = new DocxFormatEngine();
    const numbering = '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>';
    const spacing = '<w:spacing w:after="120"/>';
    const source = zipFromParts({
      '[Content_Types].xml': contentTypes(),
      'word/document.xml': bytes(
        `<w:document xmlns:w="${WORD}"><w:body><w:p><w:pPr>${numbering}${spacing}</w:pPr><w:r><w:t>编号段落</w:t></w:r></w:p></w:body></w:document>`
      )
    });
    const result = engine.apply(source, [
      { type: 'setParagraphStyle', blockId: 'p1', border: 'horizontal' }
    ]);
    const xml = new TextDecoder().decode(
      new OoxmlPackage(result.document).part('word/document.xml')
    );
    expect(xml).toContain(numbering);
    expect(xml).toContain(spacing);
    expect(xml.indexOf('</w:numPr>')).toBeLessThan(xml.indexOf('<w:pBdr>'));
    expect(xml.indexOf('</w:pBdr>')).toBeLessThan(xml.indexOf('<w:spacing'));
    expect(result.metadata).toMatchObject({ blocks: [{ format: { border: 'horizontal' } }] });
  });

  test('sets and clears run character spacing in points', () => {
    const engine = new DocxFormatEngine();
    const source = zipFromParts({
      'word/document.xml': bytes(
        `<w:document xmlns:w="${WORD}"><w:body><w:p><w:r><w:t>字距</w:t></w:r></w:p></w:body></w:document>`
      )
    });
    const expanded = engine.apply(source, [
      { type: 'setRunStyle', blockId: 'p1', charSpacingPt: 2 }
    ]);
    expect(expanded.metadata).toMatchObject({
      blocks: [{ runs: [{ format: { charSpacingPt: 2 } }] }]
    });
    expect(
      new TextDecoder().decode(new OoxmlPackage(expanded.document).part('word/document.xml'))
    ).toContain('<w:spacing w:val="40"/>');
    const condensed = engine.apply(source, [
      { type: 'setRunStyle', blockId: 'p1', charSpacingPt: -1 }
    ]);
    expect(
      new TextDecoder().decode(new OoxmlPackage(condensed.document).part('word/document.xml'))
    ).toContain('<w:spacing w:val="-20"/>');
    expect(() =>
      engine.apply(source, [{ type: 'setRunStyle', blockId: 'p1', charSpacingPt: 200 }])
    ).toThrow(/setRunStyle/);
  });

  test('keeps Word attributes namespaced when an imported document uses the default namespace', () => {
    const engine = new DocxFormatEngine();
    const source = zipFromParts({
      '[Content_Types].xml': bytes(`<ct:Types xmlns:ct="${CONTENT_TYPES}"/>`),
      'word/_rels/document.xml.rels': bytes(`<pr:Relationships xmlns:pr="${PACKAGE_REL}"/>`),
      'word/document.xml': bytes(
        `<document xmlns="${WORD}"><body><p><r><t>Original</t></r></p></body></document>`
      )
    });
    const result = engine.apply(source, [
      { type: 'insertParagraph', afterBlockId: 'p1', style: 'Heading1', text: 'New' }
    ]);
    expect(result.metadata).toMatchObject({
      blocks: [{ text: 'Original' }, { text: 'New', style: 'Heading1' }]
    });
    const xml = new TextDecoder().decode(
      new OoxmlPackage(result.document).part('word/document.xml')
    );
    expect(xml).toContain(`xmlns:w="${WORD}"`);
    expect(xml).toContain('w:val="Heading1"');
    const packageFile = new OoxmlPackage(result.document);
    expect(new TextDecoder().decode(packageFile.part('[Content_Types].xml'))).toContain(
      '<ct:Override '
    );
    expect(new TextDecoder().decode(packageFile.part('word/_rels/document.xml.rels'))).toContain(
      '<pr:Relationship '
    );
  });

  test('sets paragraph format without rewriting text or unrelated package parts', () => {
    const engine = new DocxFormatEngine();
    const result = engine.apply(documentFixture(), [
      {
        type: 'setParagraphStyle',
        blockId: 'p10',
        style: 'Heading2',
        align: 'center',
        lineSpacingPercent: 150,
        spaceBeforePt: 12,
        spaceAfterPt: 6,
        firstLineChars: 2,
        bold: true,
        italic: false,
        underline: true,
        fontSizePt: 14,
        textColor: '#A1B2C3'
      }
    ]);
    expect((result.metadata['blocks'] as Array<Record<string, unknown>>)[0]).toMatchObject({
      text: 'Hello\t world',
      style: 'Heading2',
      format: {
        align: 'center',
        lineSpacingPercent: 150,
        spaceBeforePt: 12,
        spaceAfterPt: 6,
        firstLineChars: 2,
        bold: true,
        italic: false,
        underline: true,
        fontSizePt: 14,
        textColor: '#A1B2C3'
      }
    });
    expect([...new OoxmlPackage(result.document).part('custom/unknown.bin')]).toEqual([1, 2, 3]);
    const packageFile = new OoxmlPackage(result.document);
    expect(packageFile.has('word/styles.xml')).toBe(true);
    expect(result.metadata['styles']).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'Heading2' })])
    );
    expect(new TextDecoder().decode(packageFile.part('[Content_Types].xml'))).toContain(
      'PartName="/word/styles.xml"'
    );
    expect(new TextDecoder().decode(packageFile.part('word/_rels/document.xml.rels'))).toContain(
      'Target="styles.xml"'
    );
    expect(() =>
      engine.apply(documentFixture(), [
        { type: 'setParagraphStyle', blockId: 'p10', style: 'Unregistered' }
      ])
    ).toThrow();
  });

  test('stores distributed paragraph alignment and reads it back', () => {
    const engine = new DocxFormatEngine();
    const result = engine.apply(documentFixture(), [
      { type: 'setParagraphStyle', blockId: 'p10', align: 'distribute' }
    ]);
    expect((result.metadata['blocks'] as Array<Record<string, unknown>>)[0]).toMatchObject({
      format: { align: 'distribute' }
    });
    const xml = new TextDecoder().decode(
      new OoxmlPackage(result.document).part('word/document.xml')
    );
    expect(xml).toContain('w:val="distribute"');

    const justified = engine.apply(result.document, [
      { type: 'setParagraphStyle', blockId: 'p10', align: 'justify' }
    ]);
    expect((justified.metadata['blocks'] as Array<Record<string, unknown>>)[0]).toMatchObject({
      format: { align: 'justify' }
    });
    expect(
      new TextDecoder().decode(new OoxmlPackage(justified.document).part('word/document.xml'))
    ).toContain('w:val="both"');
  });

  test('sets whole-paragraph run font properties and rejects unsafe paragraphs', () => {
    const engine = new DocxFormatEngine();
    const result = engine.apply(documentFixture(), [
      {
        type: 'setRunStyle',
        blockId: 'p10',
        fontLatin: 'Arial',
        fontEa: '宋体',
        bold: false,
        textColor: '#224466'
      }
    ]);
    expect((result.metadata['blocks'] as Array<Record<string, unknown>>)[0]).toMatchObject({
      text: 'Hello\t world',
      runs: [
        { format: { fontLatin: 'Arial', fontEa: '宋体', bold: false, textColor: '#224466' } },
        { format: { fontLatin: 'Arial', fontEa: '宋体', bold: false, textColor: '#224466' } }
      ]
    });
    const linked = zipFromParts({
      'word/document.xml': bytes(
        `<w:document xmlns:w="${WORD}"><w:body><w:p><w:hyperlink><w:r><w:t>Link</w:t></w:r></w:hyperlink></w:p></w:body></w:document>`
      )
    });
    expect(() =>
      engine.apply(linked, [{ type: 'setRunStyle', blockId: 'p1', bold: true }])
    ).toThrow();
  });

  test('resets a run text color to the inherited color with none and clears theme overrides', () => {
    const engine = new DocxFormatEngine();
    const colored = engine.apply(documentFixture(), [
      { type: 'setRunStyle', blockId: 'p10', bold: true, textColor: '#224466' }
    ]);
    const coloredRuns = (colored.metadata['blocks'] as Array<Record<string, unknown>>)[0]![
      'runs'
    ] as Array<Record<string, unknown>>;
    expect(
      coloredRuns.some(
        (run) => (run['format'] as Record<string, unknown> | undefined)?.['textColor'] === '#224466'
      )
    ).toBe(true);

    // `none` removes direct `w:color` so the run inherits its style color instead
    // of overriding a colored heading with `w:val="auto"`.
    const reset = engine.apply(colored.document, [
      { type: 'setRunStyle', blockId: 'p10', textColor: 'none' }
    ]);
    const runs = (reset.metadata['blocks'] as Array<Record<string, unknown>>)[0]!['runs'] as Array<
      Record<string, unknown>
    >;
    for (const run of runs) {
      expect(run['format']).toMatchObject({ bold: true });
      expect((run['format'] as Record<string, unknown>)['textColor']).toBeUndefined();
    }
    const resetXml = new TextDecoder().decode(
      new OoxmlPackage(reset.document).part('word/document.xml')
    );
    expect(resetXml).not.toContain('<w:color');

    // Theme-colored runs must also lose w:themeColor / w:themeTint / w:themeShade
    // on both partial-range reset and explicit hex replacement.
    const themed = zipFromParts({
      '[Content_Types].xml': contentTypes(),
      'word/_rels/document.xml.rels': bytes(`<Relationships xmlns="${PACKAGE_REL}"/>`),
      'word/styles.xml': bytes(
        `<w:styles xmlns:w="${WORD}"><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:rPr><w:color w:val="1450B8"/></w:rPr></w:style></w:styles>`
      ),
      'word/document.xml': bytes(
        `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="${WORD}" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"><w:body><w:p w14:paraId="0000000A"><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:rPr><w:b/><w:color w:val="4472C4" w:themeColor="accent1" w:themeTint="55"/></w:rPr><w:t>ABC</w:t></w:r></w:p><w:p w14:paraId="0000000B"/></w:body></w:document>`
      )
    });
    const partialReset = engine.apply(themed, [
      {
        type: 'setRunStyle',
        blockId: 'p10',
        start: 1,
        count: 1,
        expectedText: 'B',
        textColor: 'none'
      },
      { type: 'setRunStyle', blockId: 'p11', textColor: 'none' }
    ]);
    const partialBlock = (partialReset.metadata['blocks'] as Array<Record<string, unknown>>)[0]!;
    expect(partialBlock['textBaseFormat']).toMatchObject({ textColor: '#1450B8' });
    expect(partialBlock['runs']).toEqual([
      { text: 'A', format: { bold: true, textColor: '#4472C4' } },
      { text: 'B', format: { bold: true } },
      { text: 'C', format: { bold: true, textColor: '#4472C4' } }
    ]);
    const partialXml = new TextDecoder().decode(
      new OoxmlPackage(partialReset.document).part('word/document.xml')
    );
    expect(partialXml).toContain(
      '<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">B</w:t></w:r>'
    );
    expect(partialXml).toContain('<w:p w14:paraId="0000000B"/>');

    const explicitHex = engine.apply(themed, [
      { type: 'setRunStyle', blockId: 'p10', textColor: '#FF0000' }
    ]);
    const explicitXml = new TextDecoder().decode(
      new OoxmlPackage(explicitHex.document).part('word/document.xml')
    );
    expect(explicitXml).toContain('<w:color w:val="FF0000"/>');
    expect(explicitXml).not.toContain('themeColor');
    expect(explicitXml).not.toContain('themeTint');

    // Adding an earlier-ordered run property alongside color removal or themed
    // replacement must not emit overlapping byte patches, and paired/aliased
    // tags must drop theme overrides cleanly.
    const pairedAndAliased = zipFromParts({
      '[Content_Types].xml': contentTypes(),
      'word/_rels/document.xml.rels': bytes(`<Relationships xmlns="${PACKAGE_REL}"/>`),
      'word/document.xml': bytes(
        `<?xml version="1.0" encoding="UTF-8"?><x:document xmlns:x="${WORD}"><x:body><x:p><x:r><x:rPr><x:color x:val="4472C4" x:themeColor="accent1" x:themeTint="55"></x:color></x:rPr><x:t>AB</x:t></x:r></x:p><x:p><x:r><x:rPr><x:color xmlns:w="urn:other" x:val="4472C4" x:themeColor="accent1" x:themeShade="80"><!-- keep --></x:color></x:rPr><x:t>CD</x:t></x:r></x:p></x:body></x:document>`
      )
    });
    const combinedReset = engine.apply(pairedAndAliased, [
      { type: 'setRunStyle', blockId: 'p1', bold: true, textColor: 'none' },
      {
        type: 'setRunStyle',
        blockId: 'p2',
        start: 0,
        count: 1,
        expectedText: 'C',
        bold: true,
        textColor: '#FF0000'
      }
    ]);
    const combinedXml = new TextDecoder().decode(
      new OoxmlPackage(combinedReset.document).part('word/document.xml')
    );
    expect(combinedXml).toContain('<x:rPr><x:b x:val="1"/></x:rPr>');
    expect(combinedXml).toContain(
      '<x:rPr><x:b x:val="1"/><x:color xmlns:w="urn:other" x:val="FF0000"><!-- keep --></x:color></x:rPr>'
    );
    expect(combinedXml).not.toContain('themeTint');
    expect(combinedXml).toContain(
      '<x:t xml:space="preserve">C</x:t></x:r><x:r><x:rPr><x:color xmlns:w="urn:other" x:val="4472C4" x:themeColor="accent1" x:themeShade="80"><!-- keep --></x:color></x:rPr><x:t xml:space="preserve">D</x:t>'
    );

    // Local xmlns:w rebinding on a default-namespace element, w14:textFill
    // overrides, themed shading clears, and un-splittable no-op runs must work.
    const w14 = 'http://schemas.microsoft.com/office/word/2010/wordml';
    const edgeDoc = zipFromParts({
      '[Content_Types].xml': contentTypes(),
      'word/_rels/document.xml.rels': bytes(`<Relationships xmlns="${PACKAGE_REL}"/>`),
      'word/styles.xml': bytes(
        `<w:styles xmlns:w="${WORD}"><w:style w:type="paragraph" w:styleId="Box"><w:name w:val="Box"/><w:rPr><w:shd w:val="clear" w:color="auto" w:fill="FFFF00"/></w:rPr></w:style></w:styles>`
      ),
      'word/document.xml': bytes(
        `<?xml version="1.0" encoding="UTF-8"?><document xmlns="${WORD}" xmlns:w14="${w14}"><body><p w14:paraId="00000001"><r><rPr><b xmlns:w="urn:ext" w:val="ignore"/><color w:val="FF0000"/><w14:textFill><w14:solidFill><w14:srgbClr w14:val="FF0000"/></w14:solidFill></w14:textFill></rPr><t>AB</t></r></p><p w14:paraId="00000002"><pPr><pStyle w:val="Box"/></pPr><r><rPr><shd w:val="clear" w:color="auto" w:fill="00FF00" w:themeFill="accent1" w:themeFillShade="80"/></rPr><t>CD</t></r><r><!-- keep --><t>EF</t></r></p></body></document>`
      )
    });
    const edgeResult = engine.apply(edgeDoc, [
      {
        type: 'setRunStyle',
        blockId: 'p1',
        start: 0,
        count: 1,
        expectedText: 'A',
        bold: false,
        textColor: 'none'
      },
      {
        type: 'setRunStyle',
        blockId: 'p2',
        start: 0,
        count: 2,
        expectedText: 'CD',
        shading: 'none'
      },
      {
        type: 'setRunStyle',
        blockId: 'p2',
        start: 3,
        count: 1,
        expectedText: 'F',
        textColor: 'none'
      }
    ]);
    const edgeBlocks = edgeResult.metadata['blocks'] as Array<Record<string, unknown>>;
    expect(edgeBlocks[0]!['runs']).toEqual([
      { text: 'A', format: { bold: false } },
      { text: 'B', format: { bold: true, textColor: '#FF0000' } }
    ]);
    expect(edgeBlocks[1]!['runs']).toEqual([
      { text: 'CD', format: { shading: 'none' } },
      { text: 'EF', format: {} }
    ]);
    const edgeXml = new TextDecoder().decode(
      new OoxmlPackage(edgeResult.document).part('word/document.xml')
    );
    expect(edgeXml).toContain(`xmlns:w0="${WORD}" w0:val="0"`);
    expect(edgeXml).not.toContain('themeFill');
    expect(edgeXml).toContain('<!-- keep --><t>EF</t>');
    expect(edgeXml.match(/w14:textFill/g)).toHaveLength(2);

    // Ancestor xmlns:w="urn:other" bindings must avoid unprefixed/colliding w:val
    // when creating new <rPr> elements on whole or split runs, and w:fill="auto"
    // with w:themeFill must not be reported as shading: 'none'.
    const ancestorNsDoc = zipFromParts({
      '[Content_Types].xml': contentTypes(),
      'word/_rels/document.xml.rels': bytes(`<Relationships xmlns="${PACKAGE_REL}"/>`),
      'word/document.xml': bytes(
        `<?xml version="1.0" encoding="UTF-8"?><document xmlns="${WORD}"><body><p xmlns:w="urn:other"/><p xmlns:w="urn:other"><r><t>AB</t></r><r><rPr><shd xmlns:w="${WORD}" w:val="clear" w:fill="auto" w:themeFill="accent1"/></rPr><t>CD</t></r></p></body></document>`
      )
    });
    const inspected = engine.inspect(ancestorNsDoc);
    const inspectedBlocks = inspected.metadata['blocks'] as Array<Record<string, unknown>>;
    expect(inspectedBlocks[1]!['runs']).toEqual([
      { text: 'AB', format: {} },
      { text: 'CD', format: {} }
    ]);
    const ancestorNsResult = engine.apply(ancestorNsDoc, [
      { type: 'setRunStyle', blockId: 'p1', textColor: '#112233' },
      {
        type: 'setRunStyle',
        blockId: 'p2',
        start: 0,
        count: 1,
        expectedText: 'A',
        textColor: '#445566'
      }
    ]);
    const ancestorNsBlocks = ancestorNsResult.metadata['blocks'] as Array<Record<string, unknown>>;
    expect(ancestorNsBlocks[1]!['runs']).toEqual([
      { text: 'A', format: { textColor: '#445566' } },
      { text: 'B', format: {} },
      { text: 'CD', format: {} }
    ]);
    const ancestorNsXml = new TextDecoder().decode(
      new OoxmlPackage(ancestorNsResult.document).part('word/document.xml')
    );
    expect(ancestorNsXml).toContain(`xmlns:w0="${WORD}" w0:val="112233"`);
    expect(ancestorNsXml).toContain(`xmlns:w0="${WORD}" w0:val="445566"`);

    // Cross-paragraph merges must not strip native theme or w14:textFill
    // overrides from untouched surviving tail runs.
    const mergeDoc = zipFromParts({
      '[Content_Types].xml': contentTypes(),
      'word/_rels/document.xml.rels': bytes(`<Relationships xmlns="${PACKAGE_REL}"/>`),
      'word/document.xml': bytes(
        `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="${WORD}" xmlns:w14="${w14}"><w:body><w:p w14:paraId="00000001"><w:r><w:t>AB</w:t></w:r></w:p><w:p w14:paraId="00000002"><w:r><w:rPr><w:color w:val="4472C4" w:themeColor="accent1" w:themeTint="55"/><w:shd w:val="clear" w:color="auto" w:fill="00FF00" w:themeFill="accent1"/><w14:textFill><w14:solidFill><w14:srgbClr w14:val="4472C4"/></w14:solidFill></w14:textFill></w:rPr><w:t>CD</w:t></w:r></w:p></w:body></w:document>`
      )
    });
    const merged = engine.apply(mergeDoc, [
      {
        type: 'replaceParagraphRange',
        ranges: [
          { blockId: 'p1', start: 1, end: 2, expectedText: 'AB' },
          { blockId: 'p2', start: 0, end: 1, expectedText: 'CD' }
        ],
        text: ''
      }
    ]);
    const mergedXml = new TextDecoder().decode(
      new OoxmlPackage(merged.document).part('word/document.xml')
    );
    expect(mergedXml).toContain('w:themeColor="accent1"');
    expect(mergedXml).toContain('w:themeTint="55"');
    expect(mergedXml).toContain('w:themeFill="accent1"');
    expect(mergedXml).toContain('<w14:textFill>');

    // Patterned shading with fill="auto" must not read back as shading: 'none'
    // and must survive cross-paragraph merges/deletes intact.
    const patternedDoc = zipFromParts({
      '[Content_Types].xml': contentTypes(),
      'word/_rels/document.xml.rels': bytes(`<Relationships xmlns="${PACKAGE_REL}"/>`),
      'word/document.xml': bytes(
        `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="${WORD}" xmlns:w14="${w14}"><w:body><w:p w14:paraId="00000001"><w:r><w:t>AB</w:t></w:r></w:p><w:p w14:paraId="00000002"><w:r><w:rPr><w:shd w:val="pct20" w:color="FF0000" w:fill="auto"/></w:rPr><w:t>CD</w:t></w:r></w:p></w:body></w:document>`
      )
    });
    const patternedInspected = engine.inspect(patternedDoc);
    const patternedBlocks = patternedInspected.metadata['blocks'] as Array<Record<string, unknown>>;
    expect(patternedBlocks[1]!['runs']).toEqual([{ text: 'CD', format: {} }]);
    const patternedMerged = engine.apply(patternedDoc, [
      {
        type: 'deleteParagraphRange',
        ranges: [
          { blockId: 'p1', start: 1, end: 2, expectedText: 'AB' },
          { blockId: 'p2', start: 0, end: 1, expectedText: 'CD' }
        ]
      }
    ]);
    const patternedXml = new TextDecoder().decode(
      new OoxmlPackage(patternedMerged.document).part('word/document.xml')
    );
    expect(patternedXml).toContain('<w:shd w:val="pct20" w:color="FF0000" w:fill="auto"/>');
  });

  test.each([false, true])(
    'removes theme color overrides on reset and replacement (partial selection: %s)',
    (partial) => {
      const source = new OoxmlPackage(documentFixture());
      const xml = new TextDecoder()
        .decode(source.part('word/document.xml'))
        .replace(
          '<w:r><w:t>Hello',
          '<w:r><w:rPr><w:b/><w:color w:val="4472C4" w:themeColor="accent1" w:themeTint = \'80\' w:themeShade="40" xmlns:ext="urn:test" ext:keep="yes"/></w:rPr><w:t>Hello'
        );
      const input = source.replace('word/document.xml', bytes(xml));
      const reset = new DocxFormatEngine().apply(input, [
        {
          type: 'setRunStyle',
          blockId: 'p10',
          textColor: 'none',
          ...(partial ? { start: 0, count: 5, expectedText: 'Hello' } : {})
        }
      ]);
      const resetSaved = new TextDecoder().decode(
        new OoxmlPackage(reset.document).part('word/document.xml')
      );
      expect(resetSaved).not.toContain('w:val="4472C4"');
      expect(resetSaved).not.toMatch(/w:theme(?:Color|Tint|Shade)/);
      expect(resetSaved).toContain('<w:b/>');
      const resetBlock = (reset.metadata['blocks'] as Array<Record<string, unknown>>)[0]!;
      expect(resetBlock['text']).toBe('Hello\t world');
      for (const run of resetBlock['runs'] as Array<{ format: Record<string, unknown> }>)
        expect(run.format.textColor).toBeUndefined();

      const replaced = new DocxFormatEngine().apply(input, [
        {
          type: 'setRunStyle',
          blockId: 'p10',
          textColor: '#FF0000',
          ...(partial ? { start: 0, count: 5, expectedText: 'Hello' } : {})
        }
      ]);
      const replacedSaved = new TextDecoder().decode(
        new OoxmlPackage(replaced.document).part('word/document.xml')
      );
      expect(replacedSaved).toContain('w:val="FF0000"');
      expect(replacedSaved).not.toMatch(/w:theme(?:Color|Tint|Shade)/);
      expect(replacedSaved).toContain('ext:keep="yes"');
      expect(replacedSaved).toContain('<w:b/>');
    }
  );
  test('writes and reads back each underline line style', () => {
    const engine = new DocxFormatEngine();
    const documentXml = (content: Uint8Array) =>
      new TextDecoder().decode(new OoxmlPackage(content).part('word/document.xml'));
    const styles = [
      'single',
      'double',
      'thick',
      'dotted',
      'dashed',
      'dotDash',
      'dotDotDash',
      'wave'
    ] as const;
    let source = documentFixture();
    for (const style of styles) {
      const result = engine.apply(source, [
        { type: 'setRunStyle', blockId: 'p10', underline: style }
      ]);
      expect(documentXml(result.document)).toContain(`<w:u w:val="${style}"/>`);
      // Single reads back as the legacy `true` flag; the others keep their style.
      const expected = style === 'single' ? true : style;
      const runs = (result.metadata['blocks'] as Array<Record<string, unknown>>)[0]![
        'runs'
      ] as Array<Record<string, unknown>>;
      expect(runs.length).toBeGreaterThan(0);
      for (const run of runs)
        expect((run['format'] as Record<string, unknown>)['underline']).toBe(expected);
      source = result.document;
    }
  });

  test('maps the boolean underline aliases and rejects unknown styles', () => {
    const engine = new DocxFormatEngine();
    const documentXml = (content: Uint8Array) =>
      new TextDecoder().decode(new OoxmlPackage(content).part('word/document.xml'));
    const on = engine.apply(documentFixture(), [
      { type: 'setRunStyle', blockId: 'p10', underline: true }
    ]);
    expect(documentXml(on.document)).toContain('<w:u w:val="single"/>');
    const onRuns = (on.metadata['blocks'] as Array<Record<string, unknown>>)[0]!['runs'] as Array<
      Record<string, unknown>
    >;
    for (const run of onRuns)
      expect((run['format'] as Record<string, unknown>)['underline']).toBe(true);
    const off = engine.apply(on.document, [
      { type: 'setRunStyle', blockId: 'p10', underline: false }
    ]);
    expect(documentXml(off.document)).toContain('<w:u w:val="none"/>');
    const offRuns = (off.metadata['blocks'] as Array<Record<string, unknown>>)[0]!['runs'] as Array<
      Record<string, unknown>
    >;
    for (const run of offRuns)
      expect((run['format'] as Record<string, unknown>)['underline']).toBe(false);
    expect(() =>
      engine.apply(documentFixture(), [
        // An unknown style must be rejected at runtime, not written.
        { type: 'setRunStyle', blockId: 'p10', underline: 'squiggly' }
      ])
    ).toThrow(/underline/);
  });

  test('keeps a style-inherited double underline in the paragraph base format', () => {
    const engine = new DocxFormatEngine();
    const styled = zipFromParts({
      '[Content_Types].xml': contentTypes(),
      'word/_rels/document.xml.rels': bytes(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`
      ),
      'word/styles.xml': bytes(
        `<w:styles xmlns:w="${WORD}"><w:docDefaults><w:rPrDefault><w:rPr><w:u w:val="double"/></w:rPr></w:rPrDefault></w:docDefaults><w:style w:type="paragraph" w:styleId="Heavy"><w:rPr><w:u w:val="dashDotHeavy"/></w:rPr></w:style></w:styles>`
      ),
      'word/document.xml': bytes(
        `<w:document xmlns:w="${WORD}" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"><w:body><w:p w14:paraId="0000000A"><w:r><w:t>Inherited</w:t></w:r></w:p></w:body></w:document>`
      )
    });
    // The docDefaults double underline survives into the paragraph base format
    // instead of collapsing to a boolean.
    expect(
      (engine.inspect(styled).metadata['blocks'] as Array<Record<string, unknown>>)[0]
    ).toMatchObject({ textBaseFormat: { underline: 'double' } });
  });

  test('scales characters horizontally and reads the percentage back', () => {
    const engine = new DocxFormatEngine();
    const result = engine.apply(documentFixture(), [
      { type: 'setRunStyle', blockId: 'p10', characterScale: 150 }
    ]);
    expect((result.metadata['blocks'] as Array<Record<string, unknown>>)[0]).toMatchObject({
      runs: [{ format: { characterScale: 150 } }, { format: { characterScale: 150 } }]
    });
    expect(
      new TextDecoder().decode(new OoxmlPackage(result.document).part('word/document.xml'))
    ).toContain('<w:w w:val="150"/>');

    const reset = engine.apply(result.document, [
      { type: 'setRunStyle', blockId: 'p10', characterScale: 100 }
    ]);
    expect(
      (reset.metadata['blocks'] as Array<Record<string, unknown>>)[0] as {
        runs: { format: Record<string, unknown> }[];
      }
    ).toMatchObject({ runs: [{ format: {} }, { format: {} }] });
    expect(() =>
      engine.apply(documentFixture(), [
        { type: 'setRunStyle', blockId: 'p10', characterScale: 900 }
      ])
    ).toThrow();
  });

  test('formats only the selected scalar range, preserving other runs', () => {
    const engine = new DocxFormatEngine();
    const result = engine.apply(documentFixture(), [
      { type: 'setRunStyle', blockId: 'p10', start: 1, count: 3, italic: true }
    ]);
    expect((result.metadata['blocks'] as Array<Record<string, unknown>>)[0]).toMatchObject({
      text: 'Hello\t world',
      runs: [
        { text: 'H', format: {} },
        { text: 'ell', format: { italic: true } },
        { text: 'o', format: {} },
        { text: '\t world', format: {} }
      ]
    });
    const xml = new TextDecoder().decode(
      new OoxmlPackage(result.document).part('word/document.xml')
    );
    expect(xml).toContain('<w:r><w:tab/><w:t xml:space="preserve"> world</w:t></w:r>');
  });

  test('range formatting spans runs but refuses a split grapheme', () => {
    const engine = new DocxFormatEngine();
    const result = engine.apply(documentFixture(), [
      { type: 'setRunStyle', blockId: 'p10', start: 4, count: 4, bold: true }
    ]);
    const runs = (result.metadata['blocks'] as Array<Record<string, unknown>>)[0]![
      'runs'
    ] as Array<{
      text: string;
      format: Record<string, unknown>;
    }>;
    expect(runs.map((run) => run.text).join('')).toBe('Hello\t world');
    expect(
      runs
        .filter((run) => run.format['bold'])
        .map((run) => run.text)
        .join('')
    ).toBe('o\t w');
    const combining = zipFromParts({
      'word/document.xml': bytes(
        `<w:document xmlns:w="${WORD}"><w:body><w:p><w:r><w:t>a\u0301</w:t></w:r></w:p></w:body></w:document>`
      )
    });
    expect(() =>
      engine.apply(combining, [
        { type: 'setRunStyle', blockId: 'p1', start: 0, count: 1, bold: true }
      ])
    ).toThrow();
  });

  test('keeps an imported custom style part byte-identical when it already defines the style', () => {
    const engine = new DocxFormatEngine();
    const source = zipFromParts({
      '[Content_Types].xml': bytes(
        `<Types xmlns="${CONTENT_TYPES}"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/custom/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>`
      ),
      'word/_rels/document.xml.rels': bytes(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId7" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="custom/styles.xml"/></Relationships>`
      ),
      'word/custom/styles.xml': bytes(
        `<w:styles xmlns:w="${WORD}"><w:style w:type="paragraph" w:styleId="Custom"><w:name w:val="Custom"/><w:rPr><w:color w:val="445566"/></w:rPr></w:style></w:styles>`
      ),
      'word/document.xml': bytes(
        `<w:document xmlns:w="${WORD}"><w:body><w:p><w:r><w:t>Original</w:t></w:r></w:p></w:body></w:document>`
      )
    });
    const result = engine.apply(source, [
      { type: 'setParagraphStyle', blockId: 'p1', style: 'Custom' }
    ]);
    expect(result.metadata).toMatchObject({
      blocks: [{ style: 'Custom', format: { textColor: '#445566' } }]
    });
    const originalPart = parseZip(source).entries.find(
      (entry) => entry.name === 'word/custom/styles.xml'
    );
    const updatedPart = parseZip(result.document).entries.find(
      (entry) => entry.name === 'word/custom/styles.xml'
    );
    expect(updatedPart?.localRecord).toEqual(originalPart?.localRecord);
  });

  test('composes a bounded Word report with one explicit title and populated table', () => {
    const engine = new DocxFormatEngine();
    const result = engine.compose(documentFixture(), {
      kind: 'docx',
      title: '报告',
      replaceExisting: true,
      pageLayout: { pageSize: 'A4', orientation: 'landscape', marginLeftPt: 54 },
      blocks: [
        { type: 'paragraph', style: 'Heading1', text: '报告', align: 'center', bold: true },
        { type: 'paragraph', style: 'Normal', text: '正文内容' },
        {
          type: 'table',
          rows: [
            ['姓名', '进度'],
            ['张三', '完成']
          ]
        }
      ]
    });
    const blocks = result.metadata['blocks'] as Array<Record<string, unknown>>;
    expect(blocks.filter((block) => block['text'] === '报告')).toHaveLength(1);
    expect(blocks.some((block) => block['text'] === 'Hello\t world')).toBe(false);
    expect(blocks).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'table', rows: 2, columns: 2 })])
    );
    expect(blocks.filter((block) => block['table'] === 't1').map((block) => block['text'])).toEqual(
      ['姓名', '进度', '张三', '完成']
    );
    expect(result.metadata).toMatchObject({
      pageLayout: { orientation: 'landscape', marginLeftPt: 54 }
    });
    expect([...new OoxmlPackage(result.document).part('custom/unknown.bin')]).toEqual([1, 2, 3]);
    expect(() =>
      engine.compose(documentFixture(), {
        kind: 'docx',
        title: 'Bad',
        blocks: [{ type: 'paragraph', text: 'x', unexpected: true }]
      })
    ).toThrow();
  });

  test('appends composed blocks without deleting original paragraphs', () => {
    const engine = new DocxFormatEngine();
    const result = engine.compose(documentFixture(), {
      kind: 'docx',
      title: 'Appendix',
      blocks: [{ type: 'paragraph', style: 'Normal', text: 'New section' }]
    });
    const texts = (result.metadata['blocks'] as Array<Record<string, unknown>>)
      .map((block) => block['text'])
      .filter((text) => typeof text === 'string');
    expect(texts).toEqual(['Hello\t world', 'Cell', 'Appendix', 'New section']);
    expect(() =>
      engine.compose(documentFixture(), {
        kind: 'docx',
        title: 'Bad table',
        blocks: [{ type: 'table', rows: [['A', 'B'], ['C']] }]
      })
    ).toThrow();
  });

  test('reports an empty section and a ragged table', () => {
    const engine = new DocxFormatEngine();
    const document = `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="${WORD}"><w:body>
  <w:p><w:r><w:t>封面</w:t></w:r></w:p>
  <w:p><w:pPr><w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:pPr></w:p>
  <w:p><w:r><w:t></w:t></w:r></w:p>
  <w:p><w:pPr><w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:pPr></w:p>
  <w:tbl>
    <w:tr><w:tc><w:p><w:r><w:t>甲</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>乙</w:t></w:r></w:p></w:tc></w:tr>
    <w:tr><w:tc><w:p><w:r><w:t>丙</w:t></w:r></w:p></w:tc></w:tr>
  </w:tbl>
  <w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>
</w:body></w:document>`;
    const inspected = engine.inspect(
      zipFromParts({
        '[Content_Types].xml': contentTypes(),
        'word/_rels/document.xml.rels': bytes(`<Relationships xmlns="${PACKAGE_REL}"/>`),
        'word/document.xml': bytes(document)
      })
    );
    expect(inspected.metadata['issues']).toEqual([
      { code: 'emptySection', index: 2 },
      { code: 'raggedTable', index: 1 }
    ]);
  });

  test('refuses a style that is not in a template style mapping', () => {
    const engine = new DocxFormatEngine();
    const notice = readFileSync(
      new URL(
        '../../packages/plugins/src/modules/office/kernel/templates/notice.docx',
        import.meta.url
      )
    );
    expect(() =>
      engine.compose(notice, {
        kind: 'docx',
        title: '通知',
        replaceExisting: true,
        blocks: [{ type: 'paragraph', style: 'Heading4', text: '通知' }]
      })
    ).toThrow(/样式 Heading4 不在这份文档的样式映射里/);
    const written = engine.compose(notice, {
      kind: 'docx',
      title: '通知',
      replaceExisting: true,
      blocks: [
        { type: 'paragraph', style: 'Heading1', text: '通知' },
        { type: 'paragraph', style: 'List1', text: '事项' }
      ]
    });
    const styles = new TextDecoder().decode(
      new OoxmlPackage(written.document).part('word/styles.xml')
    );
    expect(styles).toContain('styleId="List1"');
    expect(styles).not.toContain('styleId="Heading4"');
    const before = engine.inspect(notice).metadata['styleParts'] as Record<string, string>;
    expect(before['word/styles.xml']).toMatch(/^[0-9a-f]{64}$/);
    expect(engine.inspect(written.document).metadata['styleParts']).toEqual(before);
  });
});

test('drops stale column widths when the requested count changes', () => {
  // A themed section ships one `w:col` sized to the whole text width. Raising
  // `num` alone would leave column 1 taking every point and column 2 zero-wide,
  // so the two-column command must drop the explicit widths.
  const engine = new DocxFormatEngine();
  const themed = engine.create('栏', 'plain').document;
  const two = engine.apply(themed, [
    { type: 'setPageLayout', pageLayout: { columns: 2 } }
  ]).document;
  const xml = new TextDecoder().decode(new OoxmlPackage(two).part('word/document.xml'));
  const sections = [...xml.matchAll(/<w:cols\b[^>]*>/g)].map((match) => match[0]);
  const last = sections.at(-1)!;
  expect(last).toContain('w:num="2"');
  // The trailing section no longer carries a single whole-width `w:col`.
  const tail = xml.slice(xml.lastIndexOf('<w:sectPr'));
  expect(tail).not.toContain('<w:col ');
  expect(engine.inspect(two).metadata).toMatchObject({ pageLayout: { columns: 2 } });
  // Going back to one column is also consistent: no widths remain.
  const one = engine.apply(two, [{ type: 'setPageLayout', pageLayout: { columns: 1 } }]).document;
  expect(new TextDecoder().decode(new OoxmlPackage(one).part('word/document.xml'))).toContain(
    'w:num="1"'
  );
});

test('adds text columns inside a self-closing section exactly once', () => {
  const engine = new DocxFormatEngine();
  const source = zipFromParts({
    'word/document.xml': bytes(
      `<w:document xmlns:w="${WORD}"><w:body><w:p/><w:sectPr/></w:body></w:document>`
    )
  });
  const result = engine.apply(source, [{ type: 'setPageLayout', pageLayout: { columns: 2 } }]);
  const xml = new TextDecoder().decode(new OoxmlPackage(result.document).part('word/document.xml'));
  expect(xml.match(/<w:cols\b/g)).toHaveLength(1);
  expect(xml).toMatch(/<w:sectPr>.*<w:cols w:num="2"\/><\/w:sectPr>/);
  expect(engine.inspect(result.document).metadata).toMatchObject({ pageLayout: { columns: 2 } });
});
