import { describe, expect, it } from 'vitest';
import { OoxmlPackage } from '../../../../../office/src/ooxml-package';
import { XlsxFormatEngine } from '../../../../../office/src/xlsx-format';

/** The engine reads and writes these parts exactly as Excel does; no mocks. */
function sheetXml(document: Uint8Array, part = 'xl/worksheets/sheet1.xml'): string {
  return new TextDecoder().decode(new OoxmlPackage(document).part(part));
}

function workbookWithSourceSheet() {
  const engine = new XlsxFormatEngine();
  let document = (engine.create('数据') as { document: Uint8Array }).document;
  const sheetId = (engine.inspect(document).metadata as unknown as { sheets: SheetView[] })
    .sheets[0]!.sheetId;
  document = engine.apply(document, [{ type: 'addSheet', name: 'Data' }] as never).document;
  const dataId = (
    engine.inspect(document).metadata as unknown as { sheets: SheetView[] }
  ).sheets.find((sheet) => sheet.name === 'Data')!.sheetId;
  return { engine, sheetId, dataId, document };
}

interface SheetView {
  sheetId: string;
  name: string;
}

describe('xlsx data validation list source', () => {
  it('writes an absolute cross-sheet reference as a bare formula1', () => {
    const { engine, sheetId, document } = workbookWithSourceSheet();
    const result = engine.apply(document, [
      {
        type: 'setDataValidation',
        sheetId,
        range: 'B2:B5',
        kind: 'listSource',
        source: 'Data!$A$1:$A$10'
      }
    ] as never);
    expect(sheetXml(result.document)).toContain(
      '<dataValidation type="list" allowBlank="1" sqref="B2:B5"><formula1>Data!$A$1:$A$10</formula1></dataValidation>'
    );
  });

  it('accepts a same-sheet absolute reference and a quoted sheet name', () => {
    const { engine, sheetId, document } = workbookWithSourceSheet();
    const same = engine.apply(document, [
      {
        type: 'setDataValidation',
        sheetId,
        range: 'C2:C5',
        kind: 'listSource',
        source: '$A$1:$A$3'
      }
    ] as never);
    expect(sheetXml(same.document)).toContain('<formula1>$A$1:$A$3</formula1>');

    const quoted = engine.apply(document, [
      {
        type: 'setDataValidation',
        sheetId,
        range: 'D2:D5',
        kind: 'listSource',
        source: "'Q1 Data'!$A$1:$A$3"
      }
    ] as never);
    expect(sheetXml(quoted.document)).toContain("<formula1>'Q1 Data'!$A$1:$A$3</formula1>");
  });

  it('rejects a list source that is not a plain A1 range', () => {
    const { engine, sheetId, document } = workbookWithSourceSheet();
    for (const source of [
      '=Data!A1:A3',
      'Data!A1:A3,B1:B3',
      'SUM(A1:A3)',
      'Data!A:A',
      'A1',
      'Data!A1'
    ]) {
      expect(() =>
        engine.apply(document, [
          { type: 'setDataValidation', sheetId, range: 'B2:B5', kind: 'listSource', source }
        ] as never)
      ).toThrow(/Spreadsheet range is invalid/);
    }
  });

  it('invalidates the reference to #REF! when the source sheet is deleted', () => {
    const { engine, sheetId, dataId, document } = workbookWithSourceSheet();
    const added = engine.apply(document, [
      {
        type: 'setDataValidation',
        sheetId,
        range: 'B2:B5',
        kind: 'listSource',
        source: 'Data!$A$1:$A$10'
      }
    ] as never);
    const deleted = engine.apply(added.document, [
      { type: 'deleteSheet', sheetId: dataId }
    ] as never);
    expect(sheetXml(deleted.document)).toContain('<formula1>#REF!</formula1>');
  });

  it('follows the new name when the source sheet is renamed', () => {
    const { engine, sheetId, dataId, document } = workbookWithSourceSheet();
    const added = engine.apply(document, [
      {
        type: 'setDataValidation',
        sheetId,
        range: 'B2:B5',
        kind: 'listSource',
        source: 'Data!$A$1:$A$10'
      }
    ] as never);
    const renamed = engine.apply(added.document, [
      { type: 'renameSheet', sheetId: dataId, name: '城市' }
    ] as never);
    expect(sheetXml(renamed.document)).toContain('<formula1>城市!$A$1:$A$10</formula1>');
  });
});

describe('xlsx conditional format expression rule', () => {
  it('writes an expression rule with its fill in a shared dxf', () => {
    const { engine, sheetId, document } = workbookWithSourceSheet();
    const result = engine.apply(document, [
      {
        type: 'setConditionalFormat',
        sheetId,
        range: 'C2:C20',
        rule: { expression: '$B2>100', fill: '#FF0000' }
      }
    ] as never);
    expect(sheetXml(result.document)).toContain(
      '<cfRule type="expression" dxfId="0" priority="1"><formula>$B2&gt;100</formula></cfRule>'
    );
    const styles = new TextDecoder().decode(
      new OoxmlPackage(result.document).part('xl/styles.xml')
    );
    expect(styles).toContain('<bgColor rgb="FFFF0000"/>');
  });

  it('invalidates the referenced sheet in an expression to #REF! on delete', () => {
    const { engine, sheetId, dataId, document } = workbookWithSourceSheet();
    const added = engine.apply(document, [
      {
        type: 'setConditionalFormat',
        sheetId,
        range: 'C2:C20',
        rule: { expression: 'Data!$B2>100', fill: '#FF0000' }
      }
    ] as never);
    const deleted = engine.apply(added.document, [
      { type: 'deleteSheet', sheetId: dataId }
    ] as never);
    expect(sheetXml(deleted.document)).toContain('<formula>#REF!&gt;100</formula>');
  });

  it('gives each rule a unique priority when several overlap', () => {
    const { engine, sheetId, document } = workbookWithSourceSheet();
    const one = engine.apply(document, [
      {
        type: 'setConditionalFormat',
        sheetId,
        range: 'C2:C20',
        rule: { expression: '$B2>100', fill: '#FF0000' }
      }
    ] as never);
    const two = engine.apply(one.document, [
      {
        type: 'setConditionalFormat',
        sheetId,
        range: 'D2:D20',
        rule: { operator: 'greaterThan', value1: '5', fill: '#00FF00' }
      }
    ] as never);
    const xml = sheetXml(two.document);
    const priorities = [...xml.matchAll(/priority="(\d+)"/g)].map((match) => Number(match[1]));
    expect(new Set(priorities).size).toBe(priorities.length);
    expect(priorities).toEqual([1, 2]);
  });
});
