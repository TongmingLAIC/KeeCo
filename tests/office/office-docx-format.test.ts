import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { parseZip, zipFromParts } from '@keeco/office-kernel';
import { mergeWordText } from '@keeco/office/word-merge';
import { DocxFormatEngine, rebaseWordCommands } from '../../packages/office/src/docx-format.js';
import { OoxmlPackage } from '../../packages/office/src/ooxml-package.js';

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
  test('never applies an outstanding edit to a replacement paragraph with the same text', () => {
    const engine = new DocxFormatEngine();
    const insert = { type: 'insertParagraph', text: '原文' };
    const original = engine.apply(documentFixture(), [insert]).document;
    const last = (engine.inspect(original).metadata.blocks as { blockId: string }[]).at(
      -1
    )!.blockId;
    const deleted = engine.apply(original, [{ type: 'deleteParagraph', blockId: last }]).document;
    const changed = engine.apply(deleted, [insert]).document;
    expect(
      rebaseWordCommands(original, changed, [{ type: 'setTextBody', blockId: last, text: '替换' }])
    ).toBeUndefined();
    expect(
      (engine.inspect(changed).metadata.blocks as { blockId: string }[]).at(-1)!.blockId
    ).not.toBe(last);
  });

  test('maps Unicode offsets across independent changes and refuses ambiguous alignment', () => {
    const base = '甲😀乙丙丁戊';
    expect(mergeWordText(base, '甲😀乙C丁戊', '改😀乙丙丁尾')).toBe('改😀乙C丁尾');
    expect(mergeWordText(base, '甲😀乙C丁戊', '甲😀乙D丁戊')).toBeUndefined();
    expect(mergeWordText('甲乙', '甲人乙', '甲机乙')).toBeUndefined();
    expect(mergeWordText('甲甲甲', '甲甲', '甲乙甲')).toBeUndefined();
    expect(mergeWordText('甲乙', '甲丙乙', '甲丙乙')).toBe('甲丙乙');
  });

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

  test('reads a phonetic guide as base text only and exposes the annotation', () => {
    const engine = new DocxFormatEngine();
    const source = zipFromParts({
      'word/document.xml': bytes(
        `<w:document xmlns:w="${WORD}"><w:body><w:p><w:ruby><w:rubyPr><w:rubyAlign w:val="center"/><w:hps w:val="0"/><w:hpsRaise w:val="0"/><w:hpsBaseText w:val="0"/><w:lid w:val="zh-CN"/></w:rubyPr><w:rt><w:r><w:t>wén zì</w:t></w:r></w:rt><w:rubyBase><w:r><w:t>文字</w:t></w:r></w:rubyBase></w:ruby><w:r><w:t>末尾</w:t></w:r></w:p></w:body></w:document>`
      )
    });
    const block = (engine.inspect(source).metadata['blocks'] as Array<Record<string, unknown>>)[0]!;
    expect(block['text']).toBe('文字末尾');
    expect(block['editable']).toBe(false);
    expect(block['ruby']).toEqual([{ text: '文字', rubyText: 'wén zì', start: 0 }]);
  });

  test('applies and removes a phonetic guide over one run', () => {
    const engine = new DocxFormatEngine();
    const source = zipFromParts({
      'word/document.xml': bytes(
        `<w:document xmlns:w="${WORD}"><w:body><w:p w14:paraId="00000001" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"><w:r><w:t>文字</w:t></w:r></w:p></w:body></w:document>`
      )
    });
    const applied = engine.apply(source, [
      {
        type: 'setRuby',
        blockId: 'p1',
        start: 0,
        count: 2,
        expectedText: '文字',
        rubyText: 'wén zì'
      }
    ]);
    const xml = new TextDecoder().decode(
      new OoxmlPackage(applied.document).part('word/document.xml')
    );
    expect(xml).toMatch(/<w:r[^>]*><w:ruby>/);
    expect(xml).toContain('<w:hps w:val="11"/>');
    expect(xml).toContain('<w:hpsBaseText w:val="22"/>');
    expect(xml).toContain('<w:rubyBase><w:r><w:t>文字</w:t></w:r></w:rubyBase>');
    const readback = (
      engine.inspect(applied.document).metadata['blocks'] as Array<Record<string, unknown>>
    )[0]!;
    expect(readback['text']).toBe('文字');
    expect(readback['ruby']).toEqual([{ text: '文字', rubyText: 'wén zì', start: 0 }]);

    const removed = engine.apply(applied.document, [
      { type: 'setRuby', blockId: 'p1', start: 0, count: 2, rubyText: null }
    ]);
    const removedXml = new TextDecoder().decode(
      new OoxmlPackage(removed.document).part('word/document.xml')
    );
    expect(removedXml).not.toContain('<w:ruby>');
    expect(removedXml).toMatch(/<w:r[^>]*><w:t>文字<\/w:t><\/w:r>/);
    expect(
      (engine.inspect(removed.document).metadata['blocks'] as Array<Record<string, unknown>>)[0]![
        'editable'
      ]
    ).toBe(true);
  });

  test('rejects a phonetic range that does not cover exactly one run', () => {
    const engine = new DocxFormatEngine();
    const source = zipFromParts({
      'word/document.xml': bytes(
        `<w:document xmlns:w="${WORD}"><w:body><w:p><w:r><w:t>ABCD</w:t></w:r></w:p></w:body></w:document>`
      )
    });
    expect(() =>
      engine.apply(source, [{ type: 'setRuby', blockId: 'p1', start: 1, count: 2, rubyText: 'x' }])
    ).toThrow(/phonetic guides must cover exactly one run/i);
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

  test('keeps a populated table and subsequent paragraphs in order under the same heading', () => {
    const engine = new DocxFormatEngine();
    const result = engine.apply(documentFixture(), [
      { type: 'insertParagraph', afterBlockId: 'p10', text: '选择依据' },
      {
        type: 'insertTable',
        afterBlockId: 'p10',
        rows: [
          ['方式', '权衡'],
          ['A & B', '<成本>']
        ]
      },
      { type: 'insertParagraph', text: '附录' },
      { type: 'insertParagraph', afterBlockId: 'p10', text: '小结' }
    ]);
    const blocks = engine.inspect(result.document).metadata.blocks as Array<
      Record<string, unknown>
    >;
    expect(blocks.map((block) => block.text).filter(Boolean)).toEqual([
      'Hello\t world',
      '选择依据',
      '方式',
      '权衡',
      'A & B',
      '<成本>',
      '小结',
      'Cell',
      '附录'
    ]);
    expect(blocks.filter((block) => block.table === 't1' && block.editable)).toHaveLength(4);
    expect(new Set(blocks.map((block) => block.blockId)).size).toBe(blocks.length);
  });

  test('refuses malformed or nested populated tables before saving the batch', () => {
    const engine = new DocxFormatEngine();
    const source = documentFixture();
    for (const table of [
      { rows: [] },
      { rows: [[]] },
      { rows: [['a'], ['b', 'c']] },
      { rows: [[1]] },
      { rows: [['\u0000']] },
      { rows: [['a']], columns: 1 },
      { rows: [['a']], afterBlockId: 'p11' }
    ])
      expect(() =>
        engine.apply(source, [
          { type: 'insertParagraph', text: '未保存' },
          { type: 'insertTable', ...table }
        ])
      ).toThrow(/Word table|columns/);
    expect(engine.inspect(source).metadata.blocks).toHaveLength(3);
  });

  test('fills and vertically aligns a Word table cell, and clears both', () => {
    const engine = new DocxFormatEngine();
    const cellOf = (metadata: Record<string, unknown>) =>
      (
        (metadata['blocks'] as Array<Record<string, unknown>>).find(
          (block) => block['blockId'] === 't1'
        )!['cells'] as Array<Record<string, unknown>>
      )[0]!;
    const filled = engine.apply(documentFixture(), [
      { type: 'setTableCellStyle', blockId: 'p11', background: '#FFCC00', verticalAlign: 'center' }
    ]);
    expect(cellOf(filled.metadata)).toMatchObject({
      background: 'FFCC00',
      verticalAlign: 'middle'
    });
    // Re-applying the alignment alone keeps the fill; clearing the fill keeps it too.
    const aligned = engine.apply(filled.document, [
      { type: 'setTableCellStyle', blockId: 'p11', verticalAlign: 'bottom' }
    ]);
    expect(cellOf(aligned.metadata)).toMatchObject({
      background: 'FFCC00',
      verticalAlign: 'bottom'
    });
    const cleared = engine.apply(aligned.document, [
      { type: 'setTableCellStyle', blockId: 'p11', background: 'none' }
    ]);
    const clearedCell = cellOf(cleared.metadata);
    expect(clearedCell['background']).toBeUndefined();
    expect(clearedCell['verticalAlign']).toBe('bottom');
    // The cell paragraph stays editable after styling.
    const cellParagraph = (cleared.metadata['blocks'] as Array<Record<string, unknown>>).find(
      (block) => block['blockId'] === 'p11'
    )!;
    expect(cellParagraph['editable']).toBe(true);
  });

  test('hides a Word table cell end mark, and shows it again', () => {
    const engine = new DocxFormatEngine();
    const cellOf = (metadata: Record<string, unknown>) =>
      (
        (metadata['blocks'] as Array<Record<string, unknown>>).find(
          (block) => block['blockId'] === 't1'
        )!['cells'] as Array<Record<string, unknown>>
      )[0]!;
    const hidden = engine.apply(documentFixture(), [
      { type: 'setTableCellStyle', blockId: 'p11', hideMark: true }
    ]);
    expect(cellOf(hidden.metadata)['hideMark']).toBe(true);
    expect(new TextDecoder().decode(hidden.document)).toContain('<w:hideMark w:val="1"/>');
    const shown = engine.apply(hidden.document, [
      { type: 'setTableCellStyle', blockId: 'p11', hideMark: false }
    ]);
    expect(cellOf(shown.metadata)['hideMark']).toBeUndefined();
    expect(new TextDecoder().decode(shown.document)).not.toContain('hideMark');
  });

  test('shrinks a Word table cell text to fit, and clears it', () => {
    const engine = new DocxFormatEngine();
    const cellOf = (metadata: Record<string, unknown>) =>
      (
        (metadata['blocks'] as Array<Record<string, unknown>>).find(
          (block) => block['blockId'] === 't1'
        )!['cells'] as Array<Record<string, unknown>>
      )[0]!;
    const fitted = engine.apply(documentFixture(), [
      { type: 'setTableCellStyle', blockId: 'p11', fitText: true }
    ]);
    expect(cellOf(fitted.metadata)['fitText']).toBe(true);
    const xml = new TextDecoder().decode(fitted.document);
    expect(xml).toContain('<w:tcFitText w:val="1"/>');
    const cleared = engine.apply(fitted.document, [
      { type: 'setTableCellStyle', blockId: 'p11', fitText: false }
    ]);
    expect(cellOf(cleared.metadata)['fitText']).toBeUndefined();
    expect(new TextDecoder().decode(cleared.document)).not.toContain('tcFitText');
  });

  test('fills a whole Word table and clears the fill', () => {
    const engine = new DocxFormatEngine();
    const tableOf = (metadata: Record<string, unknown>) =>
      (metadata['blocks'] as Array<Record<string, unknown>>).find(
        (block) => block['blockId'] === 't1'
      )!;
    const filled = engine.apply(documentFixture(), [
      { type: 'setTableShading', blockId: 'p11', background: '#DDEEFF' }
    ]);
    expect(tableOf(filled.metadata)).toMatchObject({ background: 'DDEEFF' });
    const cleared = engine.apply(filled.document, [
      { type: 'setTableShading', blockId: 'p11', background: 'none' }
    ]);
    expect(tableOf(cleared.metadata)['background']).toBeUndefined();
    expect(() =>
      engine.apply(documentFixture(), [
        { type: 'setTableShading', blockId: 'p10', background: '#FFFFFF' }
      ])
    ).toThrow(/inside a Word table/);
    expect(() =>
      engine.apply(documentFixture(), [
        { type: 'setTableShading', blockId: 'p11', background: 'blue' }
      ])
    ).toThrow(/table shading needs/);
  });

  test('toggles Word table autofit between content sizing and a fixed grid', () => {
    const engine = new DocxFormatEngine();
    const tableOf = (metadata: Record<string, unknown>) =>
      (metadata['blocks'] as Array<Record<string, unknown>>).find(
        (block) => block['blockId'] === 't1'
      )!;
    const auto = engine.apply(documentFixture(), [
      { type: 'setTableAutofit', blockId: 'p11', autofit: true }
    ]);
    expect(tableOf(auto.metadata)).toMatchObject({ autofit: true });
    const fixed = engine.apply(auto.document, [
      { type: 'setTableAutofit', blockId: 'p11', autofit: false }
    ]);
    expect(tableOf(fixed.metadata)).toMatchObject({ autofit: false });
    expect(() =>
      engine.apply(documentFixture(), [{ type: 'setTableAutofit', blockId: 'p10', autofit: true }])
    ).toThrow(/inside a Word table/);
    expect(() =>
      engine.apply(documentFixture(), [{ type: 'setTableAutofit', blockId: 'p11', autofit: 'yes' }])
    ).toThrow(/table autofit needs/);
  });

  test('aligns and indents a Word table, and clears the indent', () => {
    const engine = new DocxFormatEngine();
    const tableOf = (metadata: Record<string, unknown>) =>
      (metadata['blocks'] as Array<Record<string, unknown>>).find(
        (block) => block['blockId'] === 't1'
      )!;
    const aligned = engine.apply(documentFixture(), [
      { type: 'setTableLayout', blockId: 'p11', align: 'center', indentPt: 18 }
    ]);
    expect(tableOf(aligned.metadata)).toMatchObject({ align: 'center', indentPt: 18 });
    const cleared = engine.apply(aligned.document, [
      { type: 'setTableLayout', blockId: 'p11', indentPt: 0 }
    ]);
    const clearedTable = tableOf(cleared.metadata);
    expect(clearedTable['align']).toBe('center');
    expect(clearedTable['indentPt']).toBeUndefined();
    expect(() =>
      engine.apply(documentFixture(), [{ type: 'setTableLayout', blockId: 'p10', align: 'center' }])
    ).toThrow(/inside a Word table/);
    expect(() =>
      engine.apply(documentFixture(), [{ type: 'setTableLayout', blockId: 'p11', indentPt: 5000 }])
    ).toThrow(/table layout needs/);
  });

  test('resizes one Word table grid column', () => {
    const engine = new DocxFormatEngine();
    const tableOf = (metadata: Record<string, unknown>) =>
      (metadata['blocks'] as Array<Record<string, unknown>>).find(
        (block) => block['blockId'] === 't1'
      )!;
    // The fixture table has a single grid column; resize it and read the width back.
    const resized = engine.apply(documentFixture(), [
      { type: 'setTableColumnWidth', blockId: 'p11', column: 0, widthPt: 120 }
    ]);
    expect(tableOf(resized.metadata)['gridWidthsPt']).toEqual([120]);
    expect(() =>
      engine.apply(documentFixture(), [
        { type: 'setTableColumnWidth', blockId: 'p11', column: 5, widthPt: 120 }
      ])
    ).toThrow(/column is invalid/);
    expect(() =>
      engine.apply(documentFixture(), [
        { type: 'setTableColumnWidth', blockId: 'p10', column: 0, widthPt: 120 }
      ])
    ).toThrow(/inside a Word table/);
    expect(() =>
      engine.apply(documentFixture(), [
        { type: 'setTableColumnWidth', blockId: 'p11', column: 0, widthPt: 0 }
      ])
    ).toThrow(/column width needs/);
  });

  test('repeats a Word table row as a header and keeps it from splitting', () => {
    const engine = new DocxFormatEngine();
    const rowOf = (metadata: Record<string, unknown>) =>
      (metadata['blocks'] as Array<Record<string, unknown>>).find(
        (block) => block['blockId'] === 't1'
      )!['rowStyles'] as Array<Record<string, unknown>> | undefined;
    const styled = engine.apply(documentFixture(), [
      { type: 'setTableRowStyle', blockId: 'p11', repeatHeader: true, cantSplit: true }
    ]);
    expect(rowOf(styled.metadata)).toEqual([{ row: 0, repeatHeader: true, cantSplit: true }]);
    const cleared = engine.apply(styled.document, [
      { type: 'setTableRowStyle', blockId: 'p11', repeatHeader: false, cantSplit: false }
    ]);
    expect(rowOf(cleared.metadata)).toEqual([{ row: 0, repeatHeader: false, cantSplit: false }]);
    // A body paragraph has no row to style.
    expect(() =>
      engine.apply(documentFixture(), [
        { type: 'setTableRowStyle', blockId: 'p10', repeatHeader: true }
      ])
    ).toThrow(/inside a Word table cell/);
    expect(() =>
      engine.apply(documentFixture(), [
        { type: 'setTableRowStyle', blockId: 'p11', repeatHeader: 'yes' }
      ])
    ).toThrow(/row style needs/);
  });

  test('sets and clears a Word table row height with its rule', () => {
    const engine = new DocxFormatEngine();
    const rowOf = (metadata: Record<string, unknown>) =>
      (metadata['blocks'] as Array<Record<string, unknown>>).find(
        (block) => block['blockId'] === 't1'
      )!['rowStyles'] as Array<Record<string, unknown>> | undefined;
    const sized = engine.apply(documentFixture(), [
      { type: 'setTableRowStyle', blockId: 'p11', rowHeightPt: 36, heightRule: 'exact' }
    ]);
    expect(rowOf(sized.metadata)).toEqual([{ row: 0, heightPt: 36, heightRule: 'exact' }]);
    // A later repeat-header edit keeps the existing height.
    const both = engine.apply(sized.document, [
      { type: 'setTableRowStyle', blockId: 'p11', repeatHeader: true }
    ]);
    expect(rowOf(both.metadata)).toEqual([
      { row: 0, repeatHeader: true, heightPt: 36, heightRule: 'exact' }
    ]);
    const cleared = engine.apply(sized.document, [
      { type: 'setTableRowStyle', blockId: 'p11', rowHeightPt: 0 }
    ]);
    expect(rowOf(cleared.metadata)).toBeUndefined();
    expect(() =>
      engine.apply(documentFixture(), [
        { type: 'setTableRowStyle', blockId: 'p11', rowHeightPt: -1 }
      ])
    ).toThrow(/row style needs/);
    expect(() =>
      engine.apply(documentFixture(), [
        { type: 'setTableRowStyle', blockId: 'p11', heightRule: 'exact' }
      ])
    ).toThrow(/row style needs/);
  });

  test('deletes a whole Word table and keeps the surrounding body', () => {
    const engine = new DocxFormatEngine();
    const blocks = (metadata: Record<string, unknown>) =>
      metadata['blocks'] as Array<Record<string, unknown>>;
    const deleted = engine.apply(documentFixture(), [{ type: 'deleteTable', blockId: 'p11' }]);
    expect(blocks(deleted.metadata).some((block) => block['blockId'] === 't1')).toBe(false);
    // The body paragraph before the table survives.
    expect(blocks(deleted.metadata).some((block) => block['blockId'] === 'p10')).toBe(true);
    expect(() =>
      engine.apply(documentFixture(), [{ type: 'deleteTable', blockId: 'p10' }])
    ).toThrow(/inside a Word table/);
    expect(() =>
      engine.apply(documentFixture(), [{ type: 'deleteTable', blockId: 'table' }])
    ).toThrow(/table deletion needs/);
  });

  test('pads a Word table cell with an inner margin on every edge', () => {
    const engine = new DocxFormatEngine();
    const cellOf = (metadata: Record<string, unknown>) =>
      (
        (metadata['blocks'] as Array<Record<string, unknown>>).find(
          (block) => block['blockId'] === 't1'
        )!['cells'] as Array<Record<string, unknown>>
      )[0]!;
    const padded = engine.apply(documentFixture(), [
      { type: 'setTableCellStyle', blockId: 'p11', cellMarginPt: 5 }
    ]);
    expect(cellOf(padded.metadata)).toMatchObject({ cellMarginPt: 5 });
    // Re-applying the margin alone keeps the paragraph editable and the text intact.
    const paragraph = (padded.metadata['blocks'] as Array<Record<string, unknown>>).find(
      (block) => block['blockId'] === 'p11'
    )!;
    expect(paragraph['editable']).toBe(true);
    const cleared = engine.apply(padded.document, [
      { type: 'setTableCellStyle', blockId: 'p11', cellMarginPt: 0 }
    ]);
    expect(cellOf(cleared.metadata)).toMatchObject({ cellMarginPt: 0 });
    expect(() =>
      engine.apply(documentFixture(), [
        { type: 'setTableCellStyle', blockId: 'p11', cellMarginPt: 400 }
      ])
    ).toThrow(/cell style needs/);
  });

  test('rotates a Word table cell text direction', () => {
    const engine = new DocxFormatEngine();
    const cellOf = (metadata: Record<string, unknown>) =>
      (
        (metadata['blocks'] as Array<Record<string, unknown>>).find(
          (block) => block['blockId'] === 't1'
        )!['cells'] as Array<Record<string, unknown>>
      )[0]!;
    const rotated = engine.apply(documentFixture(), [
      { type: 'setTableCellStyle', blockId: 'p11', textDirection: 'tbRl' }
    ]);
    expect(cellOf(rotated.metadata)).toMatchObject({ textDirection: 'tbRl' });
    const restored = engine.apply(rotated.document, [
      { type: 'setTableCellStyle', blockId: 'p11', textDirection: 'lrTb' }
    ]);
    expect(cellOf(restored.metadata)).toMatchObject({ textDirection: 'lrTb' });
    expect(() =>
      engine.apply(documentFixture(), [
        { type: 'setTableCellStyle', blockId: 'p11', textDirection: 'sideways' }
      ])
    ).toThrow(/cell style needs/);
  });

  test('rejects table cell styling on a body paragraph and invalid values', () => {
    const engine = new DocxFormatEngine();
    // p10 is the body "Hello" paragraph, not inside a table.
    expect(() =>
      engine.apply(documentFixture(), [
        { type: 'setTableCellStyle', blockId: 'p10', background: '#FFFFFF' }
      ])
    ).toThrow(/inside a Word table cell/);
    expect(() =>
      engine.apply(documentFixture(), [
        // No background or verticalAlign supplied.
        { type: 'setTableCellStyle', blockId: 'p11' }
      ])
    ).toThrow(/cell style needs/);
    expect(() =>
      engine.apply(documentFixture(), [
        { type: 'setTableCellStyle', blockId: 'p11', background: 'red' }
      ])
    ).toThrow(/cell style needs/);
    expect(() =>
      engine.apply(documentFixture(), [
        { type: 'setTableCellStyle', blockId: 'p11', verticalAlign: 'middle' }
      ])
    ).toThrow(/cell style needs/);
  });

  test('sets a Word table cell width in points', () => {
    const engine = new DocxFormatEngine();
    const cellOf = (metadata: Record<string, unknown>) =>
      (
        (metadata['blocks'] as Array<Record<string, unknown>>).find(
          (block) => block['blockId'] === 't1'
        )!['cells'] as Array<Record<string, unknown>>
      )[0]!;
    const sized = engine.apply(documentFixture(), [
      { type: 'setTableCellStyle', blockId: 'p11', widthPt: 90 }
    ]);
    expect(cellOf(sized.metadata)['widthPt']).toBe(90);
    const xml = new TextDecoder().decode(
      new OoxmlPackage(sized.document).part('word/document.xml')
    );
    expect(xml).toContain('<w:tcW w:w="1800" w:type="dxa"/>');
    expect(() =>
      engine.apply(documentFixture(), [{ type: 'setTableCellStyle', blockId: 'p11', widthPt: 0 }])
    ).toThrow(/cell style needs/);
  });

  test('turns a Word table cell no-wrap on and off', () => {
    const engine = new DocxFormatEngine();
    const cellOf = (metadata: Record<string, unknown>) =>
      (
        (metadata['blocks'] as Array<Record<string, unknown>>).find(
          (block) => block['blockId'] === 't1'
        )!['cells'] as Array<Record<string, unknown>>
      )[0]!;
    const wrapped = engine.apply(documentFixture(), [
      { type: 'setTableCellStyle', blockId: 'p11', noWrap: true }
    ]);
    expect(cellOf(wrapped.metadata)['noWrap']).toBe(true);
    const xml = new TextDecoder().decode(
      new OoxmlPackage(wrapped.document).part('word/document.xml')
    );
    expect(xml).toContain('<w:noWrap w:val="1"/>');
    const unwrapped = engine.apply(wrapped.document, [
      { type: 'setTableCellStyle', blockId: 'p11', noWrap: false }
    ]);
    expect(cellOf(unwrapped.metadata)['noWrap']).toBeUndefined();
    expect(
      new TextDecoder().decode(new OoxmlPackage(unwrapped.document).part('word/document.xml'))
    ).not.toContain('w:noWrap');
  });

  test('boxes a Word table cell and clears the border again', () => {
    const engine = new DocxFormatEngine();
    const cellOf = (metadata: Record<string, unknown>) =>
      (
        (metadata['blocks'] as Array<Record<string, unknown>>).find(
          (block) => block['blockId'] === 't1'
        )!['cells'] as Array<Record<string, unknown>>
      )[0]!;
    const boxed = engine.apply(documentFixture(), [
      { type: 'setTableCellStyle', blockId: 'p11', border: 'box' }
    ]);
    expect(cellOf(boxed.metadata)['border']).toBe('box');
    const cleared = engine.apply(boxed.document, [
      { type: 'setTableCellStyle', blockId: 'p11', border: 'none' }
    ]);
    expect(cellOf(cleared.metadata)['border']).toBeUndefined();
    expect(() =>
      engine.apply(documentFixture(), [
        { type: 'setTableCellStyle', blockId: 'p11', border: 'double' }
      ])
    ).toThrow(/cell style needs/);
  });

  test('aligns a Word table cell horizontally through its paragraph', () => {
    const engine = new DocxFormatEngine();
    const centered = engine.apply(documentFixture(), [
      { type: 'setTableCellStyle', blockId: 'p11', horizontalAlign: 'center' }
    ]);
    const cell = (centered.metadata['blocks'] as Array<Record<string, unknown>>).find(
      (block) => block['blockId'] === 'p11'
    )!;
    expect((cell['format'] as Record<string, unknown>)['align']).toBe('center');
    expect(cell['editable']).toBe(true);
    const right = engine.apply(centered.document, [
      { type: 'setTableCellStyle', blockId: 'p11', horizontalAlign: 'right' }
    ]);
    expect(
      (
        (right.metadata['blocks'] as Array<Record<string, unknown>>).find(
          (block) => block['blockId'] === 'p11'
        )!['format'] as Record<string, unknown>
      )['align']
    ).toBe('right');
    expect(() =>
      engine.apply(documentFixture(), [
        { type: 'setTableCellStyle', blockId: 'p11', horizontalAlign: 'justify' }
      ])
    ).toThrow(/cell style needs/);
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

  test('sets and clears paragraph tab stops', () => {
    const engine = new DocxFormatEngine();
    const formatOf = (metadata: Record<string, unknown>) =>
      (metadata['blocks'] as Array<Record<string, unknown>>).find(
        (block) => block['blockId'] === 'p10'
      )!['format'] as Record<string, unknown>;
    const set = engine.apply(documentFixture(), [
      {
        type: 'setParagraphStyle',
        blockId: 'p10',
        tabStops: [
          { posPt: 36, align: 'left' },
          { posPt: 144, align: 'decimal', leader: 'dot' }
        ]
      }
    ]);
    expect(formatOf(set.metadata)['tabStops']).toEqual([
      { posPt: 36, align: 'left' },
      { posPt: 144, align: 'decimal', leader: 'dot' }
    ]);
    const cleared = engine.apply(set.document, [
      { type: 'setParagraphStyle', blockId: 'p10', tabStops: [] }
    ]);
    expect(formatOf(cleared.metadata)['tabStops']).toBeUndefined();
    expect(() =>
      engine.apply(documentFixture(), [
        { type: 'setParagraphStyle', blockId: 'p10', tabStops: [{ posPt: 10, align: 'mid' }] }
      ])
    ).toThrow(/paragraph formatting/);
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

  test('turns mirror margins on and off', () => {
    const engine = new DocxFormatEngine();
    const source = documentFixture();
    const mirrored = engine.apply(source, [
      { type: 'setPageLayout', pageLayout: { mirrorMargins: true } }
    ]);
    expect(mirrored.metadata).toMatchObject({ pageLayout: { mirrorMargins: true } });
    const xml = new TextDecoder().decode(
      new OoxmlPackage(mirrored.document).part('word/document.xml')
    );
    expect(xml).toContain('w:mirrorMargins="1"');
    const restored = engine.apply(mirrored.document, [
      { type: 'setPageLayout', pageLayout: { mirrorMargins: false } }
    ]);
    expect(restored.metadata).not.toMatchObject({ pageLayout: { mirrorMargins: true } });
    expect(
      new TextDecoder().decode(new OoxmlPackage(restored.document).part('word/document.xml'))
    ).not.toContain('w:mirrorMargins');
    expect(() =>
      engine.apply(source, [
        { type: 'setPageLayout', pageLayout: { mirrorMargins: 'yes' as unknown as boolean } }
      ])
    ).toThrow(/page layout/);
  });

  test('uses a different first-page header and footer', () => {
    const engine = new DocxFormatEngine();
    const source = documentFixture();
    const on = engine.apply(source, [
      { type: 'setPageLayout', pageLayout: { differentFirstPage: true } }
    ]);
    expect(on.metadata).toMatchObject({ pageLayout: { differentFirstPage: true } });
    expect(
      new TextDecoder().decode(new OoxmlPackage(on.document).part('word/document.xml'))
    ).toContain('<w:titlePg/>');
    const off = engine.apply(on.document, [
      { type: 'setPageLayout', pageLayout: { differentFirstPage: false } }
    ]);
    expect(off.metadata).toMatchObject({ pageLayout: { differentFirstPage: false } });
    expect(
      new TextDecoder().decode(new OoxmlPackage(off.document).part('word/document.xml'))
    ).not.toContain('<w:titlePg/>');
    expect(() =>
      engine.apply(source, [{ type: 'setPageLayout', pageLayout: { differentFirstPage: 'yes' } }])
    ).toThrow(/page layout/);
  });

  test('puts titlePg inside a self-closing section when enabling a different first page', () => {
    const engine = new DocxFormatEngine();
    const source = zipFromParts({
      '[Content_Types].xml': contentTypes(),
      'word/_rels/document.xml.rels': bytes(`<Relationships xmlns="${PACKAGE_REL}"/>`),
      'word/document.xml': bytes(
        `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="${WORD}"><w:body><w:p><w:r><w:t>x</w:t></w:r></w:p><w:sectPr/></w:body></w:document>`
      )
    });
    const on = engine.apply(source, [
      { type: 'setPageLayout', pageLayout: { differentFirstPage: true } }
    ]);
    const xml = new TextDecoder().decode(new OoxmlPackage(on.document).part('word/document.xml'));
    // A self-closing section is expanded; titlePg must be its first child, not a
    // sibling after the rebuilt close tag.
    expect(xml).toMatch(/<w:sectPr><w:titlePg\/>/);
    expect(xml).not.toContain('</w:sectPr><w:titlePg/>');
  });

  test('writes the line grid when building a section from scratch', () => {
    const engine = new DocxFormatEngine();
    const noSection = zipFromParts({
      '[Content_Types].xml': contentTypes(),
      'word/_rels/document.xml.rels': bytes(`<Relationships xmlns="${PACKAGE_REL}"/>`),
      'word/document.xml': bytes(
        `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="${WORD}"><w:body><w:p><w:r><w:t>x</w:t></w:r></w:p></w:body></w:document>`
      )
    });
    const fromScratch = engine.apply(noSection, [
      { type: 'setPageLayout', pageLayout: { lineGridPt: 24 } }
    ]);
    expect(
      new TextDecoder().decode(new OoxmlPackage(fromScratch.document).part('word/document.xml'))
    ).toContain('<w:docGrid w:type="lines" w:linePitch="480"/>');

    // A self-closing section is rebuilt the same way and must carry the grid.
    const selfClosing = zipFromParts({
      '[Content_Types].xml': contentTypes(),
      'word/_rels/document.xml.rels': bytes(`<Relationships xmlns="${PACKAGE_REL}"/>`),
      'word/document.xml': bytes(
        `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="${WORD}"><w:body><w:p><w:r><w:t>x</w:t></w:r></w:p><w:sectPr/></w:body></w:document>`
      )
    });
    const expanded = engine.apply(selfClosing, [
      { type: 'setPageLayout', pageLayout: { lineGridPt: 24 } }
    ]);
    expect(
      new TextDecoder().decode(new OoxmlPackage(expanded.document).part('word/document.xml'))
    ).toContain('<w:docGrid w:type="lines" w:linePitch="480"/>');
  });

  test('sets and clears the document line grid', () => {
    const engine = new DocxFormatEngine();
    const source = documentFixture();
    const result = engine.apply(source, [
      { type: 'setPageLayout', pageLayout: { lineGridPt: 24 } }
    ]);
    expect(result.metadata).toMatchObject({ pageLayout: { lineGridPt: 24 } });
    const xml = new TextDecoder().decode(
      new OoxmlPackage(result.document).part('word/document.xml')
    );
    expect(xml).toContain('<w:docGrid w:type="lines" w:linePitch="480"/>');
    const updated = engine.apply(result.document, [
      { type: 'setPageLayout', pageLayout: { lineGridPt: 18 } }
    ]);
    expect(updated.metadata).toMatchObject({ pageLayout: { lineGridPt: 18 } });
    expect(
      new TextDecoder().decode(new OoxmlPackage(updated.document).part('word/document.xml'))
    ).toContain('w:linePitch="360"');
    const cleared = engine.apply(updated.document, [
      { type: 'setPageLayout', pageLayout: { lineGridPt: 0 } }
    ]);
    expect(
      (cleared.metadata as { pageLayout: { lineGridPt?: number } }).pageLayout.lineGridPt
    ).toBeUndefined();
    expect(() =>
      engine.apply(source, [{ type: 'setPageLayout', pageLayout: { lineGridPt: -1 } }])
    ).toThrow(/page layout/);
  });

  test('sets header and footer distances without touching the margins', () => {
    const engine = new DocxFormatEngine();
    const source = documentFixture();
    const result = engine.apply(source, [
      { type: 'setPageLayout', pageLayout: { headerDistancePt: 36, footerDistancePt: 54 } }
    ]);
    expect(result.metadata).toMatchObject({
      pageLayout: { headerDistancePt: 36, footerDistancePt: 54 }
    });
    const xml = new TextDecoder().decode(
      new OoxmlPackage(result.document).part('word/document.xml')
    );
    expect(xml).toContain('w:header="720"');
    expect(xml).toContain('w:footer="1080"');
    // A later margin-only edit keeps the distances in place.
    const marginEdit = engine.apply(result.document, [
      { type: 'setPageLayout', pageLayout: { marginTopPt: 60 } }
    ]);
    expect(marginEdit.metadata).toMatchObject({
      pageLayout: { marginTopPt: 60, headerDistancePt: 36, footerDistancePt: 54 }
    });
    expect(() =>
      engine.apply(source, [{ type: 'setPageLayout', pageLayout: { headerDistancePt: -1 } }])
    ).toThrow(/page layout/);
  });

  test('writes header and footer distances when creating page margins', () => {
    const engine = new DocxFormatEngine();
    // A section with page size but no pgMar: setting a distance must create
    // pgMar carrying header/footer, not silently drop them.
    const source = zipFromParts({
      '[Content_Types].xml': contentTypes(),
      'word/_rels/document.xml.rels': bytes(`<Relationships xmlns="${PACKAGE_REL}"/>`),
      'word/document.xml': bytes(
        `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="${WORD}"><w:body><w:p><w:r><w:t>x</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>`
      )
    });
    const result = engine.apply(source, [
      { type: 'setPageLayout', pageLayout: { headerDistancePt: 36, footerDistancePt: 54 } }
    ]);
    expect(result.metadata).toMatchObject({
      pageLayout: { headerDistancePt: 36, footerDistancePt: 54 }
    });
    const xml = new TextDecoder().decode(
      new OoxmlPackage(result.document).part('word/document.xml')
    );
    expect(xml).toContain('w:header="720"');
    expect(xml).toContain('w:footer="1080"');
  });

  test('sets and clears the space between text columns', () => {
    const engine = new DocxFormatEngine();
    const source = documentFixture();
    const result = engine.apply(source, [
      { type: 'setPageLayout', pageLayout: { columns: 2, columnSpacePt: 36 } }
    ]);
    expect(result.metadata).toMatchObject({ pageLayout: { columns: 2, columnSpacePt: 36 } });
    const xml = new TextDecoder().decode(
      new OoxmlPackage(result.document).part('word/document.xml')
    );
    expect(xml).toContain('w:num="2"');
    expect(xml).toContain('w:space="720"');
    // Space-only edits keep the existing column count.
    const spaced = engine.apply(result.document, [
      { type: 'setPageLayout', pageLayout: { columnSpacePt: 18 } }
    ]);
    expect(spaced.metadata).toMatchObject({ pageLayout: { columns: 2, columnSpacePt: 18 } });
    expect(
      new TextDecoder().decode(new OoxmlPackage(spaced.document).part('word/document.xml'))
    ).toContain('w:space="360"');
    expect(() =>
      engine.apply(source, [{ type: 'setPageLayout', pageLayout: { columnSpacePt: -1 } }])
    ).toThrow(/page layout/);
  });

  test('adds a binding gutter to the page margins and clears it', () => {
    const engine = new DocxFormatEngine();
    const source = documentFixture();
    const guttered = engine.apply(source, [
      { type: 'setPageLayout', pageLayout: { gutterPt: 36 } }
    ]);
    expect(guttered.metadata).toMatchObject({ pageLayout: { gutterPt: 36 } });
    expect(
      new TextDecoder().decode(new OoxmlPackage(guttered.document).part('word/document.xml'))
    ).toContain('w:gutter="720"');
    // A later margin-only edit keeps the gutter the file already stores.
    const margins = engine.apply(guttered.document, [
      { type: 'setPageLayout', pageLayout: { marginLeftPt: 108 } }
    ]);
    expect(margins.metadata).toMatchObject({ pageLayout: { gutterPt: 36, marginLeftPt: 108 } });
    const cleared = engine.apply(guttered.document, [
      { type: 'setPageLayout', pageLayout: { gutterPt: 0 } }
    ]);
    expect(
      (cleared.metadata as { pageLayout: Record<string, unknown> }).pageLayout['gutterPt']
    ).toBeUndefined();
    expect(
      new TextDecoder().decode(new OoxmlPackage(cleared.document).part('word/document.xml'))
    ).toContain('w:gutter="0"');
    expect(() =>
      engine.apply(source, [{ type: 'setPageLayout', pageLayout: { gutterPt: 500 } }])
    ).toThrow(/page layout/);
  });

  test('sets the section page-number format and start', () => {
    const engine = new DocxFormatEngine();
    const source = documentFixture();
    const result = engine.apply(source, [
      {
        type: 'setPageLayout',
        pageLayout: { pageNumberFormat: 'upperRoman', pageNumberStart: 5 }
      }
    ]);
    expect(result.metadata).toMatchObject({
      pageLayout: { pageNumberFormat: 'upperRoman', pageNumberStart: 5 }
    });
    const xml = new TextDecoder().decode(
      new OoxmlPackage(result.document).part('word/document.xml')
    );
    expect(xml).toContain('<w:pgNumType w:fmt="upperRoman" w:start="5"/>');
    const updated = engine.apply(result.document, [
      { type: 'setPageLayout', pageLayout: { pageNumberFormat: 'decimal' } }
    ]);
    expect(updated.metadata).toMatchObject({
      pageLayout: { pageNumberFormat: 'decimal', pageNumberStart: 5 }
    });
    expect(() =>
      engine.apply(source, [{ type: 'setPageLayout', pageLayout: { pageNumberStart: 0 } }])
    ).toThrow(/page layout/);
  });

  test('turns section line numbering on with a restart rule and off again', () => {
    const engine = new DocxFormatEngine();
    const source = documentFixture();
    const on = engine.apply(source, [
      { type: 'setPageLayout', pageLayout: { lineNumbers: true, lineNumberRestart: 'continuous' } }
    ]);
    expect(on.metadata).toMatchObject({
      pageLayout: { lineNumbers: true, lineNumberRestart: 'continuous' }
    });
    const xml = new TextDecoder().decode(new OoxmlPackage(on.document).part('word/document.xml'));
    expect(xml).toContain('<w:lnNumType w:countBy="1" w:restart="continuous"');
    const off = engine.apply(on.document, [
      { type: 'setPageLayout', pageLayout: { lineNumbers: false } }
    ]);
    expect(
      (off.metadata as { pageLayout: Record<string, unknown> }).pageLayout['lineNumbers']
    ).toBeUndefined();
    expect(
      new TextDecoder().decode(new OoxmlPackage(off.document).part('word/document.xml'))
    ).not.toContain('<w:lnNumType');
    expect(() =>
      engine.apply(source, [
        { type: 'setPageLayout', pageLayout: { lineNumberRestart: 'weekly' as 'continuous' } }
      ])
    ).toThrow(/page layout/);
  });

  test('frames the page with a box border and clears it', () => {
    const engine = new DocxFormatEngine();
    const source = documentFixture();
    const framed = engine.apply(source, [
      { type: 'setPageLayout', pageLayout: { pageBorder: 'box' } }
    ]);
    expect(framed.metadata).toMatchObject({ pageLayout: { pageBorder: 'box' } });
    const xml = new TextDecoder().decode(
      new OoxmlPackage(framed.document).part('word/document.xml')
    );
    expect(xml).toContain('<w:pgBorders w:offsetFrom="page">');
    expect(xml).toContain('<w:top w:val="single"');
    expect(xml).toContain('<w:right w:val="single"');
    const cleared = engine.apply(framed.document, [
      { type: 'setPageLayout', pageLayout: { pageBorder: 'none' } }
    ]);
    expect(
      (cleared.metadata as { pageLayout: Record<string, unknown> }).pageLayout['pageBorder']
    ).toBeUndefined();
    expect(
      new TextDecoder().decode(new OoxmlPackage(cleared.document).part('word/document.xml'))
    ).not.toContain('<w:pgBorders');
    expect(() =>
      engine.apply(source, [{ type: 'setPageLayout', pageLayout: { pageBorder: 'dashed' } }])
    ).toThrow(/page layout/);
  });

  test('centres the section body vertically and restores top', () => {
    const engine = new DocxFormatEngine();
    const source = documentFixture();
    const centered = engine.apply(source, [
      { type: 'setPageLayout', pageLayout: { pageVerticalAlign: 'center' } }
    ]);
    expect(centered.metadata).toMatchObject({ pageLayout: { pageVerticalAlign: 'center' } });
    const xml = new TextDecoder().decode(
      new OoxmlPackage(centered.document).part('word/document.xml')
    );
    expect(xml).toContain('<w:vAlign w:val="center"/>');
    const top = engine.apply(centered.document, [
      { type: 'setPageLayout', pageLayout: { pageVerticalAlign: 'top' } }
    ]);
    expect(
      (top.metadata as { pageLayout: Record<string, unknown> }).pageLayout['pageVerticalAlign']
    ).toBeUndefined();
    expect(
      new TextDecoder().decode(new OoxmlPackage(top.document).part('word/document.xml'))
    ).not.toContain('<w:vAlign');
    expect(() =>
      engine.apply(source, [
        { type: 'setPageLayout', pageLayout: { pageVerticalAlign: 'middle' as 'center' } }
      ])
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

  test('sets, updates and clears the document page background', () => {
    const engine = new DocxFormatEngine();
    const source = documentFixture();
    expect(engine.inspect(source).metadata['documentBackground']).toBeUndefined();
    const set = engine.apply(source, [{ type: 'setDocumentBackground', color: '#E2EFDA' }]);
    expect(set.metadata).toMatchObject({ documentBackground: '#E2EFDA' });
    const xml = new TextDecoder().decode(new OoxmlPackage(set.document).part('word/document.xml'));
    expect(xml).toContain('<w:background w:color="E2EFDA"/>');
    const updated = engine.apply(set.document, [
      { type: 'setDocumentBackground', color: '#DDEBF7' }
    ]);
    expect(updated.metadata).toMatchObject({ documentBackground: '#DDEBF7' });
    expect(
      new TextDecoder().decode(new OoxmlPackage(updated.document).part('word/document.xml'))
    ).toContain('w:color="DDEBF7"');
    const cleared = engine.apply(updated.document, [
      { type: 'setDocumentBackground', color: 'none' }
    ]);
    expect(cleared.metadata['documentBackground']).toBeUndefined();
    expect(
      new TextDecoder().decode(new OoxmlPackage(cleared.document).part('word/document.xml'))
    ).not.toContain('<w:background');
  });

  test('rejects an invalid document background colour', () => {
    const engine = new DocxFormatEngine();
    const source = documentFixture();
    expect(() => engine.apply(source, [{ type: 'setDocumentBackground', color: 'red' }])).toThrow(
      /background/
    );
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

  test('sets exact and at-least line spacing in points and reads them back', () => {
    const engine = new DocxFormatEngine();
    const source = zipFromParts({
      'word/document.xml': bytes(
        `<w:document xmlns:w="${WORD}"><w:body><w:p><w:r><w:t>行距</w:t></w:r></w:p></w:body></w:document>`
      )
    });
    const documentXml = (content: Uint8Array) =>
      new TextDecoder().decode(new OoxmlPackage(content).part('word/document.xml'));
    const exact = engine.apply(source, [
      { type: 'setParagraphStyle', blockId: 'p1', lineSpacingPt: 18, lineSpacingRule: 'exact' }
    ]);
    expect(exact.metadata).toMatchObject({
      blocks: [{ format: { lineSpacingPt: 18, lineSpacingRule: 'exact' } }]
    });
    expect(documentXml(exact.document)).toContain('w:line="360"');
    expect(documentXml(exact.document)).toContain('w:lineRule="exact"');
    const atLeast = engine.apply(exact.document, [
      { type: 'setParagraphStyle', blockId: 'p1', lineSpacingPt: 12, lineSpacingRule: 'atLeast' }
    ]);
    expect(atLeast.metadata).toMatchObject({
      blocks: [{ format: { lineSpacingPt: 12, lineSpacingRule: 'atLeast' } }]
    });
    expect(documentXml(atLeast.document)).toContain('w:lineRule="atLeast"');
    // Auto percent takes over again and clears the fixed spacing.
    const auto = engine.apply(atLeast.document, [
      { type: 'setParagraphStyle', blockId: 'p1', lineSpacingPercent: 150 }
    ]);
    expect(auto.metadata).toMatchObject({
      blocks: [{ format: { lineSpacingPercent: 150 } }]
    });
    expect(documentXml(auto.document)).toContain('w:lineRule="auto"');
    expect(() =>
      engine.apply(source, [
        { type: 'setParagraphStyle', blockId: 'p1', lineSpacingPt: 18, lineSpacingRule: 'bad' }
      ])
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

  test('colours a paragraph border and reads it back', () => {
    const engine = new DocxFormatEngine();
    const documentXml = (content: Uint8Array) =>
      new TextDecoder().decode(new OoxmlPackage(content).part('word/document.xml'));
    const source = documentFixture();
    const ruled = engine.apply(source, [
      { type: 'setParagraphStyle', blockId: 'p10', border: 'box', borderColor: '#C00000' }
    ]);
    expect(ruled.metadata).toMatchObject({
      blocks: expect.arrayContaining([
        expect.objectContaining({
          blockId: 'p10',
          format: { border: 'box', borderColor: '#C00000' }
        })
      ])
    });
    const xml = documentXml(ruled.document);
    expect(xml).toContain('w:color="C00000"');
    expect(() =>
      engine.apply(source, [
        { type: 'setParagraphStyle', blockId: 'p10', border: 'box', borderColor: 'red' }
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

  test('frames all four edges of a paragraph with border=box and reads it back', () => {
    const engine = new DocxFormatEngine();
    const source = zipFromParts({
      '[Content_Types].xml': contentTypes(),
      'word/document.xml': bytes(
        `<w:document xmlns:w="${WORD}"><w:body><w:p><w:r><w:t>方框</w:t></w:r></w:p></w:body></w:document>`
      )
    });
    const boxed = engine.apply(source, [
      { type: 'setParagraphStyle', blockId: 'p1', border: 'box' }
    ]);
    const xml = new TextDecoder().decode(
      new OoxmlPackage(boxed.document).part('word/document.xml')
    );
    for (const edge of ['top', 'left', 'bottom', 'right'])
      expect(xml).toContain(`<w:${edge} w:val="single"`);
    expect(boxed.metadata).toMatchObject({ blocks: [{ format: { border: 'box' } }] });

    // Clearing drops back to a plain paragraph.
    const cleared = engine.apply(boxed.document, [
      { type: 'setParagraphStyle', blockId: 'p1', border: 'none' }
    ]);
    expect(cleared.metadata).toMatchObject({ blocks: [{ format: {} }] });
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
      new URL('../../packages/office-kernel/templates/notice.docx', import.meta.url)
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

test('resolves multilevel list placeholders per referenced level, lvlOverride definitions, and Roman/decimalZero/Chinese formats', () => {
  const engine = new DocxFormatEngine();
  const numberingRel =
    'http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering';
  const paragraph = (numId: number, ilvl: number, text: string) =>
    `<w:p><w:pPr><w:numPr><w:ilvl w:val="${ilvl}"/><w:numId w:val="${numId}"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
  const numberingXml = `<w:numbering xmlns:w="${WORD}">
    <w:abstractNum w:abstractNumId="1">
      <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>
      <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%1.%2."/></w:lvl>
    </w:abstractNum>
    <w:abstractNum w:abstractNumId="2">
      <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="upperRoman"/><w:lvlText w:val="%1."/></w:lvl>
      <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1.%2"/></w:lvl>
      <w:lvl w:ilvl="2"><w:start w:val="1"/><w:numFmt w:val="lowerRoman"/><w:isLgl/><w:lvlText w:val="%1.%2.%3"/></w:lvl>
    </w:abstractNum>
    <w:abstractNum w:abstractNumId="3">
      <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="chineseCounting"/><w:lvlText w:val="%1、"/></w:lvl>
      <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="chineseCounting"/><w:lvlText w:val="（%2）"/></w:lvl>
    </w:abstractNum>
    <w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num>
    <w:num w:numId="2"><w:abstractNumId w:val="2"/></w:num>
    <w:num w:numId="3">
      <w:abstractNumId w:val="1"/>
      <w:lvlOverride w:ilvl="0">
        <w:lvl w:ilvl="0"><w:start w:val="3"/><w:numFmt w:val="decimalZero"/><w:lvlText w:val="%1."/></w:lvl>
      </w:lvlOverride>
    </w:num>
    <w:num w:numId="4"><w:abstractNumId w:val="3"/></w:num>
    <w:num w:numId="5">
      <w:abstractNumId w:val="3"/>
      <w:lvlOverride w:ilvl="0"><w:startOverride w:val="10"/></w:lvlOverride>
    </w:num>
    <w:num w:numId="6">
      <w:abstractNumId w:val="3"/>
      <w:lvlOverride w:ilvl="0"><w:startOverride w:val="101"/></w:lvlOverride>
    </w:num>
  </w:numbering>`;
  const source = zipFromParts({
    '[Content_Types].xml': contentTypes(),
    'word/_rels/document.xml.rels': bytes(
      `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${numberingRel}" Target="numbering.xml"/></Relationships>`
    ),
    'word/numbering.xml': bytes(numberingXml),
    'word/document.xml': bytes(
      `<w:document xmlns:w="${WORD}"><w:body>${[
        paragraph(1, 0, 'm0'),
        paragraph(1, 1, 'm1a'),
        paragraph(1, 1, 'm1b'),
        paragraph(1, 0, 'm2'),
        paragraph(1, 1, 'm2a'),
        paragraph(2, 0, 'r1'),
        paragraph(2, 0, 'r2'),
        paragraph(2, 1, 'r2.1'),
        paragraph(2, 2, 'r2.1.i'),
        paragraph(2, 2, 'r2.1.ii'),
        paragraph(3, 0, 'ov3'),
        paragraph(3, 0, 'ov4'),
        paragraph(4, 0, 'cn1'),
        paragraph(4, 1, 'cn1-1'),
        paragraph(4, 0, 'cn2'),
        paragraph(5, 0, 'cn10'),
        paragraph(5, 0, 'cn11'),
        paragraph(6, 0, 'cn101')
      ].join('')}</w:body></w:document>`
    )
  });
  const blocks = engine.inspect(source).metadata['blocks'] as Array<{
    text: string;
    list?: { label: string; level: number; format: string };
  }>;
  expect(blocks.map((block) => block.list?.label)).toEqual([
    '1.',
    '1.a.',
    '1.b.',
    '2.',
    '2.a.',
    'I.',
    'II.',
    'II.1',
    '2.1.1',
    '2.1.2',
    '03.',
    '04.',
    '一、',
    '（一）',
    '二、',
    '十、',
    '十一、',
    '一百零一、'
  ]);
});

test.each([
  { label: 'continuous', restart: '<w:lvlRestart w:val="0"/>', next: 'c.' },
  { label: 'default restart', restart: '', next: 'a.' }
])('displays $label Word list numbering across parent items', ({ restart, next }) => {
  const numberingRel =
    'http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering';
  const paragraphs = [0, 1, 1, 0, 1].map(
    (level, index) =>
      `<w:p><w:pPr><w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Item ${index + 1}</w:t></w:r></w:p>`
  );
  const source = zipFromParts({
    '[Content_Types].xml': contentTypes(),
    'word/_rels/document.xml.rels': bytes(
      `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${numberingRel}" Target="numbering.xml"/></Relationships>`
    ),
    'word/numbering.xml': bytes(
      `<w:numbering xmlns:w="${WORD}"><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl><w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/>${restart}<w:lvlText w:val="%2."/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`
    ),
    'word/document.xml': bytes(
      `<w:document xmlns:w="${WORD}"><w:body>${paragraphs.join('')}</w:body></w:document>`
    )
  });
  const blocks = new DocxFormatEngine().inspect(source).metadata['blocks'] as Array<{
    list?: { label: string };
  }>;
  expect(blocks.map((block) => block.list?.label)).toEqual(['1.', 'a.', 'b.', '2.', next]);
});

test('treats w:isLgl="off" as legal numbering disabled, keeping the parent level format', () => {
  const engine = new DocxFormatEngine();
  const numberingRel =
    'http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering';
  const paragraph = (numId: number, ilvl: number, text: string) =>
    `<w:p><w:pPr><w:numPr><w:ilvl w:val="${ilvl}"/><w:numId w:val="${numId}"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
  // Both levels are upperLetter. Legal numbering would force the referenced parent
  // level to decimal ("1.A"); `w:isLgl w:val="off"` turns that off, so the parent
  // keeps its own upperLetter format and the label reads "A.A".
  const numberingXml = `<w:numbering xmlns:w="${WORD}">
    <w:abstractNum w:abstractNumId="1">
      <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="upperLetter"/><w:lvlText w:val="%1."/></w:lvl>
      <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="upperLetter"/><w:isLgl w:val="off"/><w:lvlText w:val="%1.%2"/></w:lvl>
    </w:abstractNum>
    <w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num>
  </w:numbering>`;
  const source = zipFromParts({
    '[Content_Types].xml': contentTypes(),
    'word/_rels/document.xml.rels': bytes(
      `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${numberingRel}" Target="numbering.xml"/></Relationships>`
    ),
    'word/numbering.xml': bytes(numberingXml),
    'word/document.xml': bytes(
      `<w:document xmlns:w="${WORD}"><w:body>${[paragraph(1, 0, 'a'), paragraph(1, 1, 'b')].join(
        ''
      )}</w:body></w:document>`
    )
  });
  const blocks = engine.inspect(source).metadata['blocks'] as Array<{
    text: string;
    list?: { label: string; level: number; format: string };
  }>;
  expect(blocks.map((block) => block.list?.label)).toEqual(['A.', 'A.A']);
});

describe('Word todo checkbox content control', () => {
  const partText = (content: Uint8Array, part: string) =>
    new TextDecoder().decode(new OoxmlPackage(content).part(part));
  type TodoBlock = {
    blockId: string;
    text: string;
    editable?: boolean;
    checkbox?: { checked: boolean };
    runs?: unknown[];
  };
  const setup = (engine: DocxFormatEngine, text: string) => {
    const doc = engine.apply(engine.create('待办', 'blank').document, [
      { type: 'insertParagraph', text }
    ]);
    const block = (engine.inspect(doc.document).metadata.blocks as TodoBlock[]).find(
      (item) => item.text === text
    )!;
    return { doc: doc.document, blockId: block.blockId };
  };

  test('adds an unchecked checkbox without touching text or runs', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '买牛奶');
    const added = engine.apply(doc, [{ type: 'setTodo', blockId, present: true }]);
    const block = (engine.inspect(added.document).metadata.blocks as TodoBlock[]).find(
      (item) => item.blockId === blockId
    )!;
    expect(block.text).toBe('买牛奶');
    expect(block.editable).toBe(true);
    expect(block.checkbox?.checked).toBe(false);
    expect(block.runs?.length).toBeGreaterThan(0);
    const xml = partText(added.document, 'word/document.xml');
    expect(xml).toContain('w14:checkbox');
    expect(xml).toContain('<w:sdtContent/>');
  });

  test('toggles checked state and removes the control', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '任务');
    const added = engine.apply(doc, [{ type: 'setTodo', blockId, present: true }]);
    const checked = engine.apply(added.document, [
      { type: 'setTodo', blockId, present: true, checked: true }
    ]);
    const on = (engine.inspect(checked.document).metadata.blocks as TodoBlock[]).find(
      (item) => item.blockId === blockId
    )!;
    expect(on.checkbox?.checked).toBe(true);
    const off = engine.apply(checked.document, [
      { type: 'setTodo', blockId, present: true, checked: false }
    ]);
    const back = (engine.inspect(off.document).metadata.blocks as TodoBlock[]).find(
      (item) => item.blockId === blockId
    )!;
    expect(back.checkbox?.checked).toBe(false);
    const removed = engine.apply(off.document, [{ type: 'setTodo', blockId, present: false }]);
    const gone = (engine.inspect(removed.document).metadata.blocks as TodoBlock[]).find(
      (item) => item.blockId === blockId
    )!;
    expect(gone.checkbox).toBeUndefined();
    expect(partText(removed.document, 'word/document.xml')).not.toContain('w14:checkbox');
  });

  test('keeps the checkbox through a text edit and a paragraph split', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '任务一');
    const added = engine.apply(doc, [{ type: 'setTodo', blockId, present: true }]);
    const edited = engine.apply(added.document, [
      { type: 'setTextBody', blockId, text: '任务一改' }
    ]);
    const afterEdit = (engine.inspect(edited.document).metadata.blocks as TodoBlock[]).find(
      (item) => item.blockId === blockId
    )!;
    expect(afterEdit.text).toBe('任务一改');
    expect(afterEdit.checkbox).toBeDefined();
    const split = engine.apply(edited.document, [
      { type: 'splitParagraph', blockId, start: 3, count: 0, expectedText: '任务一改' }
    ]);
    const blocks = engine.inspect(split.document).metadata.blocks as TodoBlock[];
    expect(blocks.some((item) => item.checkbox?.checked === false)).toBe(true);
  });

  test('rejects a non-boolean present', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    expect(() =>
      engine.apply(doc, [{ type: 'setTodo', blockId, present: 'yes' as never }])
    ).toThrow();
  });
});

test.each(['<w14:checked/>', '', 'empty-checkbox'])(
  'updates imported checkbox state with missing optional data: %s',
  (checked) => {
    const engine = new DocxFormatEngine();
    const source = engine.create('Checkbox', 'blank').document;
    const blockId = (engine.inspect(source).metadata.blocks as { blockId: string }[])[0]!.blockId;
    const added = engine.apply(source, [{ type: 'setTodo', blockId, present: true }]).document;
    const archive = new OoxmlPackage(added);
    let xml = new TextDecoder().decode(archive.part('word/document.xml'));
    xml =
      checked === 'empty-checkbox'
        ? xml.replace(/<w14:checkbox>.*?<\/w14:checkbox>/, '<w14:checkbox/>')
        : xml.replace('<w14:checked w14:val="0"/>', checked);
    const imported = archive.replace('word/document.xml', new TextEncoder().encode(xml));
    const saved = engine.apply(imported, [
      { type: 'setTodo', blockId, present: true, checked: true }
    ]).document;
    const block = (
      engine.inspect(saved).metadata.blocks as {
        blockId: string;
        checkbox?: { checked: boolean };
      }[]
    ).find((block) => block.blockId === blockId)!;
    expect(block.checkbox?.checked).toBe(true);
  }
);

describe('Word character border', () => {
  function setup(engine: DocxFormatEngine) {
    const source = engine.apply(engine.create('Border', 'blank').document, [
      { type: 'insertParagraph', text: 'Box' }
    ]).document;
    const block = (
      engine.inspect(source).metadata.blocks as Array<{ blockId: string; text?: string }>
    ).find((item) => item.text === 'Box')!;
    return { doc: source, blockId: block.blockId };
  }

  test('adds a single-line box around the run and reads it back', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine);
    const result = engine.apply(doc, [{ type: 'setRunStyle', blockId, characterBorder: true }]);
    const xml = new TextDecoder().decode(
      new OoxmlPackage(result.document).part('word/document.xml')
    );
    expect(xml).toContain('<w:bdr w:val="single"');
    const block = (
      engine.inspect(result.document).metadata.blocks as Array<Record<string, unknown>>
    ).find((item) => item['blockId'] === blockId)!;
    expect(block['format']).toMatchObject({ characterBorder: true });
    expect(block['text']).toBe('Box');
  });

  test('removes the box with characterBorder: false', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine);
    const boxed = engine.apply(doc, [
      { type: 'setRunStyle', blockId, characterBorder: true }
    ]).document;
    const cleared = engine.apply(boxed, [
      { type: 'setRunStyle', blockId, characterBorder: false }
    ]).document;
    const block = (engine.inspect(cleared).metadata.blocks as Array<Record<string, unknown>>).find(
      (item) => item['blockId'] === blockId
    )!;
    expect((block['format'] as Record<string, unknown>)['characterBorder']).toBeUndefined();
  });

  test('rejects a non-boolean characterBorder', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine);
    expect(() =>
      engine.apply(doc, [{ type: 'setRunStyle', blockId, characterBorder: 'yes' as never }])
    ).toThrow();
  });
});

describe('Word emphasis mark', () => {
  function setup(engine: DocxFormatEngine) {
    const source = engine.apply(engine.create('着重号', 'blank').document, [
      { type: 'insertParagraph', text: '强调' }
    ]).document;
    const block = (
      engine.inspect(source).metadata.blocks as Array<{ blockId: string; text?: string }>
    ).find((item) => item.text === '强调')!;
    return { doc: source, blockId: block.blockId };
  }

  test('writes a w:em dot mark and reads it back', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine);
    const result = engine.apply(doc, [{ type: 'setRunStyle', blockId, emphasisMark: true }]);
    const xml = new TextDecoder().decode(
      new OoxmlPackage(result.document).part('word/document.xml')
    );
    expect(xml).toContain('<w:em w:val="dot"');
    const block = (
      engine.inspect(result.document).metadata.blocks as Array<Record<string, unknown>>
    ).find((item) => item['blockId'] === blockId)!;
    expect(block['format']).toMatchObject({ emphasisMark: true });
    expect(block['text']).toBe('强调');
  });

  test('removes the mark with emphasisMark: false', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine);
    const marked = engine.apply(doc, [
      { type: 'setRunStyle', blockId, emphasisMark: true }
    ]).document;
    const cleared = engine.apply(marked, [
      { type: 'setRunStyle', blockId, emphasisMark: false }
    ]).document;
    const block = (engine.inspect(cleared).metadata.blocks as Array<Record<string, unknown>>).find(
      (item) => item['blockId'] === blockId
    )!;
    expect((block['format'] as Record<string, unknown>)['emphasisMark']).toBeUndefined();
  });

  test('rejects a non-boolean emphasisMark', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine);
    expect(() =>
      engine.apply(doc, [{ type: 'setRunStyle', blockId, emphasisMark: 'dot' as never }])
    ).toThrow();
  });
});

