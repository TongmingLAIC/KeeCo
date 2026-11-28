import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';
import { DocxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/docx-format.js';
import { OoxmlPackage } from '../../packages/plugins/src/modules/office/service/src/ooxml-package.js';

const engine = new DocxFormatEngine();
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const blank = () => engine.create('分栏符', 'blank').document;
const documentXml = (content: Uint8Array) =>
  decode(new OoxmlPackage(content).part('word/document.xml'));
type Block = { blockId: string; text: string; editable: boolean; columnBreak?: boolean };
const blocks = (content: Uint8Array) =>
  engine.inspect(content).metadata['blocks'] as unknown as Block[];
const columnBreakCount = (xml: string) => (xml.match(/<w:br w:type="column"\/>/g) ?? []).length;

describe('insertColumnBreak', () => {
  it('inserts a dedicated column-break paragraph before the trailing section', () => {
    const result = engine.apply(blank(), [{ type: 'insertColumnBreak' }]).document;
    const xml = documentXml(result);
    expect(columnBreakCount(xml)).toBe(1);
    // The break paragraph sits before the body's trailing sectPr.
    expect(xml.indexOf('<w:br w:type="column"/>')).toBeLessThan(xml.indexOf('<w:sectPr'));
    // It is a whole paragraph of its own, not a run inside existing text.
    expect(xml).toMatch(/<w:p\b[^>]*><w:r><w:br w:type="column"\/><\/w:r><\/w:p>/);
  });

  it('inserts immediately after the anchor paragraph', () => {
    const source = blank();
    const first = blocks(source)[0]!;
    const result = engine.apply(source, [
      { type: 'insertColumnBreak', afterBlockId: first.blockId }
    ]).document;
    const xml = documentXml(result);
    const anchorEnd = xml.indexOf(
      '</w:p>',
      xml.indexOf(`w14:paraId="${first.blockId.slice(1).toUpperCase()}"`)
    );
    expect(xml.indexOf('<w:br w:type="column"/>')).toBeGreaterThan(anchorEnd);
  });

  it('keeps surrounding text editable and the break intact through an edit', () => {
    // This is the whole point of a dedicated paragraph: a `br type="column"`
    // inside a text run would make the whole paragraph non-editable.
    const source = blank();
    const first = blocks(source)[0]!;
    const withBreak = engine.apply(source, [
      { type: 'insertColumnBreak', afterBlockId: first.blockId }
    ]).document;
    const after = blocks(withBreak);
    expect(after.find((block) => block.blockId === first.blockId)!.editable).toBe(true);
    const marker = after.find((block) => block.columnBreak);
    expect(marker).toBeDefined();
    expect(marker!.editable).toBe(false);
    // Editing the content paragraph preserves the break paragraph byte-for-byte.
    const edited = engine.apply(withBreak, [
      { type: 'setTextBody', blockId: first.blockId, text: 'changed' }
    ]).document;
    expect(columnBreakCount(documentXml(edited))).toBe(1);
    expect(blocks(edited).some((block) => block.columnBreak)).toBe(true);
  });

  it('does not mark a paragraph that carries text alongside a column break', () => {
    // A column break that arrives inside a real text run (for example from an
    // external document) must not make the editor treat the paragraph as a
    // dedicated break marker.
    const source = blank();
    const crafted = documentXml(source).replace(
      /(<w:r><w:t[^>]*>[^<]*<\/w:t><\/w:r>)/,
      '$1<w:r><w:br w:type="column"/></w:r><w:r><w:t>tail</w:t></w:r>'
    );
    const rebuilt = new OoxmlPackage(source).replace(
      'word/document.xml',
      new TextEncoder().encode(crafted)
    );
    const paragraph = blocks(rebuilt)[0]!;
    expect(paragraph.text).toContain('tail');
    expect(paragraph.columnBreak).toBeUndefined();
  });

  it('exposes the break marker on the paragraph view', () => {
    const result = engine.apply(blank(), [{ type: 'insertColumnBreak' }]).document;
    const marker = blocks(result).find((block) => block.columnBreak);
    expect(marker).toMatchObject({ columnBreak: true, editable: false });
    // A plain paragraph never carries the marker.
    expect(blocks(blank()).every((block) => !block.columnBreak)).toBe(true);
  });

  it('coexists with a two-column page layout', () => {
    const result = engine.apply(blank(), [
      { type: 'setPageLayout', pageLayout: { columns: 2 } },
      { type: 'insertColumnBreak' }
    ]).document;
    const metadata = engine.inspect(result).metadata;
    expect(metadata['pageLayout']).toMatchObject({ columns: 2 });
    expect(columnBreakCount(documentXml(result))).toBe(1);
  });

  it('rejects a missing anchor', () => {
    expect(() =>
      engine.apply(blank(), [{ type: 'insertColumnBreak', afterBlockId: 'p999' }])
    ).toThrow(/missing/);
  });

  it('rejects a paragraph inside a table cell', () => {
    const table = engine.apply(blank(), [{ type: 'insertTable', rows: 1, columns: 1 }]).document;
    const cell = blocks(table).find((block) => block.text === '')!;
    expect(() =>
      engine.apply(table, [{ type: 'insertColumnBreak', afterBlockId: cell.blockId }])
    ).toThrow(/not inside a table|missing/);
  });

  it('rejects invalid commands', () => {
    const source = blank();
    expect(() => engine.apply(source, [{ type: 'insertColumnBreak', extra: 1 }])).toThrow();
    expect(() =>
      engine.apply(source, [{ type: 'insertColumnBreak', afterBlockId: 'x1' }])
    ).toThrow();
  });

  it('exposes a matching JSON schema', () => {
    const schemas = engine.capabilities()['commandSchemas'] as Record<string, object>;
    expect(schemas['insertColumnBreak']).toBeDefined();
    const validate = new Ajv().compile(schemas['insertColumnBreak']!);
    expect(validate({ type: 'insertColumnBreak' })).toBe(true);
    expect(validate({ type: 'insertColumnBreak', afterBlockId: 'p1' })).toBe(true);
    expect(validate({ type: 'insertColumnBreak', afterBlockId: '' })).toBe(true);
    expect(validate({ type: 'insertColumnBreak', afterBlockId: 'x1' })).toBe(false);
    expect(validate({ type: 'insertColumnBreak', extra: 1 })).toBe(false);
  });
});
