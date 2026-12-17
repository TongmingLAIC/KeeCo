import { expect, test } from 'vitest';
import { zipFromParts } from '@keeco/office-kernel';
import { XlsxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/xlsx-format.js';
import { OoxmlPackage } from '../../packages/plugins/src/modules/office/service/src/ooxml-package.js';

const bytes = (value: string): Uint8Array => new TextEncoder().encode(value);
const SHEET = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';

const engine = new XlsxFormatEngine();
const sheetXml = (content: Uint8Array): string =>
  new TextDecoder().decode(new OoxmlPackage(content).part('xl/worksheets/sheet1.xml'));
const stylesXml = (content: Uint8Array): string =>
  new TextDecoder().decode(new OoxmlPackage(content).part('xl/styles.xml'));

function fixture(extra = ''): Uint8Array {
  return zipFromParts({
    '[Content_Types].xml': bytes(
      `<Types xmlns="${CONTENT_TYPES}"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-document.spreadsheetml.worksheet+xml"/></Types>`
    ),
    'xl/workbook.xml': bytes(
      `<workbook xmlns="${SHEET}" xmlns:r="${REL}"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>`
    ),
    'xl/_rels/workbook.xml.rels': bytes(
      `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL}/styles" Target="styles.xml"/></Relationships>`
    ),
    'xl/worksheets/sheet1.xml': bytes(
      `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>${extra}</worksheet>`
    ),
    'xl/styles.xml': bytes(
      `<styleSheet xmlns="${SHEET}"><fonts count="1"><font/></fonts><fills count="1"><fill/></fills><borders count="1"><border/></borders><cellXfs count="1"><xf numFmtId="0"/></cellXfs></styleSheet>`
    )
  });
}

test('writes a cellIs greaterThan rule with a new dxf fill', () => {
  const saved = engine.apply(fixture(), [
    {
      type: 'setConditionalFormat',
      sheetId: 's1',
      range: 'B2:B10',
      rule: { operator: 'greaterThan', value1: '100', fill: '#FF0000' }
    }
  ]);
  const sheet = sheetXml(saved.document);
  expect(sheet).toContain('<conditionalFormatting sqref="B2:B10">');
  expect(sheet).toContain('<cfRule type="cellIs" dxfId="0" priority="1" operator="greaterThan">');
  expect(sheet).toContain('<formula>100</formula>');
  const styles = stylesXml(saved.document);
  expect(styles).toContain('<dxfs count="1">');
  expect(styles).toContain('<bgColor rgb="FFFF0000"/>');
});

test('writes a between rule with two formulas', () => {
  const saved = engine.apply(fixture(), [
    {
      type: 'setConditionalFormat',
      sheetId: 's1',
      range: 'C1:C5',
      rule: { operator: 'between', value1: '10', value2: '20', fill: '#00FF00' }
    }
  ]);
  const sheet = sheetXml(saved.document);
  expect(sheet).toContain('operator="between"');
  expect(sheet).toContain('<formula>10</formula>');
  expect(sheet).toContain('<formula>20</formula>');
});

test('assigns a distinct priority after imported rules and retains it on replacement', () => {
  const imported =
    '<conditionalFormatting sqref="A1:B5"><cfRule type="cellIs" priority="3" operator="greaterThan" stopIfTrue="1"><formula>20</formula></cfRule></conditionalFormatting>';
  const added = engine.apply(fixture(imported), [
    {
      type: 'setConditionalFormat',
      sheetId: 's1',
      range: 'B2:B10',
      rule: { operator: 'greaterThan', value1: '100', fill: '#FF0000' }
    },
    {
      type: 'setConditionalFormat',
      sheetId: 's1',
      range: 'C1:C5',
      rule: { operator: 'lessThan', value1: '50', fill: '#FF0000' }
    }
  ]);
  const sheet = sheetXml(added.document);
  expect(sheet).toContain(imported);
  expect(sheet).toContain('<cfRule type="cellIs" dxfId="0" priority="4" operator="greaterThan">');
  expect(sheet).toContain('<cfRule type="cellIs" dxfId="0" priority="5" operator="lessThan">');

  const replaced = engine.apply(added.document, [
    {
      type: 'setConditionalFormat',
      sheetId: 's1',
      range: 'B2:B10',
      rule: { operator: 'lessThan', value1: '10', fill: '#FF0000' }
    }
  ]);
  const replacedSheet = sheetXml(replaced.document);
  expect(replacedSheet).toContain(imported);
  expect(replacedSheet).toContain(
    '<cfRule type="cellIs" dxfId="0" priority="4" operator="lessThan"><formula>10</formula>'
  );
  expect(replacedSheet).toContain(
    '<cfRule type="cellIs" dxfId="0" priority="5" operator="lessThan"><formula>50</formula>'
  );
});

test('reuses an existing dxf with the same fill and replaces the rule on the same range', () => {
  const first = engine.apply(fixture(), [
    {
      type: 'setConditionalFormat',
      sheetId: 's1',
      range: 'B2:B10',
      rule: { operator: 'greaterThan', value1: '100', fill: '#FF0000' }
    }
  ]);
  const second = engine.apply(first.document, [
    {
      type: 'setConditionalFormat',
      sheetId: 's1',
      range: 'B2:B10',
      rule: { operator: 'lessThan', value1: '50', fill: '#FF0000' }
    }
  ]);
  const sheet = sheetXml(second.document);
  expect(sheet).toContain('operator="lessThan"');
  expect(sheet).not.toContain('operator="greaterThan"');
  // The same fill is reused, so no second dxf is added.
  expect(stylesXml(second.document)).toContain('<dxfs count="1">');
});

test('assigns a unique priority to each range so multiple rules do not collide', () => {
  const saved = engine.apply(fixture(), [
    {
      type: 'setConditionalFormat',
      sheetId: 's1',
      range: 'A1:A2',
      rule: { operator: 'greaterThan', value1: '0', fill: '#FF0000' }
    },
    {
      type: 'setConditionalFormat',
      sheetId: 's1',
      range: 'B1:B2',
      rule: { operator: 'lessThan', value1: '0', fill: '#00FF00' }
    },
    {
      type: 'setConditionalFormat',
      sheetId: 's1',
      range: 'C1:C2',
      rule: { operator: 'between', value1: '1', value2: '5', fill: '#0000FF' }
    }
  ]);
  const priorities = [...sheetXml(saved.document).matchAll(/priority="(\d+)"/g)].map(
    (match) => match[1]
  );
  expect(priorities).toHaveLength(3);
  // OOXML requires cfRule@priority to be unique; duplicates make Excel repair the file.
  expect(new Set(priorities).size).toBe(3);
});

test('keeps a replaced rule on the same range at its original priority', () => {
  const first = engine.apply(fixture(), [
    {
      type: 'setConditionalFormat',
      sheetId: 's1',
      range: 'B2:B10',
      rule: { operator: 'greaterThan', value1: '100', fill: '#FF0000' }
    }
  ]);
  const before = /priority="(\d+)"/.exec(sheetXml(first.document))![1];
  const second = engine.apply(first.document, [
    {
      type: 'setConditionalFormat',
      sheetId: 's1',
      range: 'B2:B10',
      rule: { operator: 'lessThan', value1: '50', fill: '#00FF00' }
    }
  ]);
  const after = /priority="(\d+)"/.exec(sheetXml(second.document))![1];
  expect(after).toBe(before);
});

test('assigns a fresh priority when replacing a rule whose imported priority is duplicated', () => {
  const imported =
    '<conditionalFormatting sqref="A1:A2"><cfRule type="cellIs" priority="1" operator="greaterThan"><formula>0</formula></cfRule></conditionalFormatting>' +
    '<conditionalFormatting sqref="B1:B2"><cfRule type="cellIs" priority="1" operator="lessThan"><formula>0</formula></cfRule></conditionalFormatting>';
  const saved = engine.apply(fixture(imported), [
    {
      type: 'setConditionalFormat',
      sheetId: 's1',
      range: 'B1:B2',
      rule: { operator: 'greaterThan', value1: '5', fill: '#00FF00' }
    }
  ]);
  const priorities = [...sheetXml(saved.document).matchAll(/priority="(\d+)"/g)].map(
    (match) => match[1]
  );
  expect(priorities).toEqual(['1', '2']);
});

test('clears the rule on a range with none', () => {
  const seeded = engine.apply(fixture(), [
    {
      type: 'setConditionalFormat',
      sheetId: 's1',
      range: 'B2:B10',
      rule: { operator: 'greaterThan', value1: '100', fill: '#FF0000' }
    }
  ]);
  const cleared = engine.apply(seeded.document, [
    { type: 'setConditionalFormat', sheetId: 's1', range: 'B2:B10', rule: 'none' }
  ]);
  expect(sheetXml(cleared.document)).not.toContain('conditionalFormatting');
});

test('adds the dxfs group after cellStyles in a full stylesheet', () => {
  // A real stylesheet carries cellStyles after cellXfs; CT_Stylesheet orders
  // dxfs after cellStyles, so inserting right after cellXfs would be invalid.
  const source = zipFromParts({
    '[Content_Types].xml': bytes(
      `<Types xmlns="${CONTENT_TYPES}"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-document.spreadsheetml.worksheet+xml"/></Types>`
    ),
    'xl/workbook.xml': bytes(
      `<workbook xmlns="${SHEET}" xmlns:r="${REL}"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>`
    ),
    'xl/_rels/workbook.xml.rels': bytes(
      `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL}/styles" Target="styles.xml"/></Relationships>`
    ),
    'xl/worksheets/sheet1.xml': bytes(
      `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>`
    ),
    'xl/styles.xml': bytes(
      `<styleSheet xmlns="${SHEET}"><fonts count="1"><font/></fonts><fills count="1"><fill/></fills><borders count="1"><border/></borders><cellXfs count="1"><xf numFmtId="0"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0"/></cellStyles></styleSheet>`
    )
  });
  const saved = engine.apply(source, [
    {
      type: 'setConditionalFormat',
      sheetId: 's1',
      range: 'B2:B10',
      rule: { operator: 'greaterThan', value1: '100', fill: '#FF0000' }
    }
  ]);
  const styles = stylesXml(saved.document);
  expect(styles.indexOf('<dxfs')).toBeGreaterThan(styles.indexOf('<cellStyles'));
});

test('rejects an invalid fill color', () => {
  expect(() =>
    engine.apply(fixture(), [
      {
        type: 'setConditionalFormat',
        sheetId: 's1',
        range: 'B2',
        rule: { operator: 'greaterThan', value1: '1', fill: 'red' }
      }
    ])
  ).toThrow();
});

test('writes a notBetween rule with two formulas', () => {
  const saved = engine.apply(fixture(), [
    {
      type: 'setConditionalFormat',
      sheetId: 's1',
      range: 'C1:C5',
      rule: { operator: 'notBetween', value1: '10', value2: '20', fill: '#00FF00' }
    }
  ]);
  const sheet = sheetXml(saved.document);
  expect(sheet).toContain('operator="notBetween"');
  expect(sheet).toContain('<formula>10</formula>');
  expect(sheet).toContain('<formula>20</formula>');
});

test('writes the extended single-bound operators', () => {
  for (const operator of ['greaterThanOrEqual', 'lessThanOrEqual', 'equal', 'notEqual'] as const) {
    const saved = engine.apply(fixture(), [
      {
        type: 'setConditionalFormat',
        sheetId: 's1',
        range: 'B2:B10',
        rule: { operator, value1: '7', fill: '#FF0000' }
      }
    ]);
    const sheet = sheetXml(saved.document);
    expect(sheet).toContain(`operator="${operator}"`);
    expect(sheet).toContain('<formula>7</formula>');
    // A single-bound operator carries exactly one formula.
    expect(sheet.match(/<formula>/g)).toHaveLength(1);
  }
});

test('quotes text operands in equal and between rules', () => {
  const equal = engine.apply(fixture(), [
    {
      type: 'setConditionalFormat',
      sheetId: 's1',
      range: 'B2:B10',
      rule: { operator: 'equal', value1: 'open', fill: '#FF0000' }
    }
  ]);
  expect(sheetXml(equal.document)).toContain('<formula>"open"</formula>');

  const between = engine.apply(fixture(), [
    {
      type: 'setConditionalFormat',
      sheetId: 's1',
      range: 'C1:C5',
      rule: { operator: 'between', value1: 'open', value2: '10', fill: '#00FF00' }
    }
  ]);
  const sheet = sheetXml(between.document);
  expect(sheet).toContain('<formula>"open"</formula>');
  expect(sheet).toContain('<formula>10</formula>');
});

test('escapes double quotes inside text operands', () => {
  const saved = engine.apply(fixture(), [
    {
      type: 'setConditionalFormat',
      sheetId: 's1',
      range: 'B2:B10',
      rule: { operator: 'equal', value1: 'say "hi"', fill: '#FF0000' }
    }
  ]);
  expect(sheetXml(saved.document)).toContain('<formula>"say ""hi"""</formula>');
});

test('rejects a between operator missing value2 and an unknown operator', () => {
  expect(() =>
    engine.apply(fixture(), [
      {
        type: 'setConditionalFormat',
        sheetId: 's1',
        range: 'B2',
        rule: { operator: 'notBetween', value1: '1', fill: '#FF0000' }
      }
    ])
  ).toThrow();
  expect(() =>
    engine.apply(fixture(), [
      {
        type: 'setConditionalFormat',
        sheetId: 's1',
        range: 'B2',
        rule: { operator: 'approx' as never, value1: '1', fill: '#FF0000' }
      }
    ])
  ).toThrow();
});

test('writes a duplicate-values rule with no formulas', () => {
  const saved = engine.apply(fixture(), [
    {
      type: 'setConditionalFormat',
      sheetId: 's1',
      range: 'B2:B10',
      rule: { preset: 'duplicate', fill: '#FF0000' }
    }
  ]);
  const sheet = sheetXml(saved.document);
  expect(sheet).toContain('<cfRule type="duplicateValues" dxfId="0" priority="1"/>');
  expect(sheet).not.toContain('<formula>');
  expect(stylesXml(saved.document)).toContain('<bgColor rgb="FFFF0000"/>');
});

test('writes a unique-values rule', () => {
  const saved = engine.apply(fixture(), [
    {
      type: 'setConditionalFormat',
      sheetId: 's1',
      range: 'C1:C5',
      rule: { preset: 'unique', fill: '#00FF00' }
    }
  ]);
  expect(sheetXml(saved.document)).toContain('type="uniqueValues"');
});

test('rejects an unknown preset', () => {
  expect(() =>
    engine.apply(fixture(), [
      {
        type: 'setConditionalFormat',
        sheetId: 's1',
        range: 'B2',
        rule: { preset: 'rare' as never, fill: '#FF0000' }
      }
    ])
  ).toThrow();
});

test('writes an expression rule with the escaped formula', () => {
  const saved = engine.apply(fixture(), [
    {
      type: 'setConditionalFormat',
      sheetId: 's1',
      range: 'A1:C3',
      rule: { expression: '$B2>100', fill: '#FFEB3B' }
    }
  ]);
  const sheet = sheetXml(saved.document);
  expect(sheet).toContain('<cfRule type="expression" dxfId="0" priority="1">');
  // `>` is escaped inside the formula element so the sheet stays well-formed.
  expect(sheet).toContain('<formula>$B2&gt;100</formula>');
});

test('rejects an empty expression rule', () => {
  expect(() =>
    engine.apply(fixture(), [
      {
        type: 'setConditionalFormat',
        sheetId: 's1',
        range: 'A1',
        rule: { expression: '', fill: '#FF0000' }
      }
    ])
  ).toThrow();
});