describe('Word underline colour', () => {
  function setup(engine: DocxFormatEngine) {
    const source = engine.apply(engine.create('下划线颜色', 'blank').document, [
      { type: 'insertParagraph', text: '彩色' }
    ]).document;
    const block = (
      engine.inspect(source).metadata.blocks as Array<{ blockId: string; text?: string }>
    ).find((item) => item.text === '彩色')!;
    return { doc: source, blockId: block.blockId };
  }

  test('writes a w:u colour and reads it back', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine);
    const result = engine.apply(doc, [
      { type: 'setRunStyle', blockId, underline: true, underlineColor: '#FF0000' }
    ]);
    const xml = new TextDecoder().decode(
      new OoxmlPackage(result.document).part('word/document.xml')
    );
    expect(xml).toContain('w:color="FF0000"');
    const block = (
      engine.inspect(result.document).metadata.blocks as Array<Record<string, unknown>>
    ).find((item) => item['blockId'] === blockId)!;
    expect(block['format']).toMatchObject({ underline: true, underlineColor: '#FF0000' });
  });

  test('recolours without an explicit underline style', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine);
    const result = engine.apply(doc, [{ type: 'setRunStyle', blockId, underlineColor: '#00AA00' }]);
    const block = (
      engine.inspect(result.document).metadata.blocks as Array<Record<string, unknown>>
    ).find((item) => item['blockId'] === blockId)!;
    expect((block['format'] as Record<string, unknown>)['underlineColor']).toBe('#00AA00');
  });

  test('clears the colour with underlineColor: none', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine);
    const red = engine.apply(doc, [
      { type: 'setRunStyle', blockId, underline: true, underlineColor: '#FF0000' }
    ]).document;
    const cleared = engine.apply(red, [
      { type: 'setRunStyle', blockId, underline: true, underlineColor: 'none' }
    ]).document;
    const block = (engine.inspect(cleared).metadata.blocks as Array<Record<string, unknown>>).find(
      (item) => item['blockId'] === blockId
    )!;
    expect((block['format'] as Record<string, unknown>)['underlineColor']).toBeUndefined();
  });

  test('rejects an invalid underline colour', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine);
    expect(() =>
      engine.apply(doc, [{ type: 'setRunStyle', blockId, underlineColor: 'red' as never }])
    ).toThrow();
  });
});

