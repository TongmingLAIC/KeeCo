import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';
import { DocxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/docx-format.js';
import { OoxmlPackage } from '../../packages/plugins/src/modules/office/service/src/ooxml-package.js';

const engine = new DocxFormatEngine();
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const blank = () => engine.create('分节', 'blank').document;
const documentXml = (content: Uint8Array) =>
  decode(new OoxmlPackage(content).part('word/document.xml'));
const blocks = (content: Uint8Array) =>
  engine.inspect(content).metadata['blocks'] as Array<{ blockId: string; text: string }>;

/** The trailing (last) section's properties, as raw markup. */
const trailingSection = (xml: string) => {
  const start = xml.lastIndexOf('<w:sectPr');
  return xml.slice(start);
};

describe('insertSectionBreak', () => {
  it('moves the section into the paragraph and starts a new one at the end', () => {
    const source = blank();
    const first = blocks(source)[0]!;
    const result = engine.apply(source, [
      {
        type: 'insertSectionBreak',
        blockId: first.blockId,
        expectedText: first.text,
        breakType: 'continuous'
      }
    ]).document;
    const xml = documentXml(result);
    // The preceding section's sectPr now lives inside the paragraph's pPr,
    // which is CT_P's first child, so it precedes the paragraph's runs.
    const paragraph = xml.slice(xml.indexOf('<w:p '), xml.indexOf('</w:p>'));
    expect(paragraph).toContain('<w:pPr>');
    expect(paragraph).toContain('<w:sectPr>');
    expect(paragraph.indexOf('<w:sectPr>')).toBeLessThan(paragraph.indexOf('</w:r>'));
    // The trailing section declares how the new section begins.
    expect(trailingSection(xml).startsWith('<w:sectPr><w:type w:val="continuous"/>')).toBe(true);
    expect(xml.match(/<w:sectPr/g)?.length).toBe(2);
  });

  it('writes the matching w:type for every non-default break type', () => {
    for (const breakType of ['continuous', 'evenPage', 'oddPage'] as const) {
      const source = blank();
      const first = blocks(source)[0]!;
      const result = engine.apply(source, [
        {
          type: 'insertSectionBreak',
          blockId: first.blockId,
          expectedText: first.text,
          breakType
        }
      ]).document;
      expect(trailingSection(documentXml(result))).toContain(`<w:type w:val="${breakType}"/>`);
    }
  });

  it('omits w:type for the default nextPage break', () => {
    const source = blank();
    const first = blocks(source)[0]!;
    const result = engine.apply(source, [
      {
        type: 'insertSectionBreak',
        blockId: first.blockId,
        expectedText: first.text,
        breakType: 'nextPage'
      }
    ]).document;
    const trailing = trailingSection(documentXml(result));
    expect(trailing).toContain('<w:sectPr>');
    expect(trailing).not.toContain('<w:type');
    // Both sections still exist; only the break kind is implicit.
    expect(documentXml(result).match(/<w:sectPr/g)?.length).toBe(2);
  });

  it('keeps header and footer references only on the trailing section', () => {
    const themed = engine.create('分节', 'plain').document;
    const countReferences = (content: Uint8Array) => {
      const xml = documentXml(content);
      return {
        footer: xml.match(/footerReference/g)?.length ?? 0,
        header: xml.match(/headerReference/g)?.length ?? 0
      };
    };
    const before = countReferences(themed);
    // Split after the first block, so the sectPr this command adds is the first
    // paragraph-level one in document order.
    const first = blocks(themed)[0]!;
    const result = engine.apply(themed, [
      {
        type: 'insertSectionBreak',
        blockId: first.blockId,
        expectedText: first.text,
        breakType: 'nextPage'
      }
    ]).document;
    const xml = documentXml(result);
    // The copy carries geometry but claims no story part, so the document-wide
    // reference counts are unchanged: the trailing section keeps its stories.
    const addedSection = xml.slice(xml.indexOf('<w:sectPr>'), xml.indexOf('</w:sectPr>'));
    expect(addedSection).toContain('<w:pgSz');
    expect(addedSection).not.toContain('footerReference');
    expect(addedSection).not.toContain('headerReference');
    expect(countReferences(result)).toEqual(before);
    // The trailing section still holds the theme's stories.
    expect(trailingSection(xml)).toContain('footerReference');
  });

  it('refuses to split a paragraph that already ends a section', () => {
    const source = blank();
    const first = blocks(source)[0]!;
    const once = engine.apply(source, [
      {
        type: 'insertSectionBreak',
        blockId: first.blockId,
        expectedText: first.text,
        breakType: 'continuous'
      }
    ]).document;
    const again = blocks(once)[0]!;
    expect(() =>
      engine.apply(once, [
        {
          type: 'insertSectionBreak',
          blockId: again.blockId,
          expectedText: again.text,
          breakType: 'continuous'
        }
      ])
    ).toThrow(/already ends a section/);
  });

  it('refuses a paragraph inside a table cell', () => {
    // A 1x1 table exposes its cell paragraph as a block; splitting it would put
    // a section boundary inside a table, which Word cannot represent.
    const table = engine.apply(blank(), [{ type: 'insertTable', rows: 1, columns: 1 }]).document;
    const cell = blocks(table).find((block) => block.text === '')!;
    expect(() =>
      engine.apply(table, [
        {
          type: 'insertSectionBreak',
          blockId: cell.blockId,
          expectedText: cell.text,
          breakType: 'continuous'
        }
      ])
    ).toThrow(/body paragraph/);
  });

  it('rejects a stale expectedText', () => {
    const source = blank();
    const first = blocks(source)[0]!;
    expect(() =>
      engine.apply(source, [
        {
          type: 'insertSectionBreak',
          blockId: first.blockId,
          expectedText: first.text + ' stale',
          breakType: 'continuous'
        }
      ])
    ).toThrow(/no longer matches/);
  });

  it('gives the last section its own page layout after a break', () => {
    const source = blank();
    const first = blocks(source)[0]!;
    const result = engine.apply(source, [
      {
        type: 'insertSectionBreak',
        blockId: first.blockId,
        expectedText: first.text,
        breakType: 'continuous'
      },
      { type: 'setPageLayout', pageLayout: { columns: 2 } }
    ]).document;
    const metadata = engine.inspect(result).metadata;
    expect(metadata['pageLayout']).toMatchObject({ columns: 2 });
    // The preceding section keeps a single column.
    const xml = documentXml(result);
    const leading = xml.slice(0, xml.lastIndexOf('<w:sectPr'));
    const carried = leading.slice(leading.lastIndexOf('<w:sectPr'));
    expect(carried).not.toContain('w:num="2"');
  });

  it('creates a section when the body has none', () => {
    // Strip the trailing sectPr to model a hand-written document.
    const source = blank();
    const xml = documentXml(source);
    const stripped = xml.replace(/<w:sectPr>[\s\S]*?<\/w:sectPr>/, '');
    const rebuilt = new OoxmlPackage(source).replace(
      'word/document.xml',
      new TextEncoder().encode(stripped)
    );
    const first = blocks(rebuilt)[0]!;
    const result = engine.apply(rebuilt, [
      {
        type: 'insertSectionBreak',
        blockId: first.blockId,
        expectedText: first.text,
        breakType: 'nextPage'
      }
    ]).document;
    const out = documentXml(result);
    expect(out.match(/<w:sectPr/g)?.length).toBe(2);
    expect(trailingSection(out)).toContain('<w:pgSz');
  });

  it('expands a self-closing pPr instead of appending past its slash', () => {
    const source = blank();
    const xml = documentXml(source).replace(
      /<w:p w14:paraId="[^"]*">[\s\S]*?<\/w:p>/,
      '<w:p w14:paraId="00000001"><w:pPr/><w:r><w:t>Hi</w:t></w:r></w:p>'
    );
    const rebuilt = new OoxmlPackage(source).replace(
      'word/document.xml',
      new TextEncoder().encode(xml)
    );
    const first = blocks(rebuilt)[0]!;
    const result = engine.apply(rebuilt, [
      {
        type: 'insertSectionBreak',
        blockId: first.blockId,
        expectedText: first.text,
        breakType: 'continuous'
      }
    ]).document;
    const out = documentXml(result);
    // The empty `<w:pPr/>` becomes `<w:pPr><w:sectPr>…</w:sectPr></w:pPr>`.
    expect(out).not.toContain('<w:pPr/>');
    expect(out).toMatch(/<w:pPr><w:sectPr>[\s\S]*?<\/w:sectPr><\/w:pPr>/);
    expect(trailingSection(out)).toContain('<w:type w:val="continuous"/>');
  });

  it('expands a self-closing paragraph so the pPr stays inside it', () => {
    // `<w:p/>` has no inner content; the pPr must not be written outside it.
    const source = blank();
    const xml = documentXml(source).replace(
      /<w:p w14:paraId="[^"]*">[\s\S]*?<\/w:p>/,
      '<w:p w14:paraId="00000001"/>'
    );
    const rebuilt = new OoxmlPackage(source).replace(
      'word/document.xml',
      new TextEncoder().encode(xml)
    );
    const first = blocks(rebuilt)[0]!;
    const result = engine.apply(rebuilt, [
      {
        type: 'insertSectionBreak',
        blockId: first.blockId,
        expectedText: first.text,
        breakType: 'continuous'
      }
    ]).document;
    const out = documentXml(result);
    expect(out).not.toContain('<w:p w14:paraId="00000001"/>');
    // The expanded paragraph contains its own pPr/sectPr.
    expect(out).toMatch(
      /<w:p w14:paraId="00000001"><w:pPr><w:sectPr>[\s\S]*?<\/w:sectPr><\/w:pPr><\/w:p>/
    );
    expect(trailingSection(out)).toContain('<w:type w:val="continuous"/>');
  });

  it('rejects a paragraph inside a content control (sdt)', () => {
    const source = blank();
    let xml = documentXml(source);
    xml = xml.replace(/(<w:body>)/, '$1<w:sdt><w:sdtContent>');
    xml = xml.replace(/(<w:sectPr>)/, '</w:sdtContent></w:sdt>$1');
    const rebuilt = new OoxmlPackage(source).replace(
      'word/document.xml',
      new TextEncoder().encode(xml)
    );
    const first = blocks(rebuilt)[0]!;
    expect(() =>
      engine.apply(rebuilt, [
        {
          type: 'insertSectionBreak',
          blockId: first.blockId,
          expectedText: first.text,
          breakType: 'continuous'
        }
      ])
    ).toThrow(/body paragraph/);
  });

  it('rejects invalid commands', () => {
    const source = blank();
    const first = blocks(source)[0]!;
    const base = {
      type: 'insertSectionBreak',
      blockId: first.blockId,
      expectedText: first.text,
      breakType: 'continuous'
    };
    expect(() => engine.apply(source, [{ ...base, extra: 1 }])).toThrow();
    expect(() => engine.apply(source, [{ ...base, breakType: 'section' }])).toThrow();
    expect(() => engine.apply(source, [{ ...base, blockId: 'x1' }])).toThrow();
    // A section break is paragraph-level: a stray `start` offset is rejected.
    expect(() => engine.apply(source, [{ ...base, start: 0 }])).toThrow();
  });

  it('exposes a matching JSON schema', () => {
    const schemas = engine.capabilities()['commandSchemas'] as Record<string, object>;
    expect(schemas['insertSectionBreak']).toBeDefined();
    const validate = new Ajv().compile(schemas['insertSectionBreak']!);
    const base = {
      type: 'insertSectionBreak',
      blockId: 'p1',
      expectedText: '',
      breakType: 'continuous'
    };
    expect(validate(base)).toBe(true);
    expect(validate({ ...base, breakType: 'nextPage' })).toBe(true);
    expect(validate({ ...base, breakType: 'section' })).toBe(false);
    expect(validate({ ...base, blockId: 'x1' })).toBe(false);
    expect(validate({ ...base, start: 0 })).toBe(false);
    expect(validate({ ...base, extra: 1 })).toBe(false);
    expect(validate({ type: 'insertSectionBreak', blockId: 'p1', expectedText: '' })).toBe(false);
  });
});
