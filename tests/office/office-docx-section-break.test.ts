import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';
import { DocxFormatEngine } from '../../packages/office/src/docx-format.js';
import { OoxmlPackage } from '../../packages/office/src/ooxml-package.js';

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

  it('preserves shared header and footer references on both sections', () => {
    const themed = engine.apply(blank(), [
      { type: 'insertPageNumber', target: 'header' },
      { type: 'insertPageNumber', target: 'footer' }
    ]).document;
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
    // Both sections retain the same stories.
    const addedSection = xml.slice(xml.indexOf('<w:sectPr>'), xml.indexOf('</w:sectPr>'));
    expect(addedSection).toContain('<w:pgSz');
    expect(addedSection).toContain('footerReference');
    expect(addedSection).toContain('headerReference');
    expect(countReferences(result)).toEqual({
      footer: before.footer * 2,
      header: before.header * 2
    });
    expect(addedSection.match(/<w:(?:header|footer)Reference[^>]*\/>/g)).toEqual(
      trailingSection(xml).match(/<w:(?:header|footer)Reference[^>]*\/>/g)
    );
    const sourceArchive = new OoxmlPackage(themed);
    const resultArchive = new OoxmlPackage(result);
    expect(resultArchive.names()).toEqual(sourceArchive.names());
    for (const name of sourceArchive.names()) {
      if (name !== 'word/document.xml')
        expect(resultArchive.part(name)).toEqual(sourceArchive.part(name));
    }
    // The trailing section still holds the theme's stories.
    expect(trailingSection(xml)).toContain('footerReference');
  });

  it.each(['continuous', 'nextPage'] as const)(
    'splits an earlier section with %s without changing later sections',
    (breakType) => {
      const source = blank();
      const originalSection =
        '<w:sectPr w:rsidR="00112233"><w:type w:val="oddPage"/>' +
        '<w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:left="1000" w:right="1200"/>' +
        '<w:cols w:num="1"/></w:sectPr>';
      const lastSection =
        '<w:sectPr><w:type w:val="evenPage"/>' +
        '<w:pgSz w:w="16838" w:h="11906"/><w:cols w:num="2"/></w:sectPr>';
      const body =
        '<w:p w14:paraId="00000001"><w:r><w:t>Alpha</w:t></w:r></w:p>' +
        '<w:p w14:paraId="00000002"><w:pPr>' +
        originalSection +
        '</w:pPr><w:r><w:t>Beta</w:t></w:r></w:p>' +
        '<w:p w14:paraId="00000003"><w:r><w:t>Gamma</w:t></w:r></w:p>' +
        lastSection;
      const xml = documentXml(source).replace(
        /(<w:body[^>]*>)[\s\S]*?(<\/w:body>)/,
        (_match, open: string, close: string) => open + body + close
      );
      const rebuilt = new OoxmlPackage(source).replace(
        'word/document.xml',
        new TextEncoder().encode(xml)
      );
      const first = blocks(rebuilt).find((block) => block.text === 'Alpha')!;
      const result = engine.apply(rebuilt, [
        {
          type: 'insertSectionBreak',
          blockId: first.blockId,
          expectedText: first.text,
          breakType
        }
      ]).document;
      const sections = documentXml(result).match(/<w:sectPr\b[^>]*>[\s\S]*?<\/w:sectPr>/g)!;
      expect(sections).toHaveLength(3);
      // The preceding half retains geometry, attributes and the old start type.
      expect(sections[0]).toBe(originalSection);
      expect(sections[1]).toBe(
        originalSection.replace(
          '<w:type w:val="oddPage"/>',
          breakType === 'nextPage' ? '' : '<w:type w:val="continuous"/>'
        )
      );
      expect(sections[2]).toBe(lastSection);
      expect(engine.inspect(result).metadata['pageLayout']).toMatchObject({ columns: 2 });
    }
  );

  it('places a new section type after story references and before page geometry', () => {
    const source = engine.apply(blank(), [{ type: 'insertPageNumber', target: 'header' }]).document;
    const first = blocks(source)[0]!;
    const result = engine.apply(source, [
      {
        type: 'insertSectionBreak',
        blockId: first.blockId,
        expectedText: first.text,
        breakType: 'continuous'
      }
    ]).document;
    const section = trailingSection(documentXml(result));
    expect(section.indexOf('headerReference')).toBeLessThan(section.indexOf('w:type'));
    expect(section.indexOf('w:type')).toBeLessThan(section.indexOf('w:pgSz'));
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