describe('Word double strikethrough', () => {
  function setup(engine: DocxFormatEngine) {
    const source = engine.apply(engine.create('双删除线', 'blank').document, [
      { type: 'insertParagraph', text: 'Hello' }
    ]).document;
    const block = (
      engine.inspect(source).metadata.blocks as Array<{ blockId: string; text?: string }>
    ).find((item) => item.text === 'Hello')!;
    return { doc: source, blockId: block.blockId };
  }

  test('writes w:dstrike and reads it back', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine);
    const result = engine.apply(doc, [{ type: 'setRunStyle', blockId, doubleStrike: true }]);
    const xml = new TextDecoder().decode(
      new OoxmlPackage(result.document).part('word/document.xml')
    );
    expect(xml).toContain('<w:dstrike w:val="1"');
    const block = (
      engine.inspect(result.document).metadata.blocks as Array<Record<string, unknown>>
    ).find((item) => item['blockId'] === blockId)!;
    expect(block['format']).toMatchObject({ doubleStrike: true });
  });

  test('clears a single strike when double strike is enabled', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine);
    const single = engine.apply(doc, [{ type: 'setRunStyle', blockId, strike: true }]).document;
    const doubled = engine.apply(single, [
      { type: 'setRunStyle', blockId, doubleStrike: true }
    ]).document;
    const block = (engine.inspect(doubled).metadata.blocks as Array<Record<string, unknown>>).find(
      (item) => item['blockId'] === blockId
    )!;
    expect(block['format']).toMatchObject({ doubleStrike: true });
    expect((block['format'] as Record<string, unknown>)['strike']).toBe(false);
  });

  test('rejects a non-boolean doubleStrike', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine);
    expect(() =>
      engine.apply(doc, [{ type: 'setRunStyle', blockId, doubleStrike: 'yes' as never }])
    ).toThrow();
  });
});

describe('Word character effects', () => {
  type EffectBlock = {
    blockId: string;
    text: string;
    format?: Record<string, boolean>;
  };
  const setup = (engine: DocxFormatEngine, text: string) => {
    const doc = engine.apply(engine.create('效果', 'blank').document, [
      { type: 'insertParagraph', text }
    ]);
    const block = (engine.inspect(doc.document).metadata.blocks as EffectBlock[]).find(
      (item) => item.text === text
    )!;
    return { doc: doc.document, blockId: block.blockId };
  };
  const readFormat = (engine: DocxFormatEngine, doc: Uint8Array, blockId: string) =>
    (engine.inspect(doc).metadata.blocks as EffectBlock[]).find((item) => item.blockId === blockId)!
      .format!;

  test('writes and reads back outline and shadow effects', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '空心');
    const applied = engine.apply(doc, [
      { type: 'setRunStyle', blockId, outline: true, shadow: true }
    ]);
    const format = readFormat(engine, applied.document, blockId);
    expect(format.outline).toBe(true);
    expect(format.shadow).toBe(true);
    const xml = new TextDecoder().decode(
      new OoxmlPackage(applied.document).part('word/document.xml')
    );
    expect(xml).toContain('<w:outline w:val="1"/>');
    expect(xml).toContain('<w:shadow w:val="1"/>');
  });

  test('clears an effect with an explicit off value', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '阴影');
    const on = engine.apply(doc, [{ type: 'setRunStyle', blockId, shadow: true }]);
    expect(readFormat(engine, on.document, blockId).shadow).toBe(true);
    const off = engine.apply(on.document, [{ type: 'setRunStyle', blockId, shadow: false }]);
    expect(readFormat(engine, off.document, blockId).shadow).toBeUndefined();
  });

  test('keeps emboss and imprint independent but readable', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '阳文');
    const applied = engine.apply(doc, [{ type: 'setRunStyle', blockId, emboss: true }]);
    const format = readFormat(engine, applied.document, blockId);
    expect(format.emboss).toBe(true);
    expect(format.imprint).toBeUndefined();
  });

  test('rejects a non-boolean effect value', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '非法');
    expect(() =>
      engine.apply(doc, [{ type: 'setRunStyle', blockId, outline: 'yes' } as never])
    ).toThrow();
  });
});
describe('Word character position', () => {
  type PositionBlock = { blockId: string; text: string; format?: Record<string, number> };
  const setup = (engine: DocxFormatEngine, text: string) => {
    const doc = engine.apply(engine.create('位置', 'blank').document, [
      { type: 'insertParagraph', text }
    ]);
    const block = (engine.inspect(doc.document).metadata.blocks as PositionBlock[]).find(
      (item) => item.text === text
    )!;
    return { doc: doc.document, blockId: block.blockId };
  };
  const readFormat = (engine: DocxFormatEngine, doc: Uint8Array, blockId: string) =>
    (engine.inspect(doc).metadata.blocks as PositionBlock[]).find(
      (item) => item.blockId === blockId
    )!.format!;

  test('raises the baseline and reads it back in points', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '上移');
    const applied = engine.apply(doc, [{ type: 'setRunStyle', blockId, positionPt: 2 }]);
    expect(readFormat(engine, applied.document, blockId).positionPt).toBe(2);
    const xml = new TextDecoder().decode(
      new OoxmlPackage(applied.document).part('word/document.xml')
    );
    expect(xml).toContain('<w:position w:val="4"/>');
  });

  test('lowers the baseline with a negative value', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '下移');
    const applied = engine.apply(doc, [{ type: 'setRunStyle', blockId, positionPt: -1.5 }]);
    expect(readFormat(engine, applied.document, blockId).positionPt).toBe(-1.5);
  });

  test('clears the position with zero', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '复位');
    const raised = engine.apply(doc, [{ type: 'setRunStyle', blockId, positionPt: 3 }]);
    const cleared = engine.apply(raised.document, [
      { type: 'setRunStyle', blockId, positionPt: 0 }
    ]);
    expect(readFormat(engine, cleared.document, blockId).positionPt).toBeUndefined();
  });

  test('rejects an out-of-range position', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '越界');
    expect(() =>
      engine.apply(doc, [{ type: 'setRunStyle', blockId, positionPt: 500 } as never])
    ).toThrow();
  });
});

describe('Word hidden text', () => {
  type HiddenBlock = { blockId: string; text: string; format?: Record<string, boolean> };
  const setup = (engine: DocxFormatEngine, text: string) => {
    const doc = engine.apply(engine.create('隐藏', 'blank').document, [
      { type: 'insertParagraph', text }
    ]);
    const block = (engine.inspect(doc.document).metadata.blocks as HiddenBlock[]).find(
      (item) => item.text === text
    )!;
    return { doc: doc.document, blockId: block.blockId };
  };
  const readFormat = (engine: DocxFormatEngine, doc: Uint8Array, blockId: string) =>
    (engine.inspect(doc).metadata.blocks as HiddenBlock[]).find((item) => item.blockId === blockId)!
      .format!;

  test('marks text hidden and reads it back', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '隐藏');
    const applied = engine.apply(doc, [{ type: 'setRunStyle', blockId, hidden: true }]);
    expect(readFormat(engine, applied.document, blockId).hidden).toBe(true);
    const xml = new TextDecoder().decode(
      new OoxmlPackage(applied.document).part('word/document.xml')
    );
    expect(xml).toContain('<w:vanish w:val="1"/>');
  });

  test('shows hidden text again with an explicit off', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '显示');
    const hidden = engine.apply(doc, [{ type: 'setRunStyle', blockId, hidden: true }]);
    const shown = engine.apply(hidden.document, [{ type: 'setRunStyle', blockId, hidden: false }]);
    expect(readFormat(engine, shown.document, blockId).hidden).toBeUndefined();
  });

  test('rejects a non-boolean hidden value', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '非法');
    expect(() =>
      engine.apply(doc, [{ type: 'setRunStyle', blockId, hidden: 'yes' } as never])
    ).toThrow();
  });
});

describe('Word paragraph pagination', () => {
  type FlowBlock = { blockId: string; text: string; format?: Record<string, boolean> };
  const setup = (engine: DocxFormatEngine, text: string) => {
    const doc = engine.apply(engine.create('分页', 'blank').document, [
      { type: 'insertParagraph', text }
    ]);
    const block = (engine.inspect(doc.document).metadata.blocks as FlowBlock[]).find(
      (item) => item.text === text
    )!;
    return { doc: doc.document, blockId: block.blockId };
  };
  const readFormat = (engine: DocxFormatEngine, doc: Uint8Array, blockId: string) =>
    (engine.inspect(doc).metadata.blocks as FlowBlock[]).find((item) => item.blockId === blockId)!
      .format!;

  test('writes and reads back keepNext, keepLines and widowControl', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '正文');
    const applied = engine.apply(doc, [
      { type: 'setParagraphStyle', blockId, keepNext: true, keepLines: true, widowControl: true }
    ]);
    const format = readFormat(engine, applied.document, blockId);
    expect(format.keepNext).toBe(true);
    expect(format.keepLines).toBe(true);
    expect(format.widowControl).toBe(true);
    const xml = new TextDecoder().decode(
      new OoxmlPackage(applied.document).part('word/document.xml')
    );
    expect(xml).toContain('<w:keepNext w:val="1"/>');
    expect(xml).toContain('<w:keepLines w:val="1"/>');
    expect(xml).toContain('<w:widowControl w:val="1"/>');
  });

  test('clears a pagination flag with an explicit off', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '正文');
    const on = engine.apply(doc, [{ type: 'setParagraphStyle', blockId, keepNext: true }]);
    const off = engine.apply(on.document, [
      { type: 'setParagraphStyle', blockId, keepNext: false }
    ]);
    expect(readFormat(engine, off.document, blockId).keepNext).toBeUndefined();
  });

  test('rejects a non-boolean pagination value', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '正文');
    expect(() =>
      engine.apply(doc, [{ type: 'setParagraphStyle', blockId, keepNext: 'yes' } as never])
    ).toThrow();
  });
});

describe('Word contextual spacing', () => {
  type SpacingBlock = { blockId: string; text: string; format?: Record<string, boolean> };
  const setup = (engine: DocxFormatEngine, text: string) => {
    const doc = engine.apply(engine.create('间距', 'blank').document, [
      { type: 'insertParagraph', text }
    ]);
    const block = (engine.inspect(doc.document).metadata.blocks as SpacingBlock[]).find(
      (item) => item.text === text
    )!;
    return { doc: doc.document, blockId: block.blockId };
  };
  const readFormat = (engine: DocxFormatEngine, doc: Uint8Array, blockId: string) =>
    (engine.inspect(doc).metadata.blocks as SpacingBlock[]).find(
      (item) => item.blockId === blockId
    )!.format!;

  test('enables contextual spacing and reads it back', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '正文');
    const applied = engine.apply(doc, [
      { type: 'setParagraphStyle', blockId, contextualSpacing: true }
    ]);
    expect(readFormat(engine, applied.document, blockId).contextualSpacing).toBe(true);
    const xml = new TextDecoder().decode(
      new OoxmlPackage(applied.document).part('word/document.xml')
    );
    expect(xml).toContain('<w:contextualSpacing w:val="1"/>');
  });

  test('clears contextual spacing with an explicit off', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '正文');
    const on = engine.apply(doc, [{ type: 'setParagraphStyle', blockId, contextualSpacing: true }]);
    const off = engine.apply(on.document, [
      { type: 'setParagraphStyle', blockId, contextualSpacing: false }
    ]);
    expect(readFormat(engine, off.document, blockId).contextualSpacing).toBeUndefined();
  });

  test('rejects a non-boolean contextual spacing value', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '正文');
    expect(() =>
      engine.apply(doc, [{ type: 'setParagraphStyle', blockId, contextualSpacing: 'yes' } as never])
    ).toThrow();
  });
});

describe('Word kerning', () => {
  type KernBlock = { blockId: string; text: string; format?: Record<string, number> };
  const setup = (engine: DocxFormatEngine, text: string) => {
    const doc = engine.apply(engine.create('字距', 'blank').document, [
      { type: 'insertParagraph', text }
    ]);
    const block = (engine.inspect(doc.document).metadata.blocks as KernBlock[]).find(
      (item) => item.text === text
    )!;
    return { doc: doc.document, blockId: block.blockId };
  };
  const readFormat = (engine: DocxFormatEngine, doc: Uint8Array, blockId: string) =>
    (engine.inspect(doc).metadata.blocks as KernBlock[]).find((item) => item.blockId === blockId)!
      .format!;

  test('sets a kerning threshold and reads it back in points', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '正文');
    const applied = engine.apply(doc, [{ type: 'setRunStyle', blockId, kerningPt: 12 }]);
    expect(readFormat(engine, applied.document, blockId).kerningPt).toBe(12);
    const xml = new TextDecoder().decode(
      new OoxmlPackage(applied.document).part('word/document.xml')
    );
    expect(xml).toContain('<w:kern w:val="24"/>');
  });

  test('disables kerning with zero', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '正文');
    const on = engine.apply(doc, [{ type: 'setRunStyle', blockId, kerningPt: 12 }]);
    const off = engine.apply(on.document, [{ type: 'setRunStyle', blockId, kerningPt: 0 }]);
    expect(readFormat(engine, off.document, blockId).kerningPt).toBeUndefined();
  });

  test('rejects an out-of-range kerning threshold', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '正文');
    expect(() =>
      engine.apply(doc, [{ type: 'setRunStyle', blockId, kerningPt: 500 } as never])
    ).toThrow();
  });
});

describe('Word snap to grid', () => {
  type GridBlock = { blockId: string; text: string; format?: Record<string, boolean> };
  const setup = (engine: DocxFormatEngine, text: string) => {
    const doc = engine.apply(engine.create('网格', 'blank').document, [
      { type: 'insertParagraph', text }
    ]);
    const block = (engine.inspect(doc.document).metadata.blocks as GridBlock[]).find(
      (item) => item.text === text
    )!;
    return { doc: doc.document, blockId: block.blockId };
  };
  const readFormat = (engine: DocxFormatEngine, doc: Uint8Array, blockId: string) =>
    (engine.inspect(doc).metadata.blocks as GridBlock[]).find((item) => item.blockId === blockId)!
      .format!;

  test('enables snap to grid and reads it back', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '正文');
    const applied = engine.apply(doc, [{ type: 'setParagraphStyle', blockId, snapToGrid: true }]);
    expect(readFormat(engine, applied.document, blockId).snapToGrid).toBe(true);
    const xml = new TextDecoder().decode(
      new OoxmlPackage(applied.document).part('word/document.xml')
    );
    expect(xml).toContain('<w:snapToGrid w:val="1"/>');
  });

  test('clears snap to grid with an explicit off', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '正文');
    const on = engine.apply(doc, [{ type: 'setParagraphStyle', blockId, snapToGrid: true }]);
    const off = engine.apply(on.document, [
      { type: 'setParagraphStyle', blockId, snapToGrid: false }
    ]);
    expect(readFormat(engine, off.document, blockId).snapToGrid).toBeUndefined();
  });

  test('rejects a non-boolean snap to grid value', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '正文');
    expect(() =>
      engine.apply(doc, [{ type: 'setParagraphStyle', blockId, snapToGrid: 'yes' } as never])
    ).toThrow();
  });
});

describe('Word auto spacing', () => {
  type AutoSpaceBlock = { blockId: string; text: string; format?: Record<string, boolean> };
  const setup = (engine: DocxFormatEngine, text: string) => {
    const doc = engine.apply(engine.create('间距', 'blank').document, [
      { type: 'insertParagraph', text }
    ]);
    const block = (engine.inspect(doc.document).metadata.blocks as AutoSpaceBlock[]).find(
      (item) => item.text === text
    )!;
    return { doc: doc.document, blockId: block.blockId };
  };
  const readFormat = (engine: DocxFormatEngine, doc: Uint8Array, blockId: string) =>
    (engine.inspect(doc).metadata.blocks as AutoSpaceBlock[]).find(
      (item) => item.blockId === blockId
    )!.format!;

  test('writes and reads back autoSpaceDE and autoSpaceDN', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '正文');
    const applied = engine.apply(doc, [
      { type: 'setParagraphStyle', blockId, autoSpaceDE: true, autoSpaceDN: true }
    ]);
    const format = readFormat(engine, applied.document, blockId);
    expect(format.autoSpaceDE).toBe(true);
    expect(format.autoSpaceDN).toBe(true);
    const xml = new TextDecoder().decode(
      new OoxmlPackage(applied.document).part('word/document.xml')
    );
    expect(xml).toContain('<w:autoSpaceDE w:val="1"/>');
    expect(xml).toContain('<w:autoSpaceDN w:val="1"/>');
  });

  test('clears an auto spacing flag with an explicit off', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '正文');
    const on = engine.apply(doc, [{ type: 'setParagraphStyle', blockId, autoSpaceDE: true }]);
    const off = engine.apply(on.document, [
      { type: 'setParagraphStyle', blockId, autoSpaceDE: false }
    ]);
    expect(readFormat(engine, off.document, blockId).autoSpaceDE).toBeUndefined();
  });

  test('rejects a non-boolean auto spacing value', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '正文');
    expect(() =>
      engine.apply(doc, [{ type: 'setParagraphStyle', blockId, autoSpaceDE: 'yes' } as never])
    ).toThrow();
  });
});

describe('Word Asian typography line breaking', () => {
  const partText = (content: Uint8Array, part: string) =>
    new TextDecoder().decode(new OoxmlPackage(content).part(part));
  const setup = (engine: DocxFormatEngine, text: string) => {
    const doc = engine.apply(engine.create('版式', 'blank').document, [
      { type: 'insertParagraph', text }
    ]);
    const block = (
      engine.inspect(doc.document).metadata.blocks as Array<{ blockId: string; text: string }>
    ).find((item) => item.text === text)!;
    return { doc: doc.document, blockId: block.blockId };
  };
  const readFormat = (engine: DocxFormatEngine, content: Uint8Array, blockId: string) => {
    const block = (
      engine.inspect(content).metadata.blocks as Array<{
        blockId: string;
        format?: { overflowPunct?: boolean; wordWrap?: boolean };
      }>
    ).find((item) => item.blockId === blockId)!;
    return block.format ?? {};
  };

  test('writes and reads back overflowPunct and wordWrap', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '中文 English');
    const applied = engine.apply(doc, [
      { type: 'setParagraphStyle', blockId, overflowPunct: true, wordWrap: true }
    ]).document;
    const format = readFormat(engine, applied, blockId);
    expect(format.overflowPunct).toBe(true);
    expect(format.wordWrap).toBe(true);
    const xml = partText(applied, 'word/document.xml');
    expect(xml).toContain('<w:overflowPunct w:val="1"/>');
    expect(xml).toContain('<w:wordWrap w:val="1"/>');
  });

  test('explicit false clears the flag from the reader', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    const on = engine.apply(doc, [{ type: 'setParagraphStyle', blockId, wordWrap: true }]).document;
    const off = engine.apply(on, [
      { type: 'setParagraphStyle', blockId, wordWrap: false }
    ]).document;
    expect(readFormat(engine, off, blockId).wordWrap).toBeUndefined();
  });

  test('rejects a non-boolean overflowPunct', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    expect(() =>
      engine.apply(doc, [{ type: 'setParagraphStyle', blockId, overflowPunct: 'yes' } as never])
    ).toThrow();
  });
});

describe('Word right-to-left paragraph direction', () => {
  const partText = (content: Uint8Array, part: string) =>
    new TextDecoder().decode(new OoxmlPackage(content).part(part));
  const setup = (engine: DocxFormatEngine, text: string) => {
    const doc = engine.apply(engine.create('方向', 'blank').document, [
      { type: 'insertParagraph', text }
    ]);
    const block = (
      engine.inspect(doc.document).metadata.blocks as Array<{ blockId: string; text: string }>
    ).find((item) => item.text === text)!;
    return { doc: doc.document, blockId: block.blockId };
  };
  const readFormat = (engine: DocxFormatEngine, content: Uint8Array, blockId: string) => {
    const block = (
      engine.inspect(content).metadata.blocks as Array<{
        blockId: string;
        format?: { rightToLeft?: boolean };
      }>
    ).find((item) => item.blockId === blockId)!;
    return block.format ?? {};
  };

  test('writes and reads back the bidi paragraph flag', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'שלום');
    const applied = engine.apply(doc, [
      { type: 'setParagraphStyle', blockId, rightToLeft: true }
    ]).document;
    expect(readFormat(engine, applied, blockId).rightToLeft).toBe(true);
    expect(partText(applied, 'word/document.xml')).toContain('<w:bidi w:val="1"/>');
  });

  test('explicit false clears the direction flag', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    const on = engine.apply(doc, [
      { type: 'setParagraphStyle', blockId, rightToLeft: true }
    ]).document;
    const off = engine.apply(on, [
      { type: 'setParagraphStyle', blockId, rightToLeft: false }
    ]).document;
    expect(readFormat(engine, off, blockId).rightToLeft).toBeUndefined();
  });

  test('rejects a non-boolean rightToLeft', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    expect(() =>
      engine.apply(doc, [{ type: 'setParagraphStyle', blockId, rightToLeft: 'yes' } as never])
    ).toThrow();
  });
});

describe('Word paragraph shading', () => {
  const partText = (content: Uint8Array, part: string) =>
    new TextDecoder().decode(new OoxmlPackage(content).part(part));
  const setup = (engine: DocxFormatEngine, text: string) => {
    const doc = engine.apply(engine.create('底纹', 'blank').document, [
      { type: 'insertParagraph', text }
    ]);
    const block = (
      engine.inspect(doc.document).metadata.blocks as Array<{ blockId: string; text: string }>
    ).find((item) => item.text === text)!;
    return { doc: doc.document, blockId: block.blockId };
  };
  const readFormat = (engine: DocxFormatEngine, content: Uint8Array, blockId: string) => {
    const block = (
      engine.inspect(content).metadata.blocks as Array<{
        blockId: string;
        format?: { paragraphShading?: string };
      }>
    ).find((item) => item.blockId === blockId)!;
    return block.format ?? {};
  };

  test('writes a paragraph shd fill and reads it back', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '正文');
    const applied = engine.apply(doc, [
      { type: 'setParagraphStyle', blockId, paragraphShading: '#FFF3EB' }
    ]).document;
    expect(readFormat(engine, applied, blockId).paragraphShading).toBe('#FFF3EB');
    const xml = partText(applied, 'word/document.xml');
    expect(xml).toContain('<w:shd w:val="clear" w:color="auto" w:fill="FFF3EB"/>');
  });

  test('clears the paragraph fill with none', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    const on = engine.apply(doc, [
      { type: 'setParagraphStyle', blockId, paragraphShading: '#FFF3EB' }
    ]).document;
    const off = engine.apply(on, [
      { type: 'setParagraphStyle', blockId, paragraphShading: 'none' }
    ]).document;
    expect(readFormat(engine, off, blockId).paragraphShading).toBe('none');
  });

  test('rejects an invalid paragraph fill color', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    expect(() =>
      engine.apply(doc, [{ type: 'setParagraphStyle', blockId, paragraphShading: 'red' } as never])
    ).toThrow();
  });
});

describe('Word hanging indent', () => {
  const partText = (content: Uint8Array, part: string) =>
    new TextDecoder().decode(new OoxmlPackage(content).part(part));
  const setup = (engine: DocxFormatEngine, text: string) => {
    const doc = engine.apply(engine.create('缩进', 'blank').document, [
      { type: 'insertParagraph', text }
    ]);
    const block = (
      engine.inspect(doc.document).metadata.blocks as Array<{ blockId: string; text: string }>
    ).find((item) => item.text === text)!;
    return { doc: doc.document, blockId: block.blockId };
  };
  const readFormat = (engine: DocxFormatEngine, content: Uint8Array, blockId: string) => {
    const block = (
      engine.inspect(content).metadata.blocks as Array<{
        blockId: string;
        format?: { hangingChars?: number; firstLineChars?: number; leftChars?: number };
      }>
    ).find((item) => item.blockId === blockId)!;
    return block.format ?? {};
  };

  test('writes a hanging indent and reads it back', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '正文');
    const applied = engine.apply(doc, [
      { type: 'setParagraphStyle', blockId, hangingChars: 2 }
    ]).document;
    expect(readFormat(engine, applied, blockId).hangingChars).toBe(2);
    expect(partText(applied, 'word/document.xml')).toContain('<w:ind w:hangingChars="200"/>');
  });

  test('a hanging indent replaces a first-line indent', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    const firstLine = engine.apply(doc, [
      { type: 'setParagraphStyle', blockId, firstLineChars: 2 }
    ]).document;
    const hanging = engine.apply(firstLine, [
      { type: 'setParagraphStyle', blockId, hangingChars: 2 }
    ]).document;
    const format = readFormat(engine, hanging, blockId);
    expect(format.hangingChars).toBe(2);
    expect(format.firstLineChars).toBeUndefined();
  });

  test('rejects a negative hanging indent', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    expect(() =>
      engine.apply(doc, [{ type: 'setParagraphStyle', blockId, hangingChars: -1 } as never])
    ).toThrow();
  });
});

describe('Word suppress auto hyphenation', () => {
  const partText = (content: Uint8Array, part: string) =>
    new TextDecoder().decode(new OoxmlPackage(content).part(part));
  const setup = (engine: DocxFormatEngine, text: string) => {
    const doc = engine.apply(engine.create('断字', 'blank').document, [
      { type: 'insertParagraph', text }
    ]);
    const block = (
      engine.inspect(doc.document).metadata.blocks as Array<{ blockId: string; text: string }>
    ).find((item) => item.text === text)!;
    return { doc: doc.document, blockId: block.blockId };
  };
  const readFormat = (engine: DocxFormatEngine, content: Uint8Array, blockId: string) => {
    const block = (
      engine.inspect(content).metadata.blocks as Array<{
        blockId: string;
        format?: { suppressAutoHyphens?: boolean };
      }>
    ).find((item) => item.blockId === blockId)!;
    return block.format ?? {};
  };

  test('writes and reads back the suppressAutoHyphens flag', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '正文');
    const applied = engine.apply(doc, [
      { type: 'setParagraphStyle', blockId, suppressAutoHyphens: true }
    ]).document;
    expect(readFormat(engine, applied, blockId).suppressAutoHyphens).toBe(true);
    expect(partText(applied, 'word/document.xml')).toContain('<w:suppressAutoHyphens w:val="1"/>');
  });

  test('explicit false clears the flag', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    const on = engine.apply(doc, [
      { type: 'setParagraphStyle', blockId, suppressAutoHyphens: true }
    ]).document;
    const off = engine.apply(on, [
      { type: 'setParagraphStyle', blockId, suppressAutoHyphens: false }
    ]).document;
    expect(readFormat(engine, off, blockId).suppressAutoHyphens).toBeUndefined();
  });

  test('rejects a non-boolean suppressAutoHyphens', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    expect(() =>
      engine.apply(doc, [
        { type: 'setParagraphStyle', blockId, suppressAutoHyphens: 'yes' } as never
      ])
    ).toThrow();
  });
});

describe('Word suppress line numbers', () => {
  const partText = (content: Uint8Array, part: string) =>
    new TextDecoder().decode(new OoxmlPackage(content).part(part));
  const setup = (engine: DocxFormatEngine, text: string) => {
    const doc = engine.apply(engine.create('行号', 'blank').document, [
      { type: 'insertParagraph', text }
    ]);
    const block = (
      engine.inspect(doc.document).metadata.blocks as Array<{ blockId: string; text: string }>
    ).find((item) => item.text === text)!;
    return { doc: doc.document, blockId: block.blockId };
  };
  const readFormat = (engine: DocxFormatEngine, content: Uint8Array, blockId: string) => {
    const block = (
      engine.inspect(content).metadata.blocks as Array<{
        blockId: string;
        format?: { suppressLineNumbers?: boolean };
      }>
    ).find((item) => item.blockId === blockId)!;
    return block.format ?? {};
  };

  test('writes and reads back the suppressLineNumbers flag', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '正文');
    const applied = engine.apply(doc, [
      { type: 'setParagraphStyle', blockId, suppressLineNumbers: true }
    ]).document;
    expect(readFormat(engine, applied, blockId).suppressLineNumbers).toBe(true);
    expect(partText(applied, 'word/document.xml')).toContain('<w:suppressLineNumbers w:val="1"/>');
  });

  test('explicit false clears the flag', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    const on = engine.apply(doc, [
      { type: 'setParagraphStyle', blockId, suppressLineNumbers: true }
    ]).document;
    const off = engine.apply(on, [
      { type: 'setParagraphStyle', blockId, suppressLineNumbers: false }
    ]).document;
    expect(readFormat(engine, off, blockId).suppressLineNumbers).toBeUndefined();
  });

  test('rejects a non-boolean suppressLineNumbers', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    expect(() =>
      engine.apply(doc, [
        { type: 'setParagraphStyle', blockId, suppressLineNumbers: 'yes' } as never
      ])
    ).toThrow();
  });
});

describe('Word line-based paragraph spacing', () => {
  const partText = (content: Uint8Array, part: string) =>
    new TextDecoder().decode(new OoxmlPackage(content).part(part));
  const setup = (engine: DocxFormatEngine, text: string) => {
    const doc = engine.apply(engine.create('间距', 'blank').document, [
      { type: 'insertParagraph', text }
    ]);
    const block = (
      engine.inspect(doc.document).metadata.blocks as Array<{ blockId: string; text: string }>
    ).find((item) => item.text === text)!;
    return { doc: doc.document, blockId: block.blockId };
  };
  const readFormat = (engine: DocxFormatEngine, content: Uint8Array, blockId: string) => {
    const block = (
      engine.inspect(content).metadata.blocks as Array<{
        blockId: string;
        format?: { spaceBeforeLines?: number; spaceAfterLines?: number };
      }>
    ).find((item) => item.blockId === blockId)!;
    return block.format ?? {};
  };

  test('writes beforeLines/afterLines and reads them back', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '正文');
    const applied = engine.apply(doc, [
      { type: 'setParagraphStyle', blockId, spaceBeforeLines: 1, spaceAfterLines: 0.5 }
    ]).document;
    const format = readFormat(engine, applied, blockId);
    expect(format.spaceBeforeLines).toBe(1);
    expect(format.spaceAfterLines).toBe(0.5);
    const xml = partText(applied, 'word/document.xml');
    expect(xml).toContain('w:beforeLines="100"');
    expect(xml).toContain('w:afterLines="50"');
  });

  test('switching to line spacing clears the point equivalent', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    const points = engine.apply(doc, [
      { type: 'setParagraphStyle', blockId, spaceBeforePt: 12 }
    ]).document;
    const lines = engine.apply(points, [
      { type: 'setParagraphStyle', blockId, spaceBeforeLines: 1 }
    ]).document;
    const xml = partText(lines, 'word/document.xml');
    expect(xml).toContain('w:beforeLines="100"');
    expect(xml).not.toContain('w:before="240"');
  });

  test('rejects a negative line spacing value', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    expect(() =>
      engine.apply(doc, [{ type: 'setParagraphStyle', blockId, spaceBeforeLines: -1 } as never])
    ).toThrow();
  });
});

describe('Word mirror indents', () => {
  const partText = (content: Uint8Array, part: string) =>
    new TextDecoder().decode(new OoxmlPackage(content).part(part));
  const setup = (engine: DocxFormatEngine, text: string) => {
    const doc = engine.apply(engine.create('镜像', 'blank').document, [
      { type: 'insertParagraph', text }
    ]);
    const block = (
      engine.inspect(doc.document).metadata.blocks as Array<{ blockId: string; text: string }>
    ).find((item) => item.text === text)!;
    return { doc: doc.document, blockId: block.blockId };
  };
  const readFormat = (engine: DocxFormatEngine, content: Uint8Array, blockId: string) => {
    const block = (
      engine.inspect(content).metadata.blocks as Array<{
        blockId: string;
        format?: { mirrorIndents?: boolean };
      }>
    ).find((item) => item.blockId === blockId)!;
    return block.format ?? {};
  };

  test('writes and reads back the mirrorIndents flag', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '正文');
    const applied = engine.apply(doc, [
      { type: 'setParagraphStyle', blockId, mirrorIndents: true }
    ]).document;
    expect(readFormat(engine, applied, blockId).mirrorIndents).toBe(true);
    expect(partText(applied, 'word/document.xml')).toContain('<w:mirrorIndents w:val="1"/>');
  });

  test('explicit false clears the flag', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    const on = engine.apply(doc, [
      { type: 'setParagraphStyle', blockId, mirrorIndents: true }
    ]).document;
    const off = engine.apply(on, [
      { type: 'setParagraphStyle', blockId, mirrorIndents: false }
    ]).document;
    expect(readFormat(engine, off, blockId).mirrorIndents).toBeUndefined();
  });

  test('rejects a non-boolean mirrorIndents', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    expect(() =>
      engine.apply(doc, [{ type: 'setParagraphStyle', blockId, mirrorIndents: 'yes' } as never])
    ).toThrow();
  });
});

describe('Word kinsoku line breaking', () => {
  const partText = (content: Uint8Array, part: string) =>
    new TextDecoder().decode(new OoxmlPackage(content).part(part));
  const setup = (engine: DocxFormatEngine, text: string) => {
    const doc = engine.apply(engine.create('禁则', 'blank').document, [
      { type: 'insertParagraph', text }
    ]);
    const block = (
      engine.inspect(doc.document).metadata.blocks as Array<{ blockId: string; text: string }>
    ).find((item) => item.text === text)!;
    return { doc: doc.document, blockId: block.blockId };
  };
  const readFormat = (engine: DocxFormatEngine, content: Uint8Array, blockId: string) => {
    const block = (
      engine.inspect(content).metadata.blocks as Array<{
        blockId: string;
        format?: { kinsoku?: boolean };
      }>
    ).find((item) => item.blockId === blockId)!;
    return block.format ?? {};
  };

  test('writes and reads back the kinsoku flag', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '正文');
    const applied = engine.apply(doc, [
      { type: 'setParagraphStyle', blockId, kinsoku: true }
    ]).document;
    expect(readFormat(engine, applied, blockId).kinsoku).toBe(true);
    expect(partText(applied, 'word/document.xml')).toContain('<w:kinsoku w:val="1"/>');
  });

  test('explicit false clears the flag', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    const on = engine.apply(doc, [{ type: 'setParagraphStyle', blockId, kinsoku: true }]).document;
    const off = engine.apply(on, [{ type: 'setParagraphStyle', blockId, kinsoku: false }]).document;
    expect(readFormat(engine, off, blockId).kinsoku).toBeUndefined();
  });

  test('rejects a non-boolean kinsoku', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    expect(() =>
      engine.apply(doc, [{ type: 'setParagraphStyle', blockId, kinsoku: 'yes' } as never])
    ).toThrow();
  });
});

describe('Word top line punctuation', () => {
  const partText = (content: Uint8Array, part: string) =>
    new TextDecoder().decode(new OoxmlPackage(content).part(part));
  const setup = (engine: DocxFormatEngine, text: string) => {
    const doc = engine.apply(engine.create('悬挂', 'blank').document, [
      { type: 'insertParagraph', text }
    ]);
    const block = (
      engine.inspect(doc.document).metadata.blocks as Array<{ blockId: string; text: string }>
    ).find((item) => item.text === text)!;
    return { doc: doc.document, blockId: block.blockId };
  };
  const readFormat = (engine: DocxFormatEngine, content: Uint8Array, blockId: string) => {
    const block = (
      engine.inspect(content).metadata.blocks as Array<{
        blockId: string;
        format?: { topLinePunct?: boolean };
      }>
    ).find((item) => item.blockId === blockId)!;
    return block.format ?? {};
  };

  test('writes and reads back the topLinePunct flag', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '正文');
    const applied = engine.apply(doc, [
      { type: 'setParagraphStyle', blockId, topLinePunct: true }
    ]).document;
    expect(readFormat(engine, applied, blockId).topLinePunct).toBe(true);
    expect(partText(applied, 'word/document.xml')).toContain('<w:topLinePunct w:val="1"/>');
  });

  test('explicit false clears the flag', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    const on = engine.apply(doc, [
      { type: 'setParagraphStyle', blockId, topLinePunct: true }
    ]).document;
    const off = engine.apply(on, [
      { type: 'setParagraphStyle', blockId, topLinePunct: false }
    ]).document;
    expect(readFormat(engine, off, blockId).topLinePunct).toBeUndefined();
  });

  test('rejects a non-boolean topLinePunct', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    expect(() =>
      engine.apply(doc, [{ type: 'setParagraphStyle', blockId, topLinePunct: 'yes' } as never])
    ).toThrow();
  });
});

describe('Word no-proof run formatting', () => {
  const partText = (content: Uint8Array, part: string) =>
    new TextDecoder().decode(new OoxmlPackage(content).part(part));
  const setup = (engine: DocxFormatEngine, text: string) => {
    const doc = engine.apply(engine.create('拼写', 'blank').document, [
      { type: 'insertParagraph', text }
    ]);
    const block = (
      engine.inspect(doc.document).metadata.blocks as Array<{ blockId: string; text: string }>
    ).find((item) => item.text === text)!;
    return { doc: doc.document, blockId: block.blockId };
  };
  const readRun = (engine: DocxFormatEngine, content: Uint8Array, blockId: string) => {
    const block = (
      engine.inspect(content).metadata.blocks as Array<{
        blockId: string;
        runs?: Array<{ format?: { noProof?: boolean } }>;
      }>
    ).find((item) => item.blockId === blockId)!;
    return block.runs?.[0]?.format ?? {};
  };

  test('writes and reads back the noProof run flag', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'teh recieve');
    const applied = engine.apply(doc, [{ type: 'setRunStyle', blockId, noProof: true }]).document;
    expect(readRun(engine, applied, blockId).noProof).toBe(true);
    expect(partText(applied, 'word/document.xml')).toContain('<w:noProof w:val="1"/>');
  });

  test('explicit false clears the flag', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    const on = engine.apply(doc, [{ type: 'setRunStyle', blockId, noProof: true }]).document;
    const off = engine.apply(on, [{ type: 'setRunStyle', blockId, noProof: false }]).document;
    expect(readRun(engine, off, blockId).noProof).toBeUndefined();
  });

  test('rejects a non-boolean noProof', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    expect(() =>
      engine.apply(doc, [{ type: 'setRunStyle', blockId, noProof: 'yes' } as never])
    ).toThrow();
  });
});

describe('Word auto-adjust right indent', () => {
  const partText = (content: Uint8Array, part: string) =>
    new TextDecoder().decode(new OoxmlPackage(content).part(part));
  const setup = (engine: DocxFormatEngine, text: string) => {
    const doc = engine.apply(engine.create('缩进', 'blank').document, [
      { type: 'insertParagraph', text }
    ]);
    const block = (
      engine.inspect(doc.document).metadata.blocks as Array<{ blockId: string; text: string }>
    ).find((item) => item.text === text)!;
    return { doc: doc.document, blockId: block.blockId };
  };
  const readFormat = (engine: DocxFormatEngine, content: Uint8Array, blockId: string) => {
    const block = (
      engine.inspect(content).metadata.blocks as Array<{
        blockId: string;
        format?: { adjustRightInd?: boolean };
      }>
    ).find((item) => item.blockId === blockId)!;
    return block.format ?? {};
  };

  test('writes and reads back the adjustRightInd flag', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '正文');
    const applied = engine.apply(doc, [
      { type: 'setParagraphStyle', blockId, adjustRightInd: true }
    ]).document;
    expect(readFormat(engine, applied, blockId).adjustRightInd).toBe(true);
    expect(partText(applied, 'word/document.xml')).toContain('<w:adjustRightInd w:val="1"/>');
  });

  test('explicit false clears the flag', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    const on = engine.apply(doc, [
      { type: 'setParagraphStyle', blockId, adjustRightInd: true }
    ]).document;
    const off = engine.apply(on, [
      { type: 'setParagraphStyle', blockId, adjustRightInd: false }
    ]).document;
    expect(readFormat(engine, off, blockId).adjustRightInd).toBeUndefined();
  });

  test('rejects a non-boolean adjustRightInd', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    expect(() =>
      engine.apply(doc, [{ type: 'setParagraphStyle', blockId, adjustRightInd: 'yes' } as never])
    ).toThrow();
  });
});

describe('Word right-to-left run formatting', () => {
  const partText = (content: Uint8Array, part: string) =>
    new TextDecoder().decode(new OoxmlPackage(content).part(part));
  const setup = (engine: DocxFormatEngine, text: string) => {
    const doc = engine.apply(engine.create('方向', 'blank').document, [
      { type: 'insertParagraph', text }
    ]);
    const block = (
      engine.inspect(doc.document).metadata.blocks as Array<{ blockId: string; text: string }>
    ).find((item) => item.text === text)!;
    return { doc: doc.document, blockId: block.blockId };
  };
  const readRun = (engine: DocxFormatEngine, content: Uint8Array, blockId: string) => {
    const block = (
      engine.inspect(content).metadata.blocks as Array<{
        blockId: string;
        runs?: Array<{ format?: { rtl?: boolean } }>;
      }>
    ).find((item) => item.blockId === blockId)!;
    return block.runs?.[0]?.format ?? {};
  };

  test('writes and reads back the rtl run flag', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'שלום');
    const applied = engine.apply(doc, [{ type: 'setRunStyle', blockId, rtl: true }]).document;
    expect(readRun(engine, applied, blockId).rtl).toBe(true);
    expect(partText(applied, 'word/document.xml')).toContain('<w:rtl w:val="1"/>');
  });

  test('explicit false clears the flag', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    const on = engine.apply(doc, [{ type: 'setRunStyle', blockId, rtl: true }]).document;
    const off = engine.apply(on, [{ type: 'setRunStyle', blockId, rtl: false }]).document;
    expect(readRun(engine, off, blockId).rtl).toBeUndefined();
  });

  test('rejects a non-boolean rtl', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    expect(() =>
      engine.apply(doc, [{ type: 'setRunStyle', blockId, rtl: 'yes' } as never])
    ).toThrow();
  });
});

describe('Word web-hidden run formatting', () => {
  const partText = (content: Uint8Array, part: string) =>
    new TextDecoder().decode(new OoxmlPackage(content).part(part));
  const setup = (engine: DocxFormatEngine, text: string) => {
    const doc = engine.apply(engine.create('隐藏', 'blank').document, [
      { type: 'insertParagraph', text }
    ]);
    const block = (
      engine.inspect(doc.document).metadata.blocks as Array<{ blockId: string; text: string }>
    ).find((item) => item.text === text)!;
    return { doc: doc.document, blockId: block.blockId };
  };
  const readRun = (engine: DocxFormatEngine, content: Uint8Array, blockId: string) => {
    const block = (
      engine.inspect(content).metadata.blocks as Array<{
        blockId: string;
        runs?: Array<{ format?: { webHidden?: boolean } }>;
      }>
    ).find((item) => item.blockId === blockId)!;
    return block.runs?.[0]?.format ?? {};
  };

  test('writes and reads back the webHidden run flag', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '正文');
    const applied = engine.apply(doc, [{ type: 'setRunStyle', blockId, webHidden: true }]).document;
    expect(readRun(engine, applied, blockId).webHidden).toBe(true);
    expect(partText(applied, 'word/document.xml')).toContain('<w:webHidden w:val="1"/>');
  });

  test('explicit false clears the flag', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    const on = engine.apply(doc, [{ type: 'setRunStyle', blockId, webHidden: true }]).document;
    const off = engine.apply(on, [{ type: 'setRunStyle', blockId, webHidden: false }]).document;
    expect(readRun(engine, off, blockId).webHidden).toBeUndefined();
  });

  test('rejects a non-boolean webHidden', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    expect(() =>
      engine.apply(doc, [{ type: 'setRunStyle', blockId, webHidden: 'yes' } as never])
    ).toThrow();
  });
});

describe('Word vertical character alignment', () => {
  const partText = (content: Uint8Array, part: string) =>
    new TextDecoder().decode(new OoxmlPackage(content).part(part));
  const setup = (engine: DocxFormatEngine, text: string) => {
    const doc = engine.apply(engine.create('对齐', 'blank').document, [
      { type: 'insertParagraph', text }
    ]);
    const block = (
      engine.inspect(doc.document).metadata.blocks as Array<{ blockId: string; text: string }>
    ).find((item) => item.text === text)!;
    return { doc: doc.document, blockId: block.blockId };
  };
  const readFormat = (engine: DocxFormatEngine, content: Uint8Array, blockId: string) => {
    const block = (
      engine.inspect(content).metadata.blocks as Array<{
        blockId: string;
        format?: { textAlignment?: string };
      }>
    ).find((item) => item.blockId === blockId)!;
    return block.format ?? {};
  };

  test('writes and reads back the textAlignment value', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '正文');
    const applied = engine.apply(doc, [
      { type: 'setParagraphStyle', blockId, textAlignment: 'center' }
    ]).document;
    expect(readFormat(engine, applied, blockId).textAlignment).toBe('center');
    expect(partText(applied, 'word/document.xml')).toContain('<w:textAlignment w:val="center"/>');
  });

  test('updates an existing alignment value', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    const top = engine.apply(doc, [
      { type: 'setParagraphStyle', blockId, textAlignment: 'top' }
    ]).document;
    const bottom = engine.apply(top, [
      { type: 'setParagraphStyle', blockId, textAlignment: 'bottom' }
    ]).document;
    expect(readFormat(engine, bottom, blockId).textAlignment).toBe('bottom');
  });

  test('rejects an unknown textAlignment value', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    expect(() =>
      engine.apply(doc, [{ type: 'setParagraphStyle', blockId, textAlignment: 'middle' } as never])
    ).toThrow();
  });
});

describe('Word all-caps run formatting', () => {
  const partText = (content: Uint8Array, part: string) =>
    new TextDecoder().decode(new OoxmlPackage(content).part(part));
  const setup = (engine: DocxFormatEngine, text: string) => {
    const doc = engine.apply(engine.create('大写', 'blank').document, [
      { type: 'insertParagraph', text }
    ]);
    const block = (
      engine.inspect(doc.document).metadata.blocks as Array<{ blockId: string; text: string }>
    ).find((item) => item.text === text)!;
    return { doc: doc.document, blockId: block.blockId };
  };
  const readRun = (engine: DocxFormatEngine, content: Uint8Array, blockId: string) => {
    const block = (
      engine.inspect(content).metadata.blocks as Array<{
        blockId: string;
        runs?: Array<{ format?: { caps?: boolean } }>;
      }>
    ).find((item) => item.blockId === blockId)!;
    return block.runs?.[0]?.format ?? {};
  };

  test('writes and reads back the caps run flag', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '正文');
    const applied = engine.apply(doc, [{ type: 'setRunStyle', blockId, caps: true }]).document;
    expect(readRun(engine, applied, blockId).caps).toBe(true);
    expect(partText(applied, 'word/document.xml')).toContain('<w:caps w:val="1"/>');
  });

  test('explicit false clears the flag', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    const on = engine.apply(doc, [{ type: 'setRunStyle', blockId, caps: true }]).document;
    const off = engine.apply(on, [{ type: 'setRunStyle', blockId, caps: false }]).document;
    expect(readRun(engine, off, blockId).caps).toBeUndefined();
  });

  test('rejects a non-boolean caps', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    expect(() =>
      engine.apply(doc, [{ type: 'setRunStyle', blockId, caps: 'yes' } as never])
    ).toThrow();
  });
});

describe('Word small-caps run formatting', () => {
  const partText = (content: Uint8Array, part: string) =>
    new TextDecoder().decode(new OoxmlPackage(content).part(part));
  const setup = (engine: DocxFormatEngine, text: string) => {
    const doc = engine.apply(engine.create('小型大写', 'blank').document, [
      { type: 'insertParagraph', text }
    ]);
    const block = (
      engine.inspect(doc.document).metadata.blocks as Array<{ blockId: string; text: string }>
    ).find((item) => item.text === text)!;
    return { doc: doc.document, blockId: block.blockId };
  };
  const readRun = (engine: DocxFormatEngine, content: Uint8Array, blockId: string) => {
    const block = (
      engine.inspect(content).metadata.blocks as Array<{
        blockId: string;
        runs?: Array<{ format?: { smallCaps?: boolean } }>;
      }>
    ).find((item) => item.blockId === blockId)!;
    return block.runs?.[0]?.format ?? {};
  };

  test('writes and reads back the smallCaps run flag', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '正文');
    const applied = engine.apply(doc, [{ type: 'setRunStyle', blockId, smallCaps: true }]).document;
    expect(readRun(engine, applied, blockId).smallCaps).toBe(true);
    expect(partText(applied, 'word/document.xml')).toContain('<w:smallCaps w:val="1"/>');
  });

  test('explicit false clears the flag', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    const on = engine.apply(doc, [{ type: 'setRunStyle', blockId, smallCaps: true }]).document;
    const off = engine.apply(on, [{ type: 'setRunStyle', blockId, smallCaps: false }]).document;
    expect(readRun(engine, off, blockId).smallCaps).toBeUndefined();
  });

  test('rejects a non-boolean smallCaps', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    expect(() =>
      engine.apply(doc, [{ type: 'setRunStyle', blockId, smallCaps: 'yes' } as never])
    ).toThrow();
  });
});

describe('Word specVanish run formatting', () => {
  const partText = (content: Uint8Array, part: string) =>
    new TextDecoder().decode(new OoxmlPackage(content).part(part));
  const setup = (engine: DocxFormatEngine, text: string) => {
    const doc = engine.apply(engine.create('大纲隐藏', 'blank').document, [
      { type: 'insertParagraph', text }
    ]);
    const block = (
      engine.inspect(doc.document).metadata.blocks as Array<{ blockId: string; text: string }>
    ).find((item) => item.text === text)!;
    return { doc: doc.document, blockId: block.blockId };
  };
  const readRun = (engine: DocxFormatEngine, content: Uint8Array, blockId: string) => {
    const block = (
      engine.inspect(content).metadata.blocks as Array<{
        blockId: string;
        runs?: Array<{ format?: { specVanish?: boolean } }>;
      }>
    ).find((item) => item.blockId === blockId)!;
    return block.runs?.[0]?.format ?? {};
  };

  test('writes and reads back the specVanish run flag', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '正文');
    const applied = engine.apply(doc, [
      { type: 'setRunStyle', blockId, specVanish: true }
    ]).document;
    expect(readRun(engine, applied, blockId).specVanish).toBe(true);
    expect(partText(applied, 'word/document.xml')).toContain('<w:specVanish w:val="1"/>');
  });

  test('explicit false clears the flag', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    const on = engine.apply(doc, [{ type: 'setRunStyle', blockId, specVanish: true }]).document;
    const off = engine.apply(on, [{ type: 'setRunStyle', blockId, specVanish: false }]).document;
    expect(readRun(engine, off, blockId).specVanish).toBeUndefined();
  });

  test('rejects a non-boolean specVanish', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    expect(() =>
      engine.apply(doc, [{ type: 'setRunStyle', blockId, specVanish: 'yes' } as never])
    ).toThrow();
  });
});

describe('Word complex-script run formatting', () => {
  const partText = (content: Uint8Array, part: string) =>
    new TextDecoder().decode(new OoxmlPackage(content).part(part));
  const setup = (engine: DocxFormatEngine, text: string) => {
    const doc = engine.apply(engine.create('复杂文字', 'blank').document, [
      { type: 'insertParagraph', text }
    ]);
    const block = (
      engine.inspect(doc.document).metadata.blocks as Array<{ blockId: string; text: string }>
    ).find((item) => item.text === text)!;
    return { doc: doc.document, blockId: block.blockId };
  };
  const readRun = (engine: DocxFormatEngine, content: Uint8Array, blockId: string) => {
    const block = (
      engine.inspect(content).metadata.blocks as Array<{
        blockId: string;
        runs?: Array<{ format?: { complexScript?: boolean } }>;
      }>
    ).find((item) => item.blockId === blockId)!;
    return block.runs?.[0]?.format ?? {};
  };

  test('writes and reads back the complexScript run flag', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '正文');
    const applied = engine.apply(doc, [
      { type: 'setRunStyle', blockId, complexScript: true }
    ]).document;
    expect(readRun(engine, applied, blockId).complexScript).toBe(true);
    expect(partText(applied, 'word/document.xml')).toContain('<w:cs w:val="1"/>');
  });

  test('explicit false clears the flag', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    const on = engine.apply(doc, [{ type: 'setRunStyle', blockId, complexScript: true }]).document;
    const off = engine.apply(on, [{ type: 'setRunStyle', blockId, complexScript: false }]).document;
    expect(readRun(engine, off, blockId).complexScript).toBeUndefined();
  });

  test('rejects a non-boolean complexScript', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    expect(() =>
      engine.apply(doc, [{ type: 'setRunStyle', blockId, complexScript: 'yes' } as never])
    ).toThrow();
  });
});

describe('Word right indent in characters', () => {
  const setup = (engine: DocxFormatEngine, text: string) => {
    const doc = engine.apply(engine.create('右缩进', 'blank').document, [
      { type: 'insertParagraph', text }
    ]);
    const block = (
      engine.inspect(doc.document).metadata.blocks as Array<{ blockId: string; text: string }>
    ).find((item) => item.text === text)!;
    return { doc: doc.document, blockId: block.blockId };
  };
  const readFormat = (engine: DocxFormatEngine, content: Uint8Array, blockId: string) => {
    const block = (
      engine.inspect(content).metadata.blocks as Array<{
        blockId: string;
        format?: { rightChars?: number };
      }>
    ).find((item) => item.blockId === blockId)!;
    return block.format ?? {};
  };

  test('writes and reads back rightChars', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, '正文');
    const applied = engine.apply(doc, [
      { type: 'setParagraphStyle', blockId, rightChars: 2 }
    ]).document;
    expect(readFormat(engine, applied, blockId).rightChars).toBe(2);
  });

  test('rightChars combines with leftChars on the same ind element', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    const applied = engine.apply(doc, [
      { type: 'setParagraphStyle', blockId, leftChars: 1, rightChars: 3 }
    ]).document;
    const format = readFormat(engine, applied, blockId) as {
      leftChars?: number;
      rightChars?: number;
    };
    expect(format.leftChars).toBe(1);
    expect(format.rightChars).toBe(3);
  });

  test('zero clears the right indent', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    const on = engine.apply(doc, [{ type: 'setParagraphStyle', blockId, rightChars: 4 }]).document;
    const off = engine.apply(on, [{ type: 'setParagraphStyle', blockId, rightChars: 0 }]).document;
    expect(readFormat(engine, off, blockId).rightChars).toBe(0);
  });

  test('rejects a rightChars above the 20-character bound', () => {
    const engine = new DocxFormatEngine();
    const { doc, blockId } = setup(engine, 'x');
    expect(() =>
      engine.apply(doc, [{ type: 'setParagraphStyle', blockId, rightChars: 21 } as never])
    ).toThrow();
  });
});

test('reads and removes standard run-contained ruby without losing adjacent text or base styles', () => {
  const engine = new DocxFormatEngine();
  const source = zipFromParts({
    'word/document.xml': bytes(
      `<w:document xmlns:w="${WORD}"><w:body><w:p><w:r><w:t>前😀</w:t></w:r><w:r><w:rPr><w:i/></w:rPr><w:t>甲</w:t><w:ruby><w:rt><w:r><w:t>zhōng wén</w:t></w:r></w:rt><w:rubyBase><w:r><w:rPr><w:b/></w:rPr><w:t>中文</w:t></w:r></w:rubyBase></w:ruby><w:t>乙</w:t></w:r></w:p></w:body></w:document>`
    )
  });
  expect(engine.inspect(source).metadata).toMatchObject({
    blocks: [
      {
        text: '前😀甲中文乙',
        editable: false,
        ruby: [{ text: '中文', rubyText: 'zhōng wén', start: 3 }]
      }
    ]
  });
  const removed = engine.apply(source, [
    { type: 'setRuby', blockId: 'p1', start: 3, count: 2, expectedText: '中文', rubyText: null }
  ]);
  expect(removed.metadata).toMatchObject({ blocks: [{ text: '前😀甲中文乙', editable: true }] });
  const xml = new TextDecoder().decode(
    new OoxmlPackage(removed.document).part('word/document.xml')
  );
  expect(xml).not.toContain('<w:ruby>');
  expect(xml).toContain('<w:rPr><w:b/></w:rPr><w:t>中文</w:t>');
  expect(xml).toContain('<w:rPr><w:i/></w:rPr><w:t>乙</w:t>');
});

test('rejects removing a guide when the expected base text is stale', () => {
  const engine = new DocxFormatEngine();
  const source = zipFromParts({
    'word/document.xml': bytes(
      `<w:document xmlns:w="${WORD}"><w:body><w:p><w:ruby><w:rt><w:r><w:t>xīn</w:t></w:r></w:rt><w:rubyBase><w:r><w:t>新</w:t></w:r></w:rubyBase></w:ruby></w:p></w:body></w:document>`
    )
  });
  expect(() =>
    engine.apply(source, [
      { type: 'setRuby', blockId: 'p1', start: 0, count: 1, expectedText: '旧', rubyText: null }
    ])
  ).toThrow(/expectedText/);
});

test('preserves ruby base namespace bindings when removing an imported guide', () => {
  const engine = new DocxFormatEngine();
  const source = zipFromParts({
    'word/document.xml': bytes(
      `<w:document xmlns:w="${WORD}"><w:body><w:p><w:r><w:ruby xmlns:x="${WORD}"><w:rt><w:r><w:t>zì</w:t></w:r></w:rt><w:rubyBase><x:r><x:rPr><x:b/></x:rPr><x:t>字</x:t></x:r></w:rubyBase></w:ruby></w:r></w:p></w:body></w:document>`
    )
  });
  const removed = engine.apply(source, [
    { type: 'setRuby', blockId: 'p1', start: 0, count: 1, expectedText: '字', rubyText: null }
  ]);
  expect(removed.metadata).toMatchObject({
    blocks: [{ text: '字', editable: true, runs: [{ text: '字', format: { bold: true } }] }]
  });
});

test('resolves fixed line spacing to a percent against the inherited font so the editor keeps it', () => {
  const engine = new DocxFormatEngine();
  const source = zipFromParts({
    'word/document.xml': bytes(
      `<w:document xmlns:w="${WORD}"><w:body><w:p><w:pPr><w:spacing w:line="290" w:lineRule="exact"/></w:pPr><w:r><w:rPr><w:sz w:val="32"/></w:rPr><w:t>公文</w:t></w:r></w:p></w:body></w:document>`
    )
  });
  // 29 pt fixed line over a 16 pt font is ~181.25% of the line box; the reader
  // keeps the exact rule in points but must also expose the percent the
  // renderer uses for line-height.
  const block = (engine.inspect(source).metadata as { blocks: Record<string, unknown>[] })
    .blocks[0]!;
  expect(block['format']).toMatchObject({
    lineSpacingPt: 14.5,
    lineSpacingRule: 'exact',
    lineSpacingPercent: (290 / 20 / 16) * 100
  });
  expect(JSON.stringify(block)).not.toContain('_lineSpacingTwips');
});
