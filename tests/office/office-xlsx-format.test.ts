import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { attr, directChildren, parseXml, parseZip, zipFromParts } from '@keeco/office-kernel';
import { draftTemplateManifest } from '../../packages/plugins/src/modules/office/service/src/service.js';
import { scopesAuthorize } from '../../packages/plugins/src/modules/office/service/src/review-scope.js';
import { XlsxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/xlsx-format.js';
import { OoxmlPackage } from '../../packages/plugins/src/modules/office/service/src/ooxml-package.js';

const bytes = (value: string): Uint8Array => new TextEncoder().encode(value);
const SHEET = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';

function fixture(sheetXml?: string): Uint8Array {
  return zipFromParts({
    '[Content_Types].xml': bytes(
      `<Types xmlns="${CONTENT_TYPES}"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/worksheets/sheet9.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`
    ),
    'xl/workbook.xml': bytes(
      `<workbook xmlns="${SHEET}" xmlns:r="${REL}"><sheets><sheet name="Data" sheetId="5" r:id="rId8"/></sheets></workbook>`
    ),
    'xl/_rels/workbook.xml.rels': bytes(
      `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId8" Type="${REL}/worksheet" Target="worksheets/sheet9.xml"/><Relationship Id="rId9" Type="${REL}/styles" Target="styles.xml"/></Relationships>`
    ),
    'xl/worksheets/sheet9.xml': bytes(
      sheetXml ??
        `<worksheet xmlns="${SHEET}"><sheetViews><sheetView><pane state="frozen" ySplit="1" xSplit="2"/></sheetView></sheetViews><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><f>A2+1</f><v>3</v></c><c r="C1" s="1" t="inlineStr"><is><t>Inline</t></is></c></row><row r="2"><c r="A2"><v>2</v></c></row></sheetData><mergeCells><mergeCell ref="D1:E1"/></mergeCells></worksheet>`
    ),
    'xl/styles.xml': bytes(
      `<styleSheet xmlns="${SHEET}"><numFmts count="1"><numFmt numFmtId="164" formatCode="0.00"/></numFmts><fonts count="2"><font><name val="Calibri"/></font><font><b/><i/><sz val="12"/><name val="Arial"/><color rgb="FF336699"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFEEF3FA"/></patternFill></fill></fills><borders count="1"><border/></borders><cellXfs count="2"><xf fontId="0" fillId="0" borderId="0" numFmtId="0"/><xf fontId="1" fillId="1" borderId="0" numFmtId="164"><alignment horizontal="center" wrapText="1"/></xf></cellXfs></styleSheet>`
    ),
    'xl/sharedStrings.xml': bytes(
      `<sst xmlns="${SHEET}"><si><r><t>Hel</t></r><r><t>lo</t></r></si></sst>`
    ),
    'custom/unknown.bin': Uint8Array.from([7, 8, 9])
  });
}

describe('XLSX native formatting', () => {
  const engine = new XlsxFormatEngine();
  const partText = (content: Uint8Array, part: string) =>
    new TextDecoder().decode(new OoxmlPackage(content).part(part));
  test('keeps fractional digits when applying thousands separators', () => {
    const source = fixture(
      `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1"><v>0.25</v></c><c r="B1"><v>12345.25</v></c><c r="C1"><v>12345</v></c></row></sheetData></worksheet>`
    );
    const saved = engine.apply(source, [
      {
        type: 'setRangeStyle',
        sheetId: 's5',
        range: 'A1:C1',
        style: { numberFormat: '#,##0.##' }
      }
    ]);

    expect(saved.metadata).toMatchObject({
      sheets: [
        {
          cells: expect.arrayContaining([
            expect.objectContaining({
              cell: 'A1',
              value: '0.25',
              displayValue: '0.25',
              format: expect.objectContaining({ numberFormat: '#,##0.##' })
            }),
            expect.objectContaining({ cell: 'B1', value: '12345.25', displayValue: '12,345.25' }),
            expect.objectContaining({ cell: 'C1', value: '12345', displayValue: '12,345' })
          ])
        }
      ]
    });
  });

  // The formatter only reads its ASCII alphabet outside quotes; Excel also takes
  // other characters as literal text, and the currency preset was stored unquoted.
  test.each([
    ['¥#,##0.00', '1234.5', '¥1,234.50'],
    ['"¥"#,##0.00', '1234.5', '¥1,234.50'],
    ['yyyy年m月d日', '45000', '2023年3月15日']
  ])('renders literal text in the number format %s', (numberFormat, value, displayValue) => {
    const engine = new XlsxFormatEngine();
    const source = fixture(
      `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1"><v>${value}</v></c></row></sheetData></worksheet>`
    );
    const saved = engine.apply(source, [
      { type: 'setRangeStyle', sheetId: 's5', range: 'A1:A1', style: { numberFormat } }
    ]);
    expect(saved.metadata).toMatchObject({
      sheets: [{ cells: [expect.objectContaining({ cell: 'A1', displayValue })] }]
    });
  });

  test('copies styles per base cell while preserving formulas, rich strings and unrelated parts', () => {
    const original = fixture();
    const saved = engine.apply(original, [
      {
        type: 'setRangeStyle',
        sheetId: 's5',
        range: 'A1:C2',
        style: { bold: true, underline: true, textColor: '#123456' }
      }
    ]);
    expect(saved.metadata).toMatchObject({
      sheets: [
        {
          cells: expect.arrayContaining([
            expect.objectContaining({
              cell: 'A1',
              value: 'Hello',
              format: expect.objectContaining({
                fontName: 'Calibri',
                bold: true,
                underline: true,
                textColor: '#123456'
              })
            }),
            expect.objectContaining({
              cell: 'C1',
              value: 'Inline',
              format: expect.objectContaining({
                fontName: 'Arial',
                fontSizePt: 12,
                italic: true,
                fillColor: '#EEF3FA',
                align: 'center',
                wrapText: true,
                numberFormat: '0.00',
                bold: true
              })
            }),
            expect.objectContaining({
              cell: 'B2',
              value: '',
              format: expect.objectContaining({ bold: true })
            })
          ])
        }
      ]
    });
    expect(partText(saved.document, 'xl/worksheets/sheet9.xml')).toContain('<f>A2+1</f><v>3</v>');
    expect(partText(saved.document, 'xl/styles.xml')).toContain(
      '<font><b/><i/><sz val="12"/><name val="Arial"/><color rgb="FF336699"/></font>'
    );
    for (const part of ['xl/sharedStrings.xml', 'xl/workbook.xml', 'custom/unknown.bin'])
      expect(
        parseZip(saved.document).entries.find((entry) => entry.name === part)?.localRecord
      ).toEqual(parseZip(original).entries.find((entry) => entry.name === part)?.localRecord);
    expect(engine.inspect(saved.document).metadata).toMatchObject(saved.metadata);
    const repeated = engine.apply(saved.document, [
      {
        type: 'setRangeStyle',
        sheetId: 's5',
        range: 'A1:C2',
        style: { bold: true, underline: true, textColor: '#123456' }
      }
    ]);
    expect(partText(repeated.document, 'xl/styles.xml')).toBe(
      partText(saved.document, 'xl/styles.xml')
    );
  });

  test('changes individual properties and can explicitly clear them without losing other formatting', () => {
    const saved = engine.apply(fixture(), [
      {
        type: 'setCellStyle',
        sheetId: 's5',
        cell: 'C1',
        bold: false,
        underline: false,
        fillColor: 'transparent',
        fontName: '思源黑体',
        fontSizePt: 16,
        align: 'right',
        vertical: 'top',
        wrapText: false,
        border: 'thin',
        numberFormat: '0.000'
      }
    ]);
    expect(saved.metadata).toMatchObject({
      sheets: [
        {
          cells: expect.arrayContaining([
            expect.objectContaining({
              cell: 'C1',
              format: {
                bold: false,
                italic: true,
                underline: false,
                fontName: '思源黑体',
                fontSizePt: 16,
                textColor: '#336699',
                align: 'right',
                vertical: 'top',
                wrapText: false,
                border: 'thin',
                numberFormat: '0.000'
              }
            })
          ])
        }
      ]
    });
    const cleared = engine.apply(saved.document, [
      { type: 'setCellStyle', sheetId: 's5', cell: 'C1', border: '', numberFormat: '' }
    ]);
    const cell = (
      cleared.metadata['sheets'] as Array<{
        cells: Array<{ cell: string; format: Record<string, unknown> }>;
      }>
    )[0]!.cells.find((cell) => cell.cell === 'C1')!;
    expect(cell.format['border']).toBeUndefined();
    expect(cell.format['numberFormatId']).toBe(0);
    expect(cell.format['italic']).toBe(true);
  });

  test('stores a custom thousands number format and reads it back', () => {
    const engine = new XlsxFormatEngine();
    const original = fixture();
    const styled = engine.apply(original, [
      {
        type: 'setRangeStyle',
        sheetId: 's5',
        range: 'A1:A2',
        style: { numberFormat: '#,##0' }
      }
    ]);
    const sheets = styled.metadata['sheets'] as Array<{
      cells: Array<{ cell: string; format: Record<string, unknown> }>;
    }>;
    const cell = sheets[0]!.cells.find((entry) => entry.cell === 'A1')!;
    expect(cell.format['numberFormat']).toBe('#,##0');
    const styles = new TextDecoder().decode(
      new OoxmlPackage(styled.document).part('xl/styles.xml')
    );
    expect(styles).toContain('formatCode="#,##0"');
  });

  test('applies a named cell style from the workbook and rejects an unknown one', () => {
    const engine = new XlsxFormatEngine();
    const workbook = engine.create('汇总', 'briefing').document;
    const styles = engine.inspect(workbook).metadata['cellStyles'] as
      Array<{ name: string }> | undefined;
    const name = styles?.find((style) => style.name === '数字')?.name;
    expect(name).toBe('数字');
    const styled = engine.apply(workbook, [
      { type: 'setRangeStyle', sheetId: 's1', range: 'A2:B2', style: { styleName: name! } }
    ]);
    const sheet = (
      styled.metadata['sheets'] as Array<{
        cells: Array<{ cell: string; format: Record<string, unknown> }>;
      }>
    )[0]!;
    // The built-in 数字 style maps to built-in numFmtId 4 (#,##0.00), so inspect
    // reports the numeric id rather than a custom format string.
    expect(sheet.cells.find((cell) => cell.cell === 'A2')!.format['numberFormatId']).toBe(4);
    expect(() =>
      engine.apply(workbook, [
        {
          type: 'setRangeStyle',
          sheetId: 's1',
          range: 'A2:B2',
          style: { styleName: '没有这种样式' }
        }
      ])
    ).toThrow(/不在这份工作簿里/);
  });

  test('keeps schema order, protection and extension data when adding absent style children', () => {
    const archive = new OoxmlPackage(fixture());
    const source = archive.replace(
      'xl/styles.xml',
      bytes(
        `<styleSheet xmlns="${SHEET}"><fonts><font/></fonts><fills><fill><patternFill patternType="none"/></fill></fills><borders><border><bottom style="double"/><diagonal/></border></borders><cellXfs><xf fontId="0" fillId="0" borderId="0"><protection locked="0"/><extLst><ext uri="test"><custom xmlns="urn:test">keep</custom></ext></extLst></xf><xf/></cellXfs></styleSheet>`
      )
    );
    const saved = engine.apply(source, [
      { type: 'setCellStyle', sheetId: 's5', cell: 'A1', border: 'thin', align: 'right' }
    ]);
    const root = parseXml(new OoxmlPackage(saved.document).part('xl/styles.xml'));
    const xfs = directChildren(directChildren(root, SHEET, 'cellXfs')[0]!, SHEET, 'xf');
    expect(
      xfs
        .at(-1)!
        .children.filter((node) => node.kind === 'element')
        .map((node) => node.localName)
    ).toEqual(['alignment', 'protection', 'extLst']);
    expect(partText(saved.document, 'xl/styles.xml')).toContain('<protection locked="0"/>');
    expect(partText(saved.document, 'xl/styles.xml')).toContain(
      '<custom xmlns="urn:test">keep</custom>'
    );
    const borders = directChildren(directChildren(root, SHEET, 'borders')[0]!, SHEET, 'border');
    expect(
      borders
        .at(-1)!
        .children.filter((node) => node.kind === 'element')
        .map((node) => node.localName)
    ).toEqual(['left', 'right', 'top', 'bottom', 'diagonal']);
  });

  test('isolates default style collections across independent workbooks lacking xl/styles.xml', () => {
    const engine = new XlsxFormatEngine();
    const bareWorkbook = () =>
      zipFromParts({
        '[Content_Types].xml': bytes(
          `<Types xmlns="${CONTENT_TYPES}"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`
        ),
        'xl/workbook.xml': bytes(
          `<workbook xmlns="${SHEET}" xmlns:r="${REL}"><sheets><sheet name="Data" sheetId="5" r:id="rId1"/></sheets></workbook>`
        ),
        'xl/_rels/workbook.xml.rels': bytes(
          `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`
        ),
        'xl/worksheets/sheet1.xml': bytes(
          `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1"><v>42</v></c></row></sheetData></worksheet>`
        )
      });

    const first = engine.apply(bareWorkbook(), [
      {
        type: 'setRangeStyle',
        sheetId: 's5',
        range: 'A1:A1',
        style: {
          fontName: 'LeakSourceFont',
          fillColor: '#123456',
          border: 'thin'
        }
      }
    ]);
    const firstStyles = new TextDecoder().decode(
      new OoxmlPackage(first.document).part('xl/styles.xml')
    );
    expect(firstStyles).toContain('LeakSourceFont');
    expect(firstStyles).toContain('FF123456');

    const second = engine.apply(bareWorkbook(), [
      {
        type: 'setRangeStyle',
        sheetId: 's5',
        range: 'A1:A1',
        style: {
          fontName: 'CleanTargetFont',
          fillColor: '#654321'
        }
      }
    ]);
    const secondStylesXml = new TextDecoder().decode(
      new OoxmlPackage(second.document).part('xl/styles.xml')
    );
    expect(secondStylesXml).toContain('CleanTargetFont');
    expect(secondStylesXml).toContain('FF654321');
    expect(secondStylesXml).not.toContain('LeakSourceFont');
    expect(secondStylesXml).not.toContain('FF123456');
    const secondRoot = parseXml(new OoxmlPackage(second.document).part('xl/styles.xml'));
    expect(
      directChildren(directChildren(secondRoot, SHEET, 'fonts')[0]!, SHEET, 'font')
    ).toHaveLength(2);
    expect(
      directChildren(directChildren(secondRoot, SHEET, 'fills')[0]!, SHEET, 'fill')
    ).toHaveLength(3);
    expect(
      directChildren(directChildren(secondRoot, SHEET, 'borders')[0]!, SHEET, 'border')
    ).toHaveLength(1);
    expect(
      directChildren(directChildren(secondRoot, SHEET, 'cellXfs')[0]!, SHEET, 'xf')
    ).toHaveLength(2);
  });

  test('retains local namespace declarations when inheriting alignment from a named style', () => {
    const original = new OoxmlPackage(fixture());
    const source = original.replace(
      'xl/styles.xml',
      bytes(
        `<styleSheet xmlns="${SHEET}"><fonts><font/></fonts><fills><fill><patternFill patternType="none"/></fill></fills><borders><border/></borders><cellStyleXfs xmlns:s="${SHEET}" xmlns:custom="urn:test"><xf><s:alignment wrapText="1" custom:hint="keep"/></xf></cellStyleXfs><cellXfs><xf xfId="0" applyAlignment="0"/><xf/></cellXfs></styleSheet>`
      )
    );
    const saved = engine.apply(source, [
      { type: 'setCellStyle', sheetId: 's5', cell: 'A1', align: 'right' }
    ]);
    expect(engine.inspect(saved.document, { sheetId: 's5', cell: 'A1' }).metadata).toMatchObject({
      sheets: [
        {
          cells: [
            expect.objectContaining({
              format: expect.objectContaining({ align: 'right', wrapText: true })
            })
          ]
        }
      ]
    });
    expect(partText(saved.document, 'xl/styles.xml')).toContain('custom:hint="keep"');
  });

  test('formats 5000 blank cells using one shared style and reads inherited styles before editing', () => {
    const source = fixture(
      `<worksheet xmlns="${SHEET}"><cols><col min="2" max="2" style="1"/></cols><sheetData><row r="1" s="1" customFormat="1"><c r="A1"><v>12</v></c></row><row r="2"><c r="B2"><v>8</v></c></row></sheetData></worksheet>`
    );
    expect(engine.inspect(source).metadata).toMatchObject({
      sheets: [
        {
          cells: expect.arrayContaining([
            expect.objectContaining({
              cell: 'A1',
              format: expect.objectContaining({ bold: true, fontName: 'Arial' })
            }),
            expect.objectContaining({
              cell: 'B2',
              format: expect.objectContaining({ bold: true, fontName: 'Arial' })
            })
          ])
        }
      ]
    });
    const saved = engine.apply(fixture(`<worksheet xmlns="${SHEET}"><sheetData/></worksheet>`), [
      { type: 'setRangeStyle', sheetId: 's5', range: 'A1:CV50', style: { bold: true } }
    ]);
    const root = parseXml(new OoxmlPackage(saved.document).part('xl/styles.xml'));
    expect(directChildren(directChildren(root, SHEET, 'cellXfs')[0]!, SHEET, 'xf')).toHaveLength(3);
    expect(engine.inspect(saved.document, { sheetId: 's5', cell: 'CV50' }).metadata).toMatchObject({
      sheets: [
        {
          cells: [
            expect.objectContaining({
              cell: 'CV50',
              format: expect.objectContaining({ bold: true })
            })
          ]
        }
      ]
    });
  });

  test('initializes a stylesheet through OPC metadata when the imported file has none', () => {
    let source = new OoxmlPackage(fixture()).removeParts(['xl/styles.xml']);
    const archive = new OoxmlPackage(source);
    source = archive.replace(
      'xl/_rels/workbook.xml.rels',
      bytes(
        partText(source, 'xl/_rels/workbook.xml.rels').replace(
          `<Relationship Id="rId9" Type="${REL}/styles" Target="styles.xml"/>`,
          ''
        )
      )
    );
    source = new OoxmlPackage(source).replace(
      'xl/worksheets/sheet9.xml',
      bytes(`<worksheet xmlns="${SHEET}"><sheetData/></worksheet>`)
    );
    const saved = engine.apply(source, [
      {
        type: 'setRangeStyle',
        sheetId: 's5',
        range: 'B2:C3',
        style: { fontName: '宋体', fillColor: '#ffeeaa', numberFormat: 'yyyy-mm-dd' }
      }
    ]);
    expect(partText(saved.document, 'xl/_rels/workbook.xml.rels')).toContain(
      `Type="${REL}/styles"`
    );
    expect(partText(saved.document, '[Content_Types].xml')).toContain('spreadsheetml.styles+xml');
    const root = parseXml(new OoxmlPackage(saved.document).part('xl/styles.xml'));
    expect(
      root.children
        .filter((node) => node.kind === 'element')
        .map((node) => node.kind === 'element' && node.localName)
    ).toEqual(['numFmts', 'fonts', 'fills', 'borders', 'cellStyleXfs', 'cellXfs']);
    for (const [group, member] of [
      ['fonts', 'font'],
      ['fills', 'fill'],
      ['cellXfs', 'xf']
    ]) {
      const container = directChildren(root, SHEET, group!)[0]!;
      expect(Number(attr(container, 'count'))).toBe(
        directChildren(container, SHEET, member!).length
      );
    }
    expect(engine.inspect(saved.document, { sheetId: 's5', cell: 'C3' }).metadata).toMatchObject({
      sheets: [
        {
          cells: [
            {
              cell: 'C3',
              format: { fontName: '宋体', fillColor: '#FFEEAA', numberFormat: 'yyyy-mm-dd' }
            }
          ]
        }
      ]
    });
  });

  test('honors relocated stylesheet relationships, inherited row/column styles and prefixed XML', () => {
    const archive = new OoxmlPackage(fixture());
    let source = archive.replaceParts({
      'xl/custom/format.xml': archive.part('xl/styles.xml'),
      'xl/_rels/workbook.xml.rels': bytes(
        partText(fixture(), 'xl/_rels/workbook.xml.rels').replace(
          'Target="styles.xml"',
          'Target="custom/format.xml"'
        )
      ),
      'xl/worksheets/sheet9.xml': bytes(
        `<s:worksheet xmlns:s="${SHEET}"><s:cols><s:col min="2" max="2" style="1"/></s:cols><s:sheetData><s:row r="3" s="1" customFormat="1"><s:c r="A3"><s:v>5</s:v></s:c></s:row><s:row><s:c><s:v>6</s:v></s:c></s:row></s:sheetData></s:worksheet>`
      )
    });
    source = new OoxmlPackage(source).removeParts(['xl/styles.xml']);
    const saved = engine.apply(source, [
      { type: 'setRangeStyle', sheetId: 's5', range: 'A1:B3', style: { bold: false } }
    ]);
    expect(new OoxmlPackage(saved.document).has('xl/styles.xml')).toBe(false);
    expect(saved.metadata).toMatchObject({
      sheets: [
        {
          cells: expect.arrayContaining([
            expect.objectContaining({
              cell: 'B1',
              format: expect.objectContaining({ fontName: 'Arial', italic: true, bold: false })
            }),
            expect.objectContaining({
              cell: 'A3',
              value: '5',
              displayValue: '5.00',
              format: expect.objectContaining({ fontName: 'Arial', bold: false })
            }),
            expect.objectContaining({ cell: 'A4', value: '6' })
          ])
        }
      ]
    });
  });

  const invalidStyles: Array<{ style: unknown }> = [
    { bold: 'true' },
    { fontSizePt: 0 },
    { textColor: 'red' },
    { border: [] },
    { numberFormat: '\u0000' },
    { unknown: 1 },
    { toString: 'bad' },
    {}
  ].map((style) => ({ style }));
  test.each(invalidStyles)('rejects invalid style patches: %j', ({ style }) => {
    expect(() =>
      engine.apply(fixture(), [{ type: 'setRangeStyle', sheetId: 's5', range: 'A1:B2', style }])
    ).toThrow(/style property/);
  });

  test('accepts an empty font name to clear the explicit typeface', () => {
    const saved = engine.apply(fixture(), [
      { type: 'setCellStyle', sheetId: 's5', cell: 'C1', fontName: '' }
    ]);
    const sheet = (
      saved.metadata['sheets'] as Array<{
        cells: Array<{ cell: string; format?: Record<string, unknown> }>;
      }>
    )[0]!;

    expect(sheet.cells.find((cell) => cell.cell === 'C1')?.format).not.toHaveProperty('fontName');
  });

  test('treats an empty font name as clearing the explicit typeface', () => {
    // Clear Formats reverts to the workbook base font, so '' must be accepted
    // while a non-string typeface is still rejected.
    expect(() =>
      engine.apply(fixture(), [
        { type: 'setRangeStyle', sheetId: 's5', range: 'A1:B2', style: { fontName: '' } }
      ])
    ).not.toThrow();
    expect(() =>
      engine.apply(fixture(), [
        { type: 'setRangeStyle', sheetId: 's5', range: 'A1:B2', style: { fontName: 3 } }
      ])
    ).toThrow(/style property/);
  });
  test('accepts resource-bounded ranges and retains existing protection guards', () => {
    expect(() =>
      engine.apply(fixture(), [
        { type: 'setRangeStyle', sheetId: 's5', range: 'A1:Z1000', style: { bold: true } }
      ])
    ).not.toThrow();
    const source = fixture(
      `<worksheet xmlns="${SHEET}"><sheetData/><sheetProtection sheet="1"/></worksheet>`
    );
    expect(() =>
      engine.apply(source, [{ type: 'setCellStyle', sheetId: 's5', cell: 'A1', bold: true }])
    ).toThrow(/Protected/);
  });
});

describe('XLSX read computation', () => {
  test('recalculates imported IF/OR budget formulas and exports correctly typed caches', () => {
    const engine = new XlsxFormatEngine();
    const source = fixture(
      `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1"><v>16.5</v></c><c r="B1"><v>14</v></c><c r="C1"><f aca="0">=IF(OR(A1=&quot;&quot;,B1=&quot;&quot;),&quot;&quot;,A1*B1)</f><v>999</v></c><c r="D1"><f t="normal" ca="1">SUM(C1:C2)</f><v>999</v></c></row></sheetData></worksheet>`
    );
    const changed = engine.apply(source, [
      { type: 'setTableCell', sheetId: 's5', cell: 'B1', number: 16 }
    ]);
    expect(changed.metadata).toMatchObject({
      sheets: [
        {
          cells: expect.arrayContaining([
            expect.objectContaining({ cell: 'C1', value: '264', calculation: 'calculated' }),
            expect.objectContaining({ cell: 'D1', value: '264', calculation: 'calculated' })
          ])
        }
      ]
    });
    let xml = new TextDecoder().decode(
      new OoxmlPackage(changed.document).part('xl/worksheets/sheet9.xml')
    );
    expect(xml).toContain('<v>264</v>');
    expect(xml).not.toContain('<v>999</v>');
    const empty = engine.apply(changed.document, [
      { type: 'setTableCell', sheetId: 's5', cell: 'B1', value: '' }
    ]);
    xml = new TextDecoder().decode(
      new OoxmlPackage(empty.document).part('xl/worksheets/sheet9.xml')
    );
    expect(xml).toContain('r="C1" t="str"');
    expect(engine.inspect(empty.document).metadata).toMatchObject({
      sheets: [
        {
          cells: expect.arrayContaining([
            expect.objectContaining({ cell: 'C1', value: '', calculation: 'calculated' }),
            expect.objectContaining({ cell: 'D1', value: '0', calculation: 'calculated' })
          ])
        }
      ]
    });
  });

  test('defers external, volatile, oversized and cyclic dependencies even under IFERROR', () => {
    const engine = new XlsxFormatEngine();
    const source = fixture(
      `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1"><f>INDIRECT(&quot;B1&quot;)</f></c><c r="B1"><f>IFERROR(A1,0)</f></c><c r="C1"><f>WEBSERVICE(&quot;https://example.invalid&quot;)</f></c><c r="D1"><f>RAND()</f></c><c r="E1"><f>SUM(A1:A1048576)</f></c><c r="F1"><f>IFERROR(F1,0)</f></c></row></sheetData></worksheet>`
    );
    expect(engine.inspect(source).metadata).toMatchObject({
      sheets: [
        {
          cells: expect.arrayContaining(
            ['A1', 'B1', 'C1', 'D1', 'E1', 'F1'].map((cell) =>
              expect.objectContaining({ cell, calculation: 'deferred' })
            )
          )
        }
      ]
    });
  });

  test.each(['', ' lockStructure="0" lockWindows="false" lockRevision="off"'])(
    'preserves inactive workbook protection metadata while allowing cell edits: %s',
    (attributes) => {
      const engine = new XlsxFormatEngine();
      const archive = new OoxmlPackage(fixture());
      const xml = new TextDecoder().decode(archive.part('xl/workbook.xml'));
      const source = archive.replace(
        'xl/workbook.xml',
        bytes(xml.replace('<sheets>', `<workbookProtection${attributes}/><sheets>`))
      );
      const changed = engine.apply(source, [
        { type: 'setTableCell', sheetId: 's5', cell: 'A2', number: 14 }
      ]);
      expect(changed.metadata).toMatchObject({ editable: true });
      expect(
        new TextDecoder().decode(new OoxmlPackage(changed.document).part('xl/workbook.xml'))
      ).toContain(`<workbookProtection${attributes}/>`);
      const locked = new OoxmlPackage(source).replace(
        'xl/workbook.xml',
        bytes(xml.replace('<sheets>', '<workbookProtection lockStructure="1"/><sheets>'))
      );
      expect(() =>
        engine.apply(locked, [{ type: 'setTableCell', sheetId: 's5', cell: 'A2', number: 14 }])
      ).toThrow(/protected/);
    }
  );

  test('edits paired empty worksheet elements without treating them as self-closing tags', () => {
    const engine = new XlsxFormatEngine();
    const source = fixture(
      `<worksheet xmlns="${SHEET}"><sheetViews></sheetViews><cols></cols><sheetData></sheetData><mergeCells></mergeCells></worksheet>`
    );
    const edited = engine.apply(source, [
      { type: 'freezePanes', sheetId: 's5', frozenRows: 1, frozenColumns: 0 },
      { type: 'setColumnWidth', sheetId: 's5', column: 'B', width: 18 },
      { type: 'setRowHeight', sheetId: 's5', row: 2, height: 24 },
      { type: 'setTableCell', sheetId: 's5', cell: 'B2', value: '现场验收' },
      { type: 'mergeCells', sheetId: 's5', range: 'C1:D1' }
    ]);
    expect(edited.metadata).toMatchObject({
      sheets: [
        {
          cells: [{ cell: 'B2', value: '现场验收' }],
          frozenRows: 1,
          mergedCells: ['C1:D1'],
          rowHeights: { 2: 24 },
          columnWidths: { B: 18 }
        }
      ]
    });
    const xml = new TextDecoder().decode(
      new OoxmlPackage(edited.document).part('xl/worksheets/sheet9.xml')
    );
    expect(xml).toContain('<sheetData><row r="2"');
    expect(xml).toContain('<cols><col min="2"');
    expect(xml).toContain('<mergeCells count="1"><mergeCell ref="C1:D1"/></mergeCells>');
    expect(engine.inspect(edited.document).metadata).toMatchObject(edited.metadata);

    const pairedRow = fixture(
      `<worksheet xmlns="${SHEET}"><sheetData><row r="1"></row></sheetData></worksheet>`
    );
    expect(
      engine.apply(pairedRow, [{ type: 'setTableCell', sheetId: 's5', cell: 'A1', number: 7 }])
        .metadata
    ).toMatchObject({ sheets: [{ cells: [{ cell: 'A1', value: '7' }] }] });
  });

  test('creates an interoperable blank workbook and preserves it through edit and export', () => {
    const engine = new XlsxFormatEngine();
    const created = engine.create('  Q3 & <预算>  ');
    expect(created.metadata).toEqual({ kind: 'xlsx', title: 'Q3 & <预算>', state: 'created' });
    const archive = new OoxmlPackage(created.document);
    expect(archive.names()).toEqual(
      expect.arrayContaining([
        '[Content_Types].xml',
        '_rels/.rels',
        'docProps/core.xml',
        'xl/workbook.xml',
        'xl/_rels/workbook.xml.rels',
        'xl/worksheets/sheet1.xml',
        'xl/styles.xml'
      ])
    );
    expect(new TextDecoder().decode(archive.part('docProps/core.xml'))).toContain(
      '<dc:title>Q3 &amp; &lt;预算&gt;</dc:title>'
    );
    expect(engine.inspect(created.document).metadata).toMatchObject({
      sheets: [
        {
          sheetId: 's1',
          name: '数据',
          rowCount: 1,
          cells: [{ cell: 'A1', value: 'Q3 & <预算>', format: { fontName: '宋体' } }]
        }
      ]
    });
    const edited = engine.apply(created.document, [
      { type: 'setTableCell', sheetId: 's1', cell: 'B2', number: 42 }
    ]);
    expect(edited.metadata).toMatchObject({
      sheets: [
        {
          cells: [
            { cell: 'A1', value: 'Q3 & <预算>' },
            { cell: 'B2', value: '42' }
          ]
        }
      ]
    });
    expect(engine.export(edited.document)).toMatchObject({
      document: edited.document,
      metadata: { kind: 'xlsx', title: 'Q3 & <预算>' }
    });
    expect(engine.create('').metadata).toMatchObject({ title: '未命名工作簿' });
    expect(() => engine.create('bad\u0000title')).toThrow(/invalid XML text/);
    expect(engine.capabilities()).toMatchObject({
      available: true,
      commands: expect.arrayContaining(['setTableCell', 'setCellFormula', 'setRangeValues'])
    });
  });

  test('declares the default empty viewport around a small sheet before and after editing', () => {
    const engine = new XlsxFormatEngine();
    const original = fixture();
    const inspected = engine.inspect(original);
    const edited = engine.apply(original, [
      { type: 'setTableCell', sheetId: 's5', cell: 'A2', number: 42 }
    ]);
    for (const result of [inspected, edited]) {
      expect(result.metadata).toMatchObject({
        sheets: [
          {
            rowCount: 2,
            columnCount: 3,
            window: { rowStart: 1, columnStart: 1, rowCount: 50, columnCount: 20 }
          }
        ]
      });
    }
  });

  test('reads hidden rows and sizes across the whole default window', () => {
    const engine = new XlsxFormatEngine();
    // Row 1 also carries a cell in column AB, so the default window reaches it.
    const rows = Array.from({ length: 120 }, (__, index) => {
      const row = index + 1;
      const attributes = row === 55 ? ' hidden="1"' : row === 57 ? ' ht="40" customHeight="1"' : '';
      const cells = `<c r="A${row}"><v>${row}</v></c>${row === 1 ? '<c r="AB1"><v>1</v></c>' : ''}`;
      return `<row r="${row}"${attributes}>${cells}</row>`;
    }).join('');
    const source = fixture(
      `<worksheet xmlns="${SHEET}"><cols><col min="26" max="26" width="9" hidden="1"/><col min="28" max="28" width="40" customWidth="1"/></cols><sheetData>${rows}</sheetData></worksheet>`
    );
    const { sheets } = engine.inspect(source).metadata as {
      sheets: Array<{
        window: { rowCount: number; columnCount: number };
        hiddenRows?: number[];
        hiddenColumns?: string[];
        rowHeights: Record<number, number>;
        columnWidths: Record<string, number>;
      }>;
    };
    // The default view must read the same rows and columns that it declares.
    expect(sheets[0]!.window).toMatchObject({ rowCount: 120, columnCount: 28 });
    expect(sheets[0]!.hiddenRows).toEqual([55]);
    expect(sheets[0]!.hiddenColumns).toEqual(['Z']);
    expect(sheets[0]!.rowHeights[57]).toBe(40);
    expect(sheets[0]!.columnWidths['AB']).toBe(40);
  });

  test('bounds the default window when a stray cell sits far down the sheet', () => {
    const engine = new XlsxFormatEngine();
    const source = fixture(
      `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1"><v>1</v></c></row><row r="1000000"><c r="A1000000"><v>2</v></c></row></sheetData></worksheet>`
    );
    const { sheets } = engine.inspect(source).metadata as {
      sheets: Array<{ rowCount: number; window: { rowCount: number }; rowHeights: object }>;
    };
    expect(sheets[0]!.rowCount).toBe(1_000_000);
    // Rows past the bound are read through a windowed inspect instead.
    expect(sheets[0]!.window.rowCount).toBe(5_000);
    expect(Object.keys(sheets[0]!.rowHeights)).toHaveLength(5_000);
  });

  test.each([
    ['MIN(A1:A3)', '-5'],
    ['MAX(A1:A3)', '30'],
    ['MIN(A1:A5)', '-5'],
    ['MAX(A1:A5)', '30'],
    ['MIN(A4:A5)', '0'],
    ['MAX(A4:A5)', '0'],
    ['MIN(A1:A3,-10)', '-10'],
    ['MAX(A1:A3,40)', '40'],
    ['MIN(A1:A3,"-12",TRUE)', '-12'],
    ['MAX(A1:A3,"40",TRUE)', '40'],
    ['MAX(B1:B1)', '-5']
  ])('calculates %s and persists its numeric cache', (formula, expected) => {
    const engine = new XlsxFormatEngine();
    const source = fixture(
      `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1"><v>10</v></c><c r="B1"><f>MIN(A1:A3)</f><v>999</v></c></row><row r="2"><c r="A2"><v>-5</v></c></row><row r="3"><c r="A3"><v>30</v></c></row><row r="4"><c r="A4" t="inlineStr"><is><t>100</t></is></c></row></sheetData></worksheet>`
    );
    const saved = engine.apply(source, [
      { type: 'setCellFormula', sheetId: 's5', cell: 'C1', formula }
    ]);
    const xml = new TextDecoder().decode(
      new OoxmlPackage(saved.document).part('xl/worksheets/sheet9.xml')
    );
    expect(xml).toContain(`<f>${formula}</f><v>${expected}</v>`);
    expect(engine.inspect(saved.document).metadata).toMatchObject({
      sheets: [
        {
          cells: expect.arrayContaining([
            expect.objectContaining({
              cell: 'C1',
              formula,
              value: expected,
              calculation: 'calculated'
            })
          ])
        }
      ]
    });
  });

  test('reports text cells by their text in value and keeps rawValue as stored', () => {
    const engine = new XlsxFormatEngine();
    const { sheets } = engine.inspect(fixture()).metadata as {
      sheets: Array<{ cells: Array<Record<string, unknown>> }>;
    };
    expect(sheets[0]!.cells).toEqual(
      expect.arrayContaining([
        // rawValue is the shared-string index, or '' for inline text.
        expect.objectContaining({ cell: 'A1', value: 'Hello', rawValue: '0' }),
        expect.objectContaining({ cell: 'C1', value: 'Inline', rawValue: '' })
      ])
    );
  });

  test.each([
    ['<c r="B1"><v>0</v></c>', 'no'],
    ['<c r="B1"><v>-1</v></c>', 'yes'],
    ['', 'no']
  ])('tests a referenced cell as a boolean inside IF (%s)', (reference, expected) => {
    const engine = new XlsxFormatEngine();
    const source = fixture(
      `<worksheet xmlns="${SHEET}"><sheetData><row r="1">${reference}<c r="C1"/></row></sheetData></worksheet>`
    );
    const saved = engine.apply(source, [
      { type: 'setCellFormula', sheetId: 's5', cell: 'C1', formula: 'IF(B1,"yes","no")' }
    ]);
    const xml = new TextDecoder().decode(
      new OoxmlPackage(saved.document).part('xl/worksheets/sheet9.xml')
    );
    expect(xml).toContain(`<f>IF(B1,"yes","no")</f><v>${expected}</v>`);
  });

  test('keeps range branches and nested conditions when IF tests a cell', () => {
    const engine = new XlsxFormatEngine();
    const source = fixture(
      `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>0</v></c></row><row r="2"><c r="A2"><v>2</v></c><c r="B2" t="inlineStr"><is><t>note</t></is></c></row><row r="3"><c r="A3"><v>3</v></c></row></sheetData></worksheet>`
    );
    const saved = engine.apply(source, [
      { type: 'setCellFormula', sheetId: 's5', cell: 'C1', formula: 'SUM(IF(TRUE,A1:A3,0))' },
      { type: 'setCellFormula', sheetId: 's5', cell: 'C2', formula: 'IF(IF(B1,0,1),"yes","no")' },
      { type: 'setCellFormula', sheetId: 's5', cell: 'C3', formula: 'AND(IF(B1,TRUE,FALSE),TRUE)' },
      { type: 'setCellFormula', sheetId: 's5', cell: 'C4', formula: 'IF(B2,"yes","no")' }
    ]);
    expect(saved.metadata).toMatchObject({
      sheets: [
        {
          cells: expect.arrayContaining([
            expect.objectContaining({ cell: 'C1', value: '6', calculation: 'calculated' }),
            expect.objectContaining({ cell: 'C2', value: 'yes', calculation: 'calculated' }),
            expect.objectContaining({ cell: 'C3', value: 'FALSE', calculation: 'calculated' }),
            // Text is not a condition; Excel answers #VALUE!, so no result is cached.
            expect.objectContaining({ cell: 'C4', calculation: 'deferred' })
          ])
        }
      ]
    });
  });

  test('resolves workbook relationships, shared strings, formulas and a bounded window', () => {
    const content = fixture();
    const engine = new XlsxFormatEngine();
    const inspected = engine.inspect(content);
    expect(inspected.document).toBe(content);
    expect(inspected.metadata).toMatchObject({
      kind: 'xlsx',
      partial: true,
      statistics: { sheets: 1, rows: 2 },
      sheets: [
        {
          sheetId: 's5',
          name: 'Data',
          rowCount: 2,
          columnCount: 3,
          cells: [
            { cell: 'A1', value: 'Hello', formula: '' },
            { cell: 'B1', value: '3', formula: 'A2+1', calculation: 'calculated' },
            {
              cell: 'C1',
              value: 'Inline',
              format: {
                bold: true,
                italic: true,
                fontName: 'Arial',
                fontSizePt: 12,
                textColor: '#336699',
                fillColor: '#EEF3FA',
                align: 'center',
                wrapText: true,
                numberFormat: '0.00'
              }
            },
            { cell: 'A2', value: '2' }
          ],
          mergedCells: ['D1:E1'],
          frozenRows: 1,
          frozenColumns: 2
        }
      ]
    });
    const selected = engine.inspect(content, {
      sheetId: 's5',
      rowStart: 2,
      columnStart: 1,
      rowCount: 1,
      columnCount: 2
    });
    expect(selected.metadata).toMatchObject({
      sheets: [
        {
          window: { rowStart: 2, columnStart: 1, rowCount: 1, columnCount: 2 },
          cells: [{ cell: 'A2', value: '2' }]
        }
      ]
    });
    expect(engine.search(content, 'Hello').metadata).toMatchObject({
      textSearch: {
        coverage: 'workbook',
        matchCount: 1,
        replaceable: false,
        locations: [{ sheetId: 's5', cell: 'A1', value: 'Hello' }]
      }
    });
    expect(engine.search(content, '3', { sheetId: 's5', cell: 'B1' }).metadata).toMatchObject({
      textSearch: {
        coverage: 'selectedWindow',
        matchCount: 1,
        locations: [{ cell: 'B1', formula: 'A2+1', calculation: 'cachedUnverified' }]
      }
    });
    expect(engine.search(content, 'Hello', { sheetId: 's5', cell: 'B1' }).metadata).toMatchObject({
      textSearch: { matchCount: 0 }
    });
    expect(engine.export(content).document).toBe(content);
    expect(
      parseZip(engine.export(content).document).entries.find(
        (entry) => entry.name === 'custom/unknown.bin'
      )?.localRecord
    ).toEqual(
      parseZip(content).entries.find((entry) => entry.name === 'custom/unknown.bin')?.localRecord
    );
  });

  test('calculates safe live formulas without trusting stale caches or unsupported expressions', () => {
    const engine = new XlsxFormatEngine();
    const source = fixture(
      `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1"><v>3</v></c><c r="B1"><v>50</v></c><c r="C1"><f>A1*B1</f><v>999</v></c><c r="D1"><f>(C1+5)/5</f></c><c r="E1"><f>SUM(A1:B1)</f><v>53</v></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>4</t></is></c><c r="B2"><f>A2*2</f><v>8</v></c><c r="C2"><f>D2+1</f></c><c r="D2"><f>C2+1</f></c><c r="E2"><f>1/0</f></c></row></sheetData></worksheet>`
    );
    expect(engine.inspect(source).metadata).toMatchObject({
      sheets: [
        {
          cells: [
            { cell: 'A1', value: '3' },
            { cell: 'B1', value: '50' },
            { cell: 'C1', value: '150', rawValue: '999', calculation: 'calculated' },
            { cell: 'D1', value: '31', calculation: 'calculated' },
            { cell: 'E1', value: '53', calculation: 'calculated' },
            { cell: 'A2', value: '4' },
            { cell: 'B2', value: '8', calculation: 'calculated' },
            { cell: 'C2', calculation: 'deferred' },
            { cell: 'D2', calculation: 'deferred' },
            { cell: 'E2', calculation: 'deferred' }
          ]
        }
      ]
    });
    const edited = engine.apply(source, [
      { type: 'setTableCell', sheetId: 's5', cell: 'A1', number: 4 }
    ]);
    const xml = new TextDecoder().decode(
      new OoxmlPackage(edited.document).part('xl/worksheets/sheet9.xml')
    );
    expect(xml).toContain('<f>A1*B1</f><v>200</v>');
    expect(xml).toContain('<f>(C1+5)/5</f><v>41</v>');
    expect(xml).toContain('<f>SUM(A1:B1)</f><v>54</v>');
    const cells = (
      edited.metadata['sheets'] as Array<{ cells: Array<Record<string, unknown>> }>
    )[0]!.cells;
    expect(cells.find((cell) => cell['cell'] === 'C1')).toMatchObject({
      value: '200',
      rawValue: '200',
      calculation: 'calculated'
    });
  });

  test('sums ranges and nested numeric arguments without trusting unsupported or cyclic inputs', () => {
    const engine = new XlsxFormatEngine();
    const source = fixture(
      `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1"><v>2</v></c><c r="B1" t="inlineStr"><is><t>99</t></is></c><c r="C1" t="b"><v>1</v></c><c r="D1" t="e"><v>#VALUE!</v></c></row><row r="2"><c r="A2"><v>5</v></c></row><row r="3"><c r="A3"><v>3</v></c></row></sheetData></worksheet>`
    );
    const formulas = [
      ['F1', 'SUM($A$1:$A$3)', '10'],
      ['F2', 'sum(A1:C3, SUM(1,2), A1*2)', '17'],
      ['F3', 'SUM(B1,C1,A4)', '0'],
      ['F4', 'SUM(D1)'],
      ['F5', 'SUM(F5)'],
      ['F6', 'SUM(A1:A5001)', '10'],
      ['F7', 'SUM(Data!A1)'],
      ['F8', 'SUM(AVERAGE(A1:A3))', '3.33333333333333'],
      ['F9', 'SUM(A1,)', '2'],
      ['F10', 'SUM()'],
      ['F11', 'SUM(A1:A3)+SUM(2,3)', '15']
    ];
    const saved = engine.apply(
      source,
      formulas.map(([cell, formula]) => ({
        type: 'setCellFormula',
        sheetId: 's5',
        cell,
        formula
      }))
    );
    const cells = (saved.metadata['sheets'] as Array<{ cells: Array<Record<string, unknown>> }>)[0]!
      .cells;
    for (const [address, formula, value] of formulas) {
      expect(cells.find((cell) => cell['cell'] === address)).toMatchObject({
        formula,
        calculation: value === undefined ? 'deferred' : 'calculated',
        ...(value === undefined ? {} : { value, rawValue: value })
      });
    }
  });

  test('reports structure operations from the same constraints enforced by writes', () => {
    const engine = new XlsxFormatEngine();
    const created = engine.create('Session workbook').document;
    expect(engine.inspect(created).metadata).toMatchObject({ sheetStructureEditable: true });
    const renamed = engine.apply(created, [
      { type: 'renameSheet', sheetId: 's1', name: '验证数据' }
    ]);
    expect(renamed.metadata).toMatchObject({
      sheetStructureEditable: true,
      sheets: [{ name: '验证数据' }]
    });
    const withFormula = engine.apply(renamed.document, [
      { type: 'setCellFormula', sheetId: 's1', cell: 'B5', formula: 'SUM(B2:B4)' }
    ]);
    expect(withFormula.metadata).toMatchObject({ sheetStructureEditable: true });
    expect(withFormula.metadata['sheetStructureConstraint']).toBeUndefined();
    const renamedAgain = engine.apply(withFormula.document, [
      { type: 'renameSheet', sheetId: 's1', name: 'Other' }
    ]);
    expect(renamedAgain.metadata).toMatchObject({ sheets: [{ name: 'Other' }] });
  });

  test('rejects invalid worksheet targets while allowing sparse sheets', () => {
    const engine = new XlsxFormatEngine();
    const content = fixture(
      `<worksheet xmlns="${SHEET}"><sheetData><row r="100001"><c r="A100001"><v>7</v></c></row></sheetData></worksheet>`
    );
    expect(engine.inspect(content).metadata).toMatchObject({
      sheets: [
        {
          editable: true,
          truncated: false,
          cells: [expect.objectContaining({ cell: 'A100001' })]
        }
      ]
    });
    expect(() => engine.inspect(content, { sheetId: 's5', cell: 'A100001' })).not.toThrow();
    expect(() => engine.inspect(content, { sheetId: 's99' })).toThrow(/not found/);
    expect(() => engine.inspect(content, { sheetId: 's5', rowStart: 0 })).toThrow(/window/);
  });

  test('rejects worksheet relationships that escape the package', () => {
    const content = zipFromParts({
      'xl/workbook.xml': bytes(
        `<workbook xmlns="${SHEET}" xmlns:r="${REL}"><sheets><sheet name="Unsafe" sheetId="1" r:id="rId1"/></sheets></workbook>`
      ),
      'xl/_rels/workbook.xml.rels': bytes(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${REL}/worksheet" Target="../../outside.xml"/></Relationships>`
      )
    });
    expect(() => new XlsxFormatEngine().inspect(content)).toThrow(/escapes its package/);
  });

  test('clears merged ranges without unmerging or deleting formatting and preserves values outside the clear', () => {
    const engine = new XlsxFormatEngine();
    const original = fixture(
      `<worksheet xmlns="${SHEET}"><sheetData><row r="2"><c r="H2" s="1" t="inlineStr"><is><t>merged</t></is></c><c r="J2"><v>7</v></c></row></sheetData><mergeCells><mergeCell ref="H2:H3"/></mergeCells></worksheet>`
    );
    const edited = engine.apply(original, [
      {
        type: 'setRangeValues',
        sheetId: 's5',
        range: 'D2:I5',
        values: Array.from({ length: 4 }, () => Array(6).fill(null))
      }
    ]);
    expect(edited.metadata).toMatchObject({
      sheets: [
        {
          mergedCells: ['H2:H3'],
          cells: expect.arrayContaining([expect.objectContaining({ cell: 'J2', value: '7' })])
        }
      ]
    });
    const xml = new TextDecoder().decode(
      new OoxmlPackage(edited.document).part('xl/worksheets/sheet9.xml')
    );
    expect(xml).toContain('<c r="H2" s="1"/>');
    expect(xml).not.toContain('>merged<');
    expect(() =>
      engine.apply(original, [
        { type: 'setRangeValues', sheetId: 's5', range: 'H2:H3', values: [[1], [2]] }
      ])
    ).toThrow(/merged cell/);
  });

  test('clears a formula cell with null while preserving its style and dependent recalculation', () => {
    const engine = new XlsxFormatEngine();
    const original = fixture(
      `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="B1" s="1"><f>A2+1</f><v>3</v></c><c r="C1"><f>SUM(B1:B1)</f><v>3</v></c></row><row r="2"><c r="A2"><v>2</v></c></row></sheetData></worksheet>`
    );
    const edited = engine.apply(original, [
      { type: 'setRangeValues', sheetId: 's5', range: 'B1:B1', values: [[null]] }
    ]);
    const xml = new TextDecoder().decode(
      new OoxmlPackage(edited.document).part('xl/worksheets/sheet9.xml')
    );
    expect(xml).not.toContain('<f>A2+1</f>');
    expect(xml).toContain('<c r="B1" s="1"/>');
    expect(edited.metadata).toMatchObject({
      sheets: [
        {
          cells: expect.arrayContaining([
            expect.objectContaining({ cell: 'C1', formula: 'SUM(B1:B1)', value: '0' }),
            expect.objectContaining({ cell: 'A2', value: '2' })
          ])
        }
      ]
    });
  });

  test('refuses to replace a formula cell with a value', () => {
    const engine = new XlsxFormatEngine();
    const original = fixture();
    expect(() =>
      engine.apply(original, [{ type: 'setTableCell', sheetId: 's5', cell: 'B1', number: 9 }])
    ).toThrow(/单元格 B1 含有公式，没有改写/);
    expect(() =>
      engine.apply(original, [
        { type: 'setRangeValues', sheetId: 's5', range: 'A1:B1', values: [['Hello', 9]] }
      ])
    ).toThrow(/单元格 B1 含有公式，没有改写/);
    expect(
      new TextDecoder().decode(new OoxmlPackage(original).part('xl/worksheets/sheet9.xml'))
    ).toContain('<f>A2+1</f>');
  });

  test('reports a cached formula result that does not match recalculation', () => {
    const engine = new XlsxFormatEngine();
    const original = fixture();
    const sheet = new TextDecoder().decode(
      new OoxmlPackage(original).part('xl/worksheets/sheet9.xml')
    );
    const broken = new OoxmlPackage(original).replace(
      'xl/worksheets/sheet9.xml',
      bytes(sheet.replace('<f>A2+1</f><v>3</v>', '<f>A2+1</f><v>9</v>'))
    );
    const cellsOf = (content: Uint8Array) =>
      (
        engine.inspect(content).metadata['sheets'] as Array<{
          cells: Array<Record<string, unknown>>;
        }>
      )[0]?.cells;
    expect(cellsOf(broken)?.find((cell) => cell['cell'] === 'B1')).toMatchObject({
      formula: 'A2+1',
      calculation: 'calculated',
      calculationMismatch: true
    });
    expect(cellsOf(original)?.find((cell) => cell['cell'] === 'B1')?.['calculationMismatch']).toBe(
      undefined
    );
  });

  test('writes only the named input area on the summary template', () => {
    const engine = new XlsxFormatEngine();
    const summary = readFileSync(
      new URL(
        '../../packages/plugins/src/modules/office/kernel/templates/summary.xlsx',
        import.meta.url
      )
    );
    expect(() =>
      engine.apply(summary, [{ type: 'setTableCell', sheetId: 's1', cell: 'A1', value: '科目' }])
    ).toThrow(/单元格 A1 不在可填写区域「输入」内/);
    expect(() =>
      engine.apply(summary, [
        { type: 'setRangeValues', sheetId: 's1', range: 'A2:B2', values: [['成本', 9]] }
      ])
    ).toThrow(/单元格 A2 不在可填写区域「输入」内/);
    const before = engine.inspect(summary).metadata['styleParts'] as Record<string, string>;
    expect(before['xl/styles.xml']).toMatch(/^[0-9a-f]{64}$/);
    const amount = (cell: string, number: number) => ({
      type: 'setTableCell',
      sheetId: 's1',
      cell,
      number
    });
    const cellOf = (document: Uint8Array, address: string) =>
      (
        engine.inspect(document).metadata as { sheets: { cells: Record<string, unknown>[] }[] }
      ).sheets[0]!.cells.find((item) => item['cell'] === address);
    // The shipped sheet is blank: a result stays empty until the cells it reads are filled in.
    const revenue = engine.apply(summary, [amount('B4', 130000), amount('C4', 114800)]);
    expect(cellOf(revenue.document, 'E4')).toMatchObject({ value: '15200' });
    expect(String(cellOf(revenue.document, 'B12')?.value ?? '')).toBe('');
    const written = engine.apply(revenue.document, [
      amount('B5', 70600),
      amount('B6', 24600),
      amount('B7', 12000),
      amount('B8', 3400),
      amount('B9', 1800)
    ]);
    expect(engine.inspect(written.document).metadata['styleParts']).toEqual(before);
    expect(written.metadata).toMatchObject({
      sheets: [
        {
          cells: expect.arrayContaining([
            expect.objectContaining({ cell: 'A1', value: '月度经营对比表' }),
            expect.objectContaining({ cell: 'B4', value: '130000' }),
            expect.objectContaining({
              cell: 'E4',
              formula: 'IF(COUNT(B4:C4)=2,B4-C4,"")',
              value: '15200'
            }),
            expect.objectContaining({
              cell: 'B10',
              formula: 'IF(COUNT(B4:B5)=2,B4-B5,"")',
              value: '59400'
            }),
            expect.objectContaining({
              cell: 'B11',
              formula: 'IF(COUNT(B6:B9)=0,"",SUM(B6:B9))',
              value: '41800'
            }),
            expect.objectContaining({
              cell: 'B12',
              formula: 'IF(COUNT(B10:B11)=2,B10-B11,"")',
              value: '17600'
            })
          ])
        }
      ]
    });
  });

  test('edits simple cells and formulas while preserving styles and unknown ZIP records', () => {
    const engine = new XlsxFormatEngine();
    const original = fixture();
    const edited = engine.apply(original, [
      { type: 'setTableCell', sheetId: 's5', cell: 'C1', value: 'Updated' },
      { type: 'setTableCell', sheetId: 's5', cell: 'B2', number: 4 },
      { type: 'setCellFormula', sheetId: 's5', cell: 'D2', formula: 'B2*2' }
    ]);
    expect(edited.metadata).toMatchObject({
      sheets: [
        {
          cells: [
            { cell: 'A1', value: 'Hello' },
            { cell: 'B1', value: '3', rawValue: '3', formula: 'A2+1', calculation: 'calculated' },
            { cell: 'C1', value: 'Updated', format: { bold: true, fontName: 'Arial' } },
            { cell: 'A2', value: '2' },
            { cell: 'B2', value: '4' },
            { cell: 'D2', value: '8', rawValue: '8', formula: 'B2*2', calculation: 'calculated' }
          ]
        }
      ]
    });
    const sheetXml = new TextDecoder().decode(
      new OoxmlPackage(edited.document).part('xl/worksheets/sheet9.xml')
    );
    expect(sheetXml).toContain('r="C1" s="1"');
    expect(sheetXml).toContain('<f>B2*2</f>');
    expect(sheetXml).toContain('<f>A2+1</f><v>3</v>');
    expect(sheetXml).toContain('<f>B2*2</f><v>8</v>');
    expect(
      new TextDecoder().decode(new OoxmlPackage(edited.document).part('xl/workbook.xml'))
    ).toContain('calcMode="auto" fullCalcOnLoad="1" forceFullCalc="1"');
    const priorUnknown = parseZip(original).entries.find(
      (entry) => entry.name === 'custom/unknown.bin'
    );
    const laterUnknown = parseZip(edited.document).entries.find(
      (entry) => entry.name === 'custom/unknown.bin'
    );
    expect(laterUnknown?.localRecord).toEqual(priorUnknown?.localRecord);
  });

  test('edits column widths and row heights without changing neighboring dimensions', () => {
    const engine = new XlsxFormatEngine();
    const original = fixture(
      `<worksheet xmlns="${SHEET}"><sheetFormatPr defaultColWidth="9" defaultRowHeight="17"/><cols><col min="1" max="3" width="12" hidden="1"/></cols><sheetData><row r="1" spans="1:3"><c r="A1"><v>7</v></c></row><row r="4"><c r="A4"><v>8</v></c></row></sheetData></worksheet>`
    );
    const edited = engine.apply(original, [
      { type: 'setColumnWidth', sheetId: 's5', column: 'B', width: 24 },
      { type: 'setColumnWidth', sheetId: 's5', column: 'D', width: 30 },
      { type: 'setRowHeight', sheetId: 's5', row: 1, height: 28 },
      { type: 'setRowHeight', sheetId: 's5', row: 3, height: 21 }
    ]);
    const inspected = engine.inspect(edited.document, {
      sheetId: 's5',
      rowStart: 1,
      rowCount: 4,
      columnStart: 1,
      columnCount: 5
    });
    expect(inspected.metadata).toMatchObject({
      sheets: [
        {
          columnWidths: { A: 12, B: 24, C: 12, D: 30, E: 9 },
          rowHeights: { 1: 28, 2: 17, 3: 21, 4: 17 },
          cells: [
            { cell: 'A1', value: '7' },
            { cell: 'A4', value: '8' }
          ]
        }
      ]
    });
    const sheetXml = new TextDecoder().decode(
      new OoxmlPackage(edited.document).part('xl/worksheets/sheet9.xml')
    );
    expect(sheetXml).toContain('min="1" max="1" width="12" hidden="1"');
    expect(sheetXml).toContain('min="2" max="2" width="24" hidden="1" customWidth="1"');
    expect(sheetXml).toContain('r="1" spans="1:3" ht="28" customHeight="1"');
    expect(sheetXml).toContain('r="3" ht="21" customHeight="1"');
    expect(
      parseZip(edited.document).entries.find((entry) => entry.name === 'custom/unknown.bin')
        ?.localRecord
    ).toEqual(
      parseZip(original).entries.find((entry) => entry.name === 'custom/unknown.bin')?.localRecord
    );
  });

  test('handles empty dimension containers and rejects invalid sizes or overlapping ranges', () => {
    const engine = new XlsxFormatEngine();
    const empty = fixture(`<worksheet xmlns="${SHEET}"><cols/><sheetData/></worksheet>`);
    const edited = engine.apply(empty, [
      { type: 'setColumnWidth', sheetId: 's5', column: 'A', width: 0 },
      { type: 'setRowHeight', sheetId: 's5', row: 1, height: 0 }
    ]);
    expect(engine.inspect(edited.document).metadata).toMatchObject({
      sheets: [{ columnWidths: { A: 0 }, rowHeights: { 1: 0 } }]
    });
    expect(() =>
      engine.apply(empty, [{ type: 'setColumnWidth', sheetId: 's5', column: 'XFE', width: 20 }])
    ).toThrow(/column width/);
    expect(() =>
      engine.apply(empty, [{ type: 'setRowHeight', sheetId: 's5', row: 1, height: 410 }])
    ).toThrow(/row height/);
    const overlap = fixture(
      `<worksheet xmlns="${SHEET}"><cols><col min="1" max="3"/><col min="3" max="4"/></cols><sheetData/></worksheet>`
    );
    expect(() => engine.inspect(overlap)).toThrow(/column range/);
  });

  test('sets a width and hides every column in a contiguous range', () => {
    const engine = new XlsxFormatEngine();
    const original = fixture(
      `<worksheet xmlns="${SHEET}"><cols><col min="2" max="4" width="12" hidden="1"/></cols><sheetData><row r="1"><c r="A1"><v>7</v></c></row></sheetData></worksheet>`
    );
    const widened = engine.apply(original, [
      { type: 'setColumnWidth', sheetId: 's5', column: 'A:C', width: 24 },
      { type: 'setColumnWidth', sheetId: 's5', column: 'E', width: 30 },
      { type: 'setColumnHidden', sheetId: 's5', column: 'B:D', hidden: true }
    ]);
    expect(
      engine.inspect(widened.document, {
        sheetId: 's5',
        rowStart: 1,
        rowCount: 1,
        columnStart: 1,
        columnCount: 5
      }).metadata
    ).toMatchObject({
      sheets: [
        {
          columnWidths: { A: 24, B: 24, C: 24, D: 12, E: 30 },
          hiddenColumns: ['B', 'C', 'D']
        }
      ]
    });
    const revealed = engine.apply(widened.document, [
      { type: 'setColumnHidden', sheetId: 's5', column: 'C', hidden: false }
    ]);
    expect(
      engine.inspect(revealed.document, {
        sheetId: 's5',
        rowStart: 1,
        rowCount: 1,
        columnStart: 1,
        columnCount: 5
      }).metadata
    ).toMatchObject({ sheets: [{ hiddenColumns: ['B', 'D'] }] });
    expect(() =>
      engine.apply(original, [
        { type: 'setColumnHidden', sheetId: 's5', column: 'D:A', hidden: true }
      ])
    ).toThrow(/column visibility/);
  });

  test('merges, unmerges and freezes through the original sheet-tool command shapes', () => {
    const engine = new XlsxFormatEngine();
    const original = fixture();
    const merged = engine.apply(original, [
      { type: 'mergeCells', sheetId: 's5', range: 'A3:B3' },
      { type: 'freezePanes', sheetId: 's5', frozenRows: 2, frozenColumns: 1 }
    ]);
    expect(merged.metadata).toMatchObject({
      sheets: [{ mergedCells: ['D1:E1', 'A3:B3'], frozenRows: 2, frozenColumns: 1 }]
    });
    const xml = new TextDecoder().decode(
      new OoxmlPackage(merged.document).part('xl/worksheets/sheet9.xml')
    );
    expect(xml).toContain('count="2"');
    expect(xml).toContain('ref="A3:B3"');
    expect(xml).toContain('topLeftCell="B3"');
    expect(xml).toContain('activePane="bottomRight"');
    expect(xml).toContain('<f>A2+1</f><v>3</v>');
    const restored = engine.apply(merged.document, [
      { type: 'unmergeCells', sheetId: 's5', range: 'A3:B3' },
      { type: 'freezePanes', sheetId: 's5', frozenRows: 0, frozenColumns: 0 }
    ]);
    expect(restored.metadata).toMatchObject({
      sheets: [{ mergedCells: ['D1:E1'], frozenRows: 0, frozenColumns: 0 }]
    });
    expect(
      parseZip(restored.document).entries.find((entry) => entry.name === 'custom/unknown.bin')
        ?.localRecord
    ).toEqual(
      parseZip(original).entries.find((entry) => entry.name === 'custom/unknown.bin')?.localRecord
    );
  });

  test.each([
    { pane: '', frozenRows: 0, frozenColumns: 0 },
    {
      pane: '<pane state="frozen" xSplit="1" ySplit="2" topLeftCell="D8" activePane="bottomRight"/>',
      frozenRows: 2,
      frozenColumns: 1
    }
  ])(
    'preserves the worksheet view when freeze dimensions stay at $frozenRows rows and $frozenColumns columns',
    ({ pane, frozenRows, frozenColumns }) => {
      const engine = new XlsxFormatEngine();
      const sheetXml =
        `<worksheet xmlns="${SHEET}"><sheetViews><sheetView workbookViewId="0" zoomScale="85">` +
        pane +
        `<selection${pane ? ' pane="bottomRight"' : ''} activeCell="D8" sqref="D8:E9"/></sheetView></sheetViews><sheetData/></worksheet>`;
      const saved = engine.apply(fixture(sheetXml), [
        { type: 'freezePanes', sheetId: 's5', frozenRows, frozenColumns }
      ]);
      const xml = new OoxmlPackage(saved.document).part('xl/worksheets/sheet9.xml');
      expect(new TextDecoder().decode(xml)).toBe(sheetXml);
    }
  );

  test('preserves the top-left cell style across a newly merged range', () => {
    const engine = new XlsxFormatEngine();
    const original = fixture(
      `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1" s="1"><v>7</v></c></row></sheetData></worksheet>`
    );
    const merged = engine.apply(original, [{ type: 'mergeCells', sheetId: 's5', range: 'A1:B2' }]);

    expect(merged.metadata).toMatchObject({
      sheets: [
        {
          cells: expect.arrayContaining([
            expect.objectContaining({
              cell: 'A1',
              format: expect.objectContaining({ bold: true })
            }),
            expect.objectContaining({
              cell: 'B1',
              format: expect.objectContaining({ bold: true })
            }),
            expect.objectContaining({
              cell: 'A2',
              format: expect.objectContaining({ bold: true })
            }),
            expect.objectContaining({ cell: 'B2', format: expect.objectContaining({ bold: true }) })
          ])
        }
      ]
    });
  });

  test('absorbs a partly overlapping merge while preserving existing cell content', () => {
    const engine = new XlsxFormatEngine();
    const merged = engine.apply(fixture(), [{ type: 'mergeCells', sheetId: 's5', range: 'E1:F1' }]);
    expect(merged.metadata).toMatchObject({ sheets: [{ mergedCells: ['E1:F1'] }] });
    const xml = new TextDecoder().decode(
      new OoxmlPackage(merged.document).part('xl/worksheets/sheet9.xml')
    );
    expect(xml).toContain('<mergeCells count="1"><mergeCell ref="E1:F1"/></mergeCells>');
    expect(xml).toContain('<c r="A1" t="s"><v>0</v></c>');
    expect(xml).toContain('<c r="B1"><f>A2+1</f><v>3</v></c>');
    expect(xml).toContain('<c r="C1" s="1" t="inlineStr"><is><t>Inline</t></is></c>');
  });

  test('refuses destructive merges, partial unmerges and complex pane structures', () => {
    const engine = new XlsxFormatEngine();
    const original = fixture();
    expect(() =>
      engine.apply(original, [{ type: 'mergeCells', sheetId: 's5', range: 'A1:B1' }])
    ).toThrow(/含有内容或公式/);
    expect(() =>
      engine.apply(original, [{ type: 'unmergeCells', sheetId: 's5', range: 'D1:D1' }])
    ).toThrow(/overlaps/);
    expect(() =>
      engine.apply(original, [{ type: 'mergeCells', sheetId: 's5', range: 'A1:A5001' }])
    ).toThrow(/含有内容或公式/);
    const complex = fixture(
      `<worksheet xmlns="${SHEET}"><sheetViews><sheetView workbookViewId="0"><extLst/></sheetView></sheetViews><sheetData/></worksheet>`
    );
    expect(() =>
      engine.apply(complex, [
        { type: 'freezePanes', sheetId: 's5', frozenRows: 1, frozenColumns: 0 }
      ])
    ).toThrow(/unsupported content/);
  });

  test('inserts absent view and merge groups in worksheet schema order', () => {
    const engine = new XlsxFormatEngine();
    const original = fixture(
      `<worksheet xmlns="${SHEET}"><sheetFormatPr defaultRowHeight="16"/><sheetData/><autoFilter ref="A1:B2"/><conditionalFormatting sqref="A1"><cfRule type="expression" priority="1"><formula>1</formula></cfRule></conditionalFormatting></worksheet>`
    );
    const edited = engine.apply(original, [
      { type: 'freezePanes', sheetId: 's5', frozenRows: 1, frozenColumns: 0 },
      { type: 'mergeCells', sheetId: 's5', range: 'A2:B2' }
    ]);
    const xml = new TextDecoder().decode(
      new OoxmlPackage(edited.document).part('xl/worksheets/sheet9.xml')
    );
    expect(xml.indexOf('<sheetViews>')).toBeLessThan(xml.indexOf('<sheetFormatPr'));
    expect(xml.indexOf('<autoFilter')).toBeLessThan(xml.indexOf('<mergeCells'));
    expect(xml.indexOf('<mergeCells')).toBeLessThan(xml.indexOf('<conditionalFormatting'));
    expect(edited.metadata).toMatchObject({
      sheets: [{ frozenRows: 1, frozenColumns: 0, mergedCells: ['A2:B2'] }]
    });
  });

  test('enables and disables auto filters together with workbook-local filter names', () => {
    const engine = new XlsxFormatEngine();
    const original = new OoxmlPackage(fixture()).replace(
      'xl/workbook.xml',
      bytes(
        `<workbook xmlns="${SHEET}" xmlns:r="${REL}"><sheets><sheet name="Data" sheetId="5" r:id="rId8"/></sheets><definedNames><definedName name="Other">Data!$A$1</definedName></definedNames></workbook>`
      )
    );
    const enabled = engine.apply(original, [
      { type: 'setAutoFilter', sheetId: 's5', range: 'A1:C20', enabled: true }
    ]);
    const enabledBook = new TextDecoder().decode(
      new OoxmlPackage(enabled.document).part('xl/workbook.xml')
    );
    const enabledSheet = new TextDecoder().decode(
      new OoxmlPackage(enabled.document).part('xl/worksheets/sheet9.xml')
    );
    expect(enabledSheet).toContain('<autoFilter ref="A1:C20"/>');
    // The sheet view must report the filter so the client can render a toggle
    // that knows the current state.
    expect(engine.inspect(enabled.document).metadata).toMatchObject({
      sheets: [expect.objectContaining({ autoFilter: 'A1:C20' })]
    });
    expect(enabledBook).toContain('name="_xlnm._FilterDatabase" localSheetId="0" hidden="1"');
    expect(enabledBook).toContain("'Data'!$A$1:$C$20");
    expect(enabledBook).toContain('name="Other"');
    const disabled = engine.apply(enabled.document, [
      { type: 'setAutoFilter', sheetId: 's5', range: 'A1:C20', enabled: false }
    ]);
    const disabledBook = new TextDecoder().decode(
      new OoxmlPackage(disabled.document).part('xl/workbook.xml')
    );
    const disabledSheet = new TextDecoder().decode(
      new OoxmlPackage(disabled.document).part('xl/worksheets/sheet9.xml')
    );
    expect(disabledSheet).not.toContain('<autoFilter');
    expect(disabledBook).not.toContain('_xlnm._FilterDatabase');
    expect(disabledBook).toContain('name="Other"');
    expect(
      parseZip(disabled.document).entries.find((entry) => entry.name === 'custom/unknown.bin')
        ?.localRecord
    ).toEqual(
      parseZip(original).entries.find((entry) => entry.name === 'custom/unknown.bin')?.localRecord
    );
  });

  test('keeps imported criteria and row visibility when enabling the existing filter range', () => {
    const engine = new XlsxFormatEngine();
    const sheetXml =
      `<worksheet xmlns="${SHEET}"><sheetData><row r="2" hidden="1"/></sheetData>` +
      '<autoFilter ref="A1:B3"><filterColumn colId="0"><filters><filter val="Ready"/></filters></filterColumn></autoFilter></worksheet>';
    const original = fixture(sheetXml);
    const saved = engine.apply(original, [
      { type: 'setAutoFilter', sheetId: 's5', range: 'A1:B3', enabled: true }
    ]);

    const archive = new OoxmlPackage(saved.document);
    const decoder = new TextDecoder();
    expect(decoder.decode(archive.part('xl/worksheets/sheet9.xml'))).toBe(sheetXml);
    expect(decoder.decode(archive.part('xl/workbook.xml'))).toContain("'Data'!$A$1:$B$3");
    expect(engine.inspect(saved.document).metadata).toMatchObject({
      sheets: [{ autoFilter: 'A1:B3' }]
    });
  });

  test('turns manual workbook calculation back on after a value edit', () => {
    const engine = new XlsxFormatEngine();
    const original = new OoxmlPackage(fixture()).replace(
      'xl/workbook.xml',
      bytes(
        `<workbook xmlns="${SHEET}" xmlns:r="${REL}"><sheets><sheet name="Data" sheetId="5" r:id="rId8"/></sheets><calcPr calcId="191029" calcMode="manual"></calcPr></workbook>`
      )
    );
    const edited = engine.apply(original, [
      { type: 'setTableCell', sheetId: 's5', cell: 'A2', number: 4 }
    ]);
    const workbook = new TextDecoder().decode(
      new OoxmlPackage(edited.document).part('xl/workbook.xml')
    );
    expect(workbook).toContain(
      '<calcPr calcId="191029" calcMode="auto" fullCalcOnLoad="1" forceFullCalc="1"/>'
    );
  });

  test('applies a rectangular paste with nulls, booleans and optional formulas in one sheet rewrite', () => {
    const engine = new XlsxFormatEngine();
    const original = fixture();
    const edited = engine.apply(original, [
      {
        type: 'setRangeValues',
        sheetId: 's5',
        range: 'A1:C2',
        parseFormulas: true,
        values: [
          ['Changed', null, true],
          [42, '=A2*2', false]
        ]
      }
    ]);
    expect(edited.metadata).toMatchObject({
      sheets: [
        {
          cells: [
            { cell: 'A1', value: 'Changed' },
            { cell: 'C1', value: 'TRUE', format: { bold: true, fontName: 'Arial' } },
            { cell: 'A2', value: '42' },
            { cell: 'B2', value: '84', rawValue: '84', formula: 'A2*2', calculation: 'calculated' },
            { cell: 'C2', value: 'FALSE' }
          ]
        }
      ]
    });
    const xml = new TextDecoder().decode(
      new OoxmlPackage(edited.document).part('xl/worksheets/sheet9.xml')
    );
    expect(xml).toContain('<c r="B1"/>');
    expect(xml).toContain('<c r="C1" s="1" t="b"><v>1</v></c>');
    expect(xml).toContain('<f>A2*2</f>');
    expect(
      parseZip(edited.document).entries.find((entry) => entry.name === 'custom/unknown.bin')
        ?.localRecord
    ).toEqual(
      parseZip(original).entries.find((entry) => entry.name === 'custom/unknown.bin')?.localRecord
    );
    const literal = engine.apply(original, [
      { type: 'setRangeValues', sheetId: 's5', range: 'A2', values: [['=not a formula']] }
    ]);
    const literalCells = (literal.metadata['sheets'] as Array<{ cells: unknown[] }>)[0]?.cells;
    expect(literalCells).toContainEqual(
      expect.objectContaining({ cell: 'A2', value: '=not a formula', formula: '' })
    );
  });

  test('accepts a bounded 5000-cell paste and rejects ragged, unsafe or merged targets', () => {
    const engine = new XlsxFormatEngine();
    const empty = fixture(`<worksheet xmlns="${SHEET}"><sheetData/></worksheet>`);
    const values = Array.from({ length: 50 }, (_, row) =>
      Array.from({ length: 100 }, (_, column) => row * 100 + column)
    );
    const edited = engine.apply(empty, [
      { type: 'setRangeValues', sheetId: 's5', range: 'A1:CV50', values }
    ]);
    expect(engine.inspect(edited.document, { sheetId: 's5', cell: 'CV50' }).metadata).toMatchObject(
      {
        sheets: [{ rowCount: 50, columnCount: 100, cells: [{ cell: 'CV50', value: '4999' }] }]
      }
    );
    expect(() =>
      engine.apply(empty, [
        { type: 'setRangeValues', sheetId: 's5', range: 'A1:B2', values: [[1, 2], [3]] }
      ])
    ).toThrow(/range values/);
    expect(() =>
      engine.apply(empty, [
        { type: 'setRangeValues', sheetId: 's5', range: 'A1', values: [[{ invalid: true }]] }
      ])
    ).toThrow(/range values/);
    expect(() =>
      engine.apply(empty, [
        {
          type: 'setRangeValues',
          sheetId: 's5',
          range: 'A1',
          parseFormulas: true,
          values: [['= ']]
        }
      ])
    ).toThrow(/range values/);
    expect(() =>
      engine.apply(fixture(), [
        { type: 'setRangeValues', sheetId: 's5', range: 'D1:E1', values: [[1, 2]] }
      ])
    ).toThrow(/merged cell/);
  });

  test('preserves implicit cell coordinates when inserting into an existing row', () => {
    const engine = new XlsxFormatEngine();
    const original = fixture(
      `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1"><v>1</v></c><c><v>2</v></c><c r="D1"><v>4</v></c></row></sheetData></worksheet>`
    );
    const edited = engine.apply(original, [
      { type: 'setRangeValues', sheetId: 's5', range: 'C1', values: [[3]] }
    ]);
    expect(edited.metadata).toMatchObject({
      sheets: [
        {
          cells: [
            { cell: 'A1', value: '1' },
            { cell: 'B1', value: '2' },
            { cell: 'C1', value: '3' },
            { cell: 'D1', value: '4' }
          ]
        }
      ]
    });
    const xml = new TextDecoder().decode(
      new OoxmlPackage(edited.document).part('xl/worksheets/sheet9.xml')
    );
    expect(xml).toContain('<c r="B1"><v>2</v></c>');
  });

  test('does not silently replace an active filter criterion', () => {
    const engine = new XlsxFormatEngine();
    const content = fixture(
      `<worksheet xmlns="${SHEET}"><sheetData/><autoFilter ref="A1:B2"><filterColumn colId="0"><filters><filter val="x"/></filters></filterColumn></autoFilter></worksheet>`
    );
    expect(() =>
      engine.apply(content, [
        { type: 'setAutoFilter', sheetId: 's5', range: 'A1:C2', enabled: true }
      ])
    ).toThrow(/criteria/);
    expect(() =>
      engine.apply(content, [
        { type: 'setAutoFilter', sheetId: 's5', range: 'A1:B2', enabled: 'true' }
      ])
    ).toThrow(/range/);
  });

  test('rejects invalid and protected cell edits before producing a revision', () => {
    const engine = new XlsxFormatEngine();
    const original = fixture();
    expect(() =>
      engine.apply(original, [
        { type: 'setTableCell', sheetId: 's5', cell: 'XFE1', value: 'overflow' }
      ])
    ).toThrow(/cell target/);
    expect(() =>
      engine.apply(original, [{ type: 'setTableCell', sheetId: 's5', cell: 'A1', value: null }])
    ).toThrow(/cell value/);
    const protectedBook = fixture(
      `<worksheet xmlns="${SHEET}"><sheetProtection sheet="1"/><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>`
    );
    expect(() =>
      engine.apply(protectedBook, [{ type: 'setTableCell', sheetId: 's5', cell: 'A1', number: 2 }])
    ).toThrow(/read-only/);
    expect(() =>
      engine.apply(original, [
        {
          type: 'sortRange',
          sheetId: 's5',
          range: 'A1:B2',
          column: 'A',
          direction: 'ascending'
        }
      ])
    ).toThrow(/not implemented/);
  });
});

describe('XLSX worksheet structure edits', () => {
  const blank = `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1"><v>7</v></c></row></sheetData></worksheet>`;

  test('adds a worksheet with matching workbook, relationship and content type parts', () => {
    const engine = new XlsxFormatEngine();
    const original = fixture(blank);
    const result = engine.apply(original, [
      { type: 'addSheet', name: 'Budget & Plan' },
      { type: 'setTableCell', sheetId: 's6', cell: 'A1', number: 42 }
    ]);
    expect(result.metadata).toMatchObject({
      statistics: { sheets: 2 },
      sheets: [
        { sheetId: 's5', name: 'Data' },
        { sheetId: 's6', name: 'Budget & Plan', cells: [{ cell: 'A1', value: '42' }] }
      ]
    });
    const archive = new OoxmlPackage(result.document);
    const decode = (part: string): string => new TextDecoder().decode(archive.part(part));
    expect(decode('xl/workbook.xml')).toContain('name="Budget &amp; Plan" sheetId="6" r:id="rId1"');
    expect(decode('xl/_rels/workbook.xml.rels')).toContain('Id="rId1"');
    expect(decode('[Content_Types].xml')).toContain('PartName="/xl/worksheets/sheet1.xml"');
    expect(decode('xl/worksheets/sheet1.xml')).toContain('defaultRowHeight="16.8"');
    expect(decode('xl/worksheets/sheet9.xml')).toBe(blank);
    expect([...archive.part('custom/unknown.bin')]).toEqual([7, 8, 9]);
    const originalUnknown = parseZip(original).entries.find(
      (item) => item.name === 'custom/unknown.bin'
    );
    const updatedUnknown = parseZip(result.document).entries.find(
      (item) => item.name === 'custom/unknown.bin'
    );
    expect(updatedUnknown?.compressedData).toEqual(originalUnknown?.compressedData);
  });

  test('renames a worksheet and updates its local filter reference', () => {
    const engine = new XlsxFormatEngine();
    const filtered = engine.apply(fixture(blank), [
      { type: 'setAutoFilter', sheetId: 's5', range: 'A1:A2', enabled: true }
    ]);
    const result = engine.apply(filtered.document, [
      { type: 'renameSheet', sheetId: 's5', name: "Q1's Plan" }
    ]);
    expect(result.metadata).toMatchObject({ sheets: [{ sheetId: 's5', name: "Q1's Plan" }] });
    const archive = new OoxmlPackage(result.document);
    const workbook = new TextDecoder().decode(archive.part('xl/workbook.xml'));
    expect(workbook).toContain('name="Q1\'s Plan"');
    expect(workbook).toContain("'Q1''s Plan'!$A$1:$A$2");
    expect(archive.part('xl/worksheets/sheet9.xml')).toEqual(
      new OoxmlPackage(filtered.document).part('xl/worksheets/sheet9.xml')
    );
  });

  test('deletes a standalone worksheet and remaps workbook views and filter indexes', () => {
    const engine = new XlsxFormatEngine();
    const original = fixture(blank);
    const added = engine.apply(original, [{ type: 'addSheet', name: 'Keep' }]);
    const filtered = engine.apply(added.document, [
      { type: 'setAutoFilter', sheetId: 's6', range: 'A1:B2', enabled: true }
    ]);
    const archive = new OoxmlPackage(filtered.document);
    const workbook = new TextDecoder().decode(archive.part('xl/workbook.xml'));
    const withView = archive.replace(
      'xl/workbook.xml',
      bytes(
        workbook.replace(
          '<sheets>',
          '<bookViews><workbookView activeTab="1" firstSheet="1"/></bookViews><sheets>'
        )
      )
    );
    const result = engine.apply(withView, [{ type: 'deleteSheet', sheetId: 's5' }]);
    expect(result.metadata).toMatchObject({
      statistics: { sheets: 1 },
      sheets: [{ sheetId: 's6', name: 'Keep' }]
    });
    const updated = new OoxmlPackage(result.document);
    expect(updated.has('xl/worksheets/sheet9.xml')).toBe(false);
    expect(updated.has('xl/worksheets/sheet1.xml')).toBe(true);
    const updatedBook = new TextDecoder().decode(updated.part('xl/workbook.xml'));
    expect(updatedBook).toContain('activeTab="0" firstSheet="0"');
    expect(updatedBook).toContain('localSheetId="0"');
    expect(updatedBook).not.toContain('name="Data"');
    expect(new TextDecoder().decode(updated.part('xl/_rels/workbook.xml.rels'))).not.toContain(
      'rId8'
    );
    expect(new TextDecoder().decode(updated.part('[Content_Types].xml'))).not.toContain(
      '/xl/worksheets/sheet9.xml'
    );
    expect(
      parseZip(result.document).entries.find((entry) => entry.name === 'custom/unknown.bin')
        ?.localRecord
    ).toEqual(
      parseZip(original).entries.find((entry) => entry.name === 'custom/unknown.bin')?.localRecord
    );
  });

  test('deleting a filtered worksheet removes its local name but preserves other sheets', () => {
    const engine = new XlsxFormatEngine();
    const added = engine.apply(fixture(blank), [{ type: 'addSheet', name: 'Temporary' }]);
    const filtered = engine.apply(added.document, [
      { type: 'setAutoFilter', sheetId: 's6', range: 'A1:B2', enabled: true }
    ]);
    const result = engine.apply(filtered.document, [{ type: 'deleteSheet', sheetId: 's6' }]);
    expect(result.metadata).toMatchObject({ sheets: [{ sheetId: 's5', name: 'Data' }] });
    const archive = new OoxmlPackage(result.document);
    expect(new TextDecoder().decode(archive.part('xl/workbook.xml'))).not.toContain(
      '_xlnm._FilterDatabase'
    );
    expect(archive.has('xl/worksheets/sheet1.xml')).toBe(false);
  });

  /** Data (s5, sheet9.xml) + OtherData (s6, sheet1.xml) + Prior Data (s7,
   * sheet2.xml): names that share a suffix with the edit target. Formulas live
   * in `Prior Data` so the target sheet is never the one being scanned. */
  function overlappingWorkbook(): Uint8Array {
    const engine = new XlsxFormatEngine();
    const added = engine.apply(fixture(blank), [
      { type: 'addSheet', name: 'OtherData' },
      { type: 'addSheet', name: 'Prior Data' }
    ]);
    const withFormulas = engine.apply(added.document, [
      {
        type: 'setCellFormula',
        sheetId: 's7',
        cell: 'A1',
        formula: 'OtherData!A1+Data!A1+data!A2'
      },
      {
        type: 'setCellFormula',
        sheetId: 's7',
        cell: 'A2',
        formula: `'Prior Data'!A1+SUM(OtherData!A1:A3)+IF(Data!A1="OtherData!",1,2)`
      },
      { type: 'setCellFormula', sheetId: 's7', cell: 'A3', formula: 'SUM(Data:OtherData!A1)' }
    ]);
    const archive = new OoxmlPackage(withFormulas.document);
    const workbook = new TextDecoder().decode(archive.part('xl/workbook.xml'));
    return archive.replaceParts({
      'xl/workbook.xml': bytes(
        workbook.replace(
          '</sheets>',
          '</sheets><definedNames><definedName name="Target">Data!$A$1</definedName><definedName name="Unrelated">OtherData!$A$1</definedName><definedName name="Quoted">\'Prior Data\'!$A$1</definedName></definedNames>'
        )
      )
    });
  }

  /** Decoded `<f>` bodies of one worksheet part, in document order. */
  function formulasOf(document: Uint8Array, part: string): string[] {
    const xml = new TextDecoder().decode(new OoxmlPackage(document).part(part));
    return [...xml.matchAll(/<f>([^<]*)<\/f>/g)].map((match) =>
      match[1]!.replaceAll('&amp;', '&').replaceAll('&lt;', '<').replaceAll('&gt;', '>')
    );
  }

  test('renaming a worksheet leaves longer names that end with it untouched', () => {
    const engine = new XlsxFormatEngine();
    const result = engine.apply(overlappingWorkbook(), [
      { type: 'renameSheet', sheetId: 's5', name: 'Report' }
    ]);
    expect(result.metadata).toMatchObject({
      sheets: [
        { sheetId: 's5', name: 'Report' },
        { sheetId: 's6', name: 'OtherData' },
        { sheetId: 's7', name: 'Prior Data' }
      ]
    });
    // `OtherData` and `'Prior Data'` merely end with the old name; only whole
    // references to `Data` follow the rename, including one end of the 3D
    // reference. The `"OtherData!"` string literal keeps its text.
    expect(formulasOf(result.document, 'xl/worksheets/sheet2.xml')).toEqual([
      'OtherData!A1+Report!A1+Report!A2',
      `'Prior Data'!A1+SUM(OtherData!A1:A3)+IF(Report!A1="OtherData!",1,2)`,
      'SUM(Report:OtherData!A1)'
    ]);
    const workbook = new TextDecoder().decode(
      new OoxmlPackage(result.document).part('xl/workbook.xml')
    );
    expect(workbook).toContain('<definedName name="Target">Report!$A$1</definedName>');
    expect(workbook).toContain('<definedName name="Unrelated">OtherData!$A$1</definedName>');
    expect(workbook).toContain(`<definedName name="Quoted">'Prior Data'!$A$1</definedName>`);
  });

  test('deleting a worksheet leaves longer names that end with it untouched', () => {
    const engine = new XlsxFormatEngine();
    const result = engine.apply(overlappingWorkbook(), [{ type: 'deleteSheet', sheetId: 's5' }]);
    expect(result.metadata).toMatchObject({
      sheets: [
        { sheetId: 's6', name: 'OtherData' },
        { sheetId: 's7', name: 'Prior Data' }
      ]
    });
    expect(formulasOf(result.document, 'xl/worksheets/sheet2.xml')).toEqual([
      'OtherData!A1+#REF!A1+#REF!A2',
      `'Prior Data'!A1+SUM(OtherData!A1:A3)+IF(#REF!A1="OtherData!",1,2)`,
      'SUM(OtherData:OtherData!A1)'
    ]);
    const workbook = new TextDecoder().decode(
      new OoxmlPackage(result.document).part('xl/workbook.xml')
    );
    expect(workbook).toContain('<definedName name="Target">#REF!$A$1</definedName>');
    expect(workbook).toContain('<definedName name="Unrelated">OtherData!$A$1</definedName>');
    expect(workbook).not.toContain('Report');
  });

  /** Data (s5, sheet9.xml) + Alpha (s6) + 'Beta X' (s7) + Gamma (s8) +
   * Delta (s9) with 3D spans on Data whose ends hit every position: start,
   * end, middle and both ends at once, plus a defined name spanning tabs. */
  function threeDimensionalWorkbook(): Uint8Array {
    const engine = new XlsxFormatEngine();
    const added = engine.apply(fixture(blank), [
      { type: 'addSheet', name: 'Alpha' },
      { type: 'addSheet', name: 'Beta X' },
      { type: 'addSheet', name: 'Gamma' },
      { type: 'addSheet', name: 'Delta' }
    ]);
    const withFormulas = engine.apply(added.document, [
      { type: 'setCellFormula', sheetId: 's5', cell: 'B1', formula: 'SUM(Alpha:Gamma!A1)' },
      { type: 'setCellFormula', sheetId: 's5', cell: 'B2', formula: `SUM('Beta X:Delta'!A1)` },
      { type: 'setCellFormula', sheetId: 's5', cell: 'B3', formula: `SUM('Beta X:Beta X'!A1)` },
      { type: 'setCellFormula', sheetId: 's5', cell: 'B4', formula: `'Beta X'!A1+Delta!A2` }
    ]);
    const archive = new OoxmlPackage(withFormulas.document);
    const workbook = new TextDecoder().decode(archive.part('xl/workbook.xml'));
    return archive.replaceParts({
      'xl/workbook.xml': bytes(
        workbook.replace(
          '</sheets>',
          '</sheets><definedNames><definedName name="Span">Alpha:Gamma!$A$1</definedName></definedNames>'
        )
      )
    });
  }

  test('deleting a 3D reference endpoint shrinks the span like Excel', () => {
    const engine = new XlsxFormatEngine();
    const source = threeDimensionalWorkbook();
    const spanOf = (document: Uint8Array): string => {
      const workbook = new TextDecoder().decode(
        new OoxmlPackage(document).part('xl/workbook.xml')
      );
      return /<definedName name="Span">([^<]*)<\/definedName>/.exec(workbook)![1]!;
    };

    // Deleting the start end (Alpha) pulls it inward to the next tab; the
    // span keeps covering the same surviving sheets.
    const start = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's6' }]);
    expect(formulasOf(start.document, 'xl/worksheets/sheet9.xml')[0]).toBe(
      `SUM('Beta X:Gamma'!A1)`
    );
    expect(spanOf(start.document)).toBe(`'Beta X:Gamma'!$A$1`);

    // Deleting a middle sheet (Beta X for Alpha:Gamma) leaves that span
    // untouched; spans ending on it shrink, single-sheet and all-member
    // spans collapse to #REF!.
    const middle = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's7' }]);
    expect(formulasOf(middle.document, 'xl/worksheets/sheet9.xml')).toEqual([
      'SUM(Alpha:Gamma!A1)',
      'SUM(Gamma:Delta!A1)',
      'SUM(#REF!A1)',
      '#REF!A1+Delta!A2'
    ]);
    expect(spanOf(middle.document)).toBe('Alpha:Gamma!$A$1');

    // Deleting the end (Gamma) pulls that end back to the previous tab.
    const end = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's8' }]);
    expect(formulasOf(end.document, 'xl/worksheets/sheet9.xml')[0]).toBe(
      `SUM('Alpha:Beta X'!A1)`
    );
    expect(spanOf(end.document)).toBe(`'Alpha:Beta X'!$A$1`);

    // Deleting the workbook's last sheet shrinks a span that ended on it and
    // fails only the single-sheet reference.
    const last = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's9' }]);
    expect(formulasOf(last.document, 'xl/worksheets/sheet9.xml')).toEqual([
      'SUM(Alpha:Gamma!A1)',
      `SUM('Beta X:Gamma'!A1)`,
      `SUM('Beta X:Beta X'!A1)`,
      `'Beta X'!A1+#REF!A2`
    ]);

    // Every result still recalculates and passes a structural re-inspection.
    for (const result of [start, middle, end, last]) {
      expect(new TextDecoder().decode(new OoxmlPackage(result.document).part('xl/workbook.xml')))
        .toContain('fullCalcOnLoad="1"');
      expect(engine.inspect(result.document).metadata).toMatchObject({
        sheetStructureEditable: true
      });
    }
  });

  /** Data (s5, sheet9.xml) + Summary (s6, sheet1.xml) where Summary carries an
   * external-workbook formula prefix, a structured reference whose bracket
   * happens to name Data, and internal hyperlinks: the non-formula places
   * real Excel files keep sheet references in. */
  function externallyReferencedWorkbook(): Uint8Array {
    const engine = new XlsxFormatEngine();
    const added = engine.apply(fixture(blank), [{ type: 'addSheet', name: 'Summary' }]);
    const archive = new OoxmlPackage(added.document);
    const summary = new TextDecoder().decode(archive.part('xl/worksheets/sheet1.xml'));
    return archive.replaceParts({
      'xl/worksheets/sheet1.xml': bytes(
        summary
          .replace(
            '<sheetData/>',
            `<sheetData><row r="1"><c r="A1"><f>[1]Data!A1+Data!A2+[1]Summary!B1+SUM(Table1[Data])+Data!A3</f></c></row></sheetData>`
          )
          .replace(
            '</worksheet>',
            `<hyperlinks><hyperlink ref="B7" location="Data!A1" display="Data!A1"/><hyperlink ref="B8" location="'Summary'!B2" display="top"/><hyperlink ref="B9" xmlns:r="${REL}" r:id="rId1"/><hyperlink ref="B10" xmlns:link="${REL}" link:id="rId2" location="Data!A1"/></hyperlinks></worksheet>`
          )
      ),
      'xl/worksheets/_rels/sheet1.xml.rels': bytes(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${REL}/hyperlink" Target="https://example.com" TargetMode="External"/><Relationship Id="rId2" Type="${REL}/hyperlink" Target="other.xlsx" TargetMode="External"/></Relationships>`
      )
    });
  }

  test('renaming and deleting a worksheet never touch external workbook references', () => {
    const engine = new XlsxFormatEngine();
    const source = externallyReferencedWorkbook();
    // `[1]Data!` belongs to the linked workbook 1, `Table1[Data]` is a
    // structured reference; only the local `Data!` references follow.
    const renamed = engine.apply(source, [{ type: 'renameSheet', sheetId: 's5', name: 'Report' }]);
    expect(formulasOf(renamed.document, 'xl/worksheets/sheet1.xml')).toEqual([
      '[1]Data!A1+Report!A2+[1]Summary!B1+SUM(Table1[Data])+Report!A3'
    ]);
    const deleted = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's5' }]);
    expect(formulasOf(deleted.document, 'xl/worksheets/sheet1.xml')).toEqual([
      '[1]Data!A1+#REF!A2+[1]Summary!B1+SUM(Table1[Data])+#REF!A3'
    ]);
  });

  test('internal hyperlink locations follow sheet renames and invalidate on delete', () => {
    const engine = new XlsxFormatEngine();
    const source = externallyReferencedWorkbook();
    const decode = (document: Uint8Array): string =>
      new TextDecoder().decode(new OoxmlPackage(document).part('xl/worksheets/sheet1.xml'));

    const renamed = decode(
      engine.apply(source, [{ type: 'renameSheet', sheetId: 's5', name: 'Report' }]).document
    );
    expect(renamed).toContain('location="Report!A1"');
    // Unrelated locations survive: the self reference and the external link
    // without a location are left alone.
    expect(renamed).toContain(`location="'Summary'!B2"`);
    expect(renamed).toContain('r:id="rId1"');

    const deleted = decode(
      engine.apply(source, [{ type: 'deleteSheet', sheetId: 's5' }]).document
    );
    expect(deleted).toContain('location="#REF!A1"');
    expect(deleted).toContain(`location="'Summary'!B2"`);
    expect(deleted).toContain('r:id="rId1"');
  });

  test.each(['renameSheet', 'deleteSheet'] as const)(
    '%s preserves external workbook hyperlink locations and relationships',
    (type) => {
      const engine = new XlsxFormatEngine();
      const source = externallyReferencedWorkbook();
      const result = engine.apply(source, [
        type === 'renameSheet'
          ? { type, sheetId: 's5', name: 'Report' }
          : { type, sheetId: 's5' }
      ]);
      const archive = new OoxmlPackage(result.document);
      const worksheet = parseXml(archive.part('xl/worksheets/sheet1.xml'));
      const hyperlinks = directChildren(worksheet, SHEET, 'hyperlinks')[0]!;
      const external = directChildren(hyperlinks, SHEET, 'hyperlink').find(
        (link) => attr(link, 'id', REL) === 'rId2'
      )!;
      expect(attr(external, 'location')).toBe('Data!A1');
      const relationships = 'xl/worksheets/_rels/sheet1.xml.rels';
      expect(archive.part(relationships)).toEqual(new OoxmlPackage(source).part(relationships));
    }
  );

  /** Data (s5, sheet9.xml) + Summary (s6, sheet1.xml) with cross-sheet formula
   * references, defined names (global, sheet-scoped, later index) and a calc
   * chain: the shape real Excel uploads arrive in. */
  function referencedWorkbook(): Uint8Array {
    const engine = new XlsxFormatEngine();
    const added = engine.apply(fixture(blank), [{ type: 'addSheet', name: 'Summary' }]);
    const withFormulas = engine.apply(added.document, [
      { type: 'setCellFormula', sheetId: 's6', cell: 'A1', formula: 'Data!A1+SUM(Data!A1:A2)' },
      {
        type: 'setCellFormula',
        sheetId: 's6',
        cell: 'A2',
        formula: `IF(Data!A1="Data!",data!A1,'Data'!A1)`
      },
      { type: 'setCellFormula', sheetId: 's6', cell: 'A3', formula: 'SUM(Data:Summary!A1)' }
    ]);
    const archive = new OoxmlPackage(withFormulas.document);
    const workbook = new TextDecoder().decode(archive.part('xl/workbook.xml'));
    return archive.replaceParts({
      'xl/workbook.xml': bytes(
        workbook.replace(
          '</sheets>',
          '</sheets><definedNames><definedName name="Total">Data!$A$1</definedName><definedName name="Scoped" localSheetId="0">Data!$A$2</definedName><definedName name="Later" localSheetId="1">Summary!$A$1</definedName></definedNames>'
        )
      ),
      'xl/calcChain.xml': bytes(`<calcChain xmlns="${SHEET}"><c r="A1" i="6"/></calcChain>`)
    });
  }

  test('copies scoped names and remaps workbook indexes without changing the original sheets', () => {
    const engine = new XlsxFormatEngine();
    const added = engine.apply(
      fixture(
        `<worksheet xmlns="${SHEET}"><sheetViews><sheetView workbookViewId="0" tabSelected="1"/></sheetViews><sheetData><row r="1"><c r="A1"><v>7</v></c><c r="B1"><f>LocalInput*2</f><v>14</v></c></row></sheetData></worksheet>`
      ),
      [{ type: 'addSheet', name: 'Summary' }]
    );
    const source = new OoxmlPackage(added.document);
    const before = new TextDecoder().decode(source.part('xl/workbook.xml'));
    const named = source.replaceParts({
      'xl/workbook.xml': bytes(
        before
          .replace(
            '<sheets>',
            '<bookViews><workbookView activeTab="1" firstSheet="1"/></bookViews><sheets>'
          )
          .replace(
            '</sheets>',
            '</sheets><definedNames><definedName name="GlobalInput">Data!$A$1</definedName><definedName name="LocalInput" localSheetId="0">Data!$A$1</definedName><definedName name="OtherLocal" localSheetId="1">Summary!$A$1</definedName></definedNames>'
          )
      )
    });
    const result = engine.apply(named, [{ type: 'duplicateSheet', sheetId: 's5' }]);
    expect(result.metadata).toMatchObject({
      sheets: [
        { sheetId: 's5', name: 'Data' },
        { sheetId: 's7', name: 'Data (2)' },
        { sheetId: 's6', name: 'Summary' }
      ]
    });
    const archive = new OoxmlPackage(result.document);
    const decode = (part: string) => new TextDecoder().decode(archive.part(part));
    const workbook = decode('xl/workbook.xml');
    expect(workbook).toContain('activeTab="2" firstSheet="2"');
    expect(workbook).toContain('<definedName name="GlobalInput">Data!$A$1</definedName>');
    expect(workbook).toContain(
      '<definedName name="LocalInput" localSheetId="0">Data!$A$1</definedName>'
    );
    expect(workbook).toContain(
      '<definedName name="LocalInput" localSheetId="1">\'Data (2)\'!$A$1</definedName>'
    );
    expect(workbook).toContain(
      '<definedName name="OtherLocal" localSheetId="2">Summary!$A$1</definedName>'
    );
    expect(decode('xl/worksheets/sheet2.xml')).toContain('<f>LocalInput*2</f><v>14</v>');
    expect(decode('xl/worksheets/sheet2.xml')).toContain('tabSelected="0"');
    expect(archive.part('xl/worksheets/sheet9.xml')).toEqual(
      source.part('xl/worksheets/sheet9.xml')
    );
  });

  test.each([
    '',
    '<bookViews><workbookView/></bookViews>',
    '<bookViews><workbookView activeTab="0" firstSheet="0"/></bookViews>'
  ])('selects a visible workbook tab when hiding the active one (%j)', (views) => {
    const engine = new XlsxFormatEngine();
    const added = engine.apply(
      fixture(
        `<worksheet xmlns="${SHEET}"><sheetViews><sheetView workbookViewId="0" tabSelected="1"/></sheetViews><sheetData/></worksheet>`
      ),
      [{ type: 'addSheet', name: 'Summary' }]
    );
    const source = new OoxmlPackage(added.document);
    const original = new TextDecoder().decode(source.part('xl/workbook.xml'));
    const content = source.replace(
      'xl/workbook.xml',
      bytes(original.replace('<sheets>', views + '<sheets>'))
    );
    const hidden = engine.apply(content, [
      { type: 'setSheetVisibility', sheetId: 's5', visibility: 'hidden' }
    ]);
    expect(hidden.metadata).toMatchObject({
      sheets: [{ sheetId: 's5', visibility: 'hidden' }, { sheetId: 's6' }]
    });
    const archive = new OoxmlPackage(hidden.document);
    expect(new TextDecoder().decode(archive.part('xl/workbook.xml'))).toContain(
      'activeTab="1" firstSheet="1"'
    );
    expect(new TextDecoder().decode(archive.part('xl/worksheets/sheet9.xml'))).toContain(
      'tabSelected="0"'
    );
    expect(() =>
      engine.apply(hidden.document, [
        { type: 'setSheetVisibility', sheetId: 's6', visibility: 'hidden' }
      ])
    ).toThrow(/one visible worksheet/);
    const restored = engine.apply(hidden.document, [
      { type: 'setSheetVisibility', sheetId: 's5', visibility: 'visible' }
    ]);
    expect(restored.metadata).not.toMatchObject({ sheets: [{ visibility: 'hidden' }, {}] });
  });

  /** A chart (anchored on Summary through a real drawing and its
   * relationships), a table (related from Summary), a pivot cache (related from
   * the workbook) and an external link (its own part pointing at Book2.xlsx).
   * Every part is wired the way Excel writes it, so assertions can hold the
   * package graph itself — not just isolated XML parts — to the rename. */
  function structuredWorkbook(): Uint8Array {
    const X14 = 'http://schemas.microsoft.com/office/spreadsheetml/2009/9/main';
    const XM = 'http://schemas.microsoft.com/office/excel/2006/main';
    const DRAWING = 'http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing';
    const CHART = 'http://schemas.openxmlformats.org/drawingml/2006/chart';
    const engine = new XlsxFormatEngine();
    const added = engine.apply(fixture(blank), [{ type: 'addSheet', name: 'Summary' }]);
    return new OoxmlPackage(added.document).replaceParts({
      'xl/workbook.xml': bytes(
        new TextDecoder()
          .decode(new OoxmlPackage(added.document).part('xl/workbook.xml'))
          .replace(
            '</sheets>',
            `</sheets><definedNames><definedName name="ExternalTotal">[1]Data!$A$1</definedName><definedName name="NamedTotal">Data!$A$1</definedName></definedNames>`
          )
      ),
      'xl/_rels/workbook.xml.rels': bytes(
        new TextDecoder()
          .decode(new OoxmlPackage(added.document).part('xl/_rels/workbook.xml.rels'))
          .replace(
            '</Relationships>',
            `<Relationship Id="rId10" Type="${REL}/pivotCacheDefinition" Target="pivotCache/pivotCacheDefinition1.xml"/><Relationship Id="rId11" Type="${REL}/externalLink" Target="externalLinks/externalLink1.xml"/></Relationships>`
          )
      ),
      '[Content_Types].xml': bytes(
        new TextDecoder()
          .decode(new OoxmlPackage(added.document).part('[Content_Types].xml'))
          .replace(
            '</Types>',
            `<Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>
<Override PartName="/xl/charts/chart1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>
<Override PartName="/xl/tables/table1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.table+xml"/>
<Override PartName="/xl/pivotCache/pivotCacheDefinition1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.pivotCacheDefinition+xml"/>
<Override PartName="/xl/pivotCache/pivotCacheRecords1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.pivotCacheRecords+xml"/>
<Override PartName="/xl/externalLinks/externalLink1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.externalLink+xml"/></Types>`
          )
      ),
      'xl/worksheets/sheet1.xml': bytes(
        `<worksheet xmlns="${SHEET}" xmlns:r="${REL}">` +
          '<sheetData>' +
          '<row r="1">' +
          '<c r="A1"><f>Data!A9+[1]Data!A1+[1]OtherData!A1+[Book2.xlsx]Data!A1</f><v>0</v></c>' +
          '</row>' +
          '<row r="2">' +
          '<c r="A2"><f>data!A9+OtherData!A9+SUM(Data!B2:B3)</f><v>0</v></c>' +
          '</row>' +
          '</sheetData>' +
          '<hyperlinks>' +
          '<hyperlink ref="C1" location="Data!B2" display="跳转"/>' +
          '<hyperlink ref="C2" location="Summary!A1" display="本表"/>' +
          '</hyperlinks>' +
          '<drawing r:id="rIdDrw"/>' +
          '<tableParts count="1"><tablePart r:id="rIdTbl"/></tableParts>' +
          `<extLst><ext xmlns:x14="${X14}" uri="{05C60535-1F16-4fd2-B633-F4F36F0B64E0}">` +
          `<x14:sparklineGroups xmlns:xm="${XM}">` +
          '<x14:sparklineGroup displayEmptyCellsAs="gap">' +
          '<x14:sparklines>' +
          '<x14:sparkline><xm:f>Data!B2:B10</xm:f><xm:sqref>D1</xm:sqref></x14:sparkline>' +
          '<x14:sparkline><xm:f>Summary!B2:B10</xm:f><xm:sqref>D2</xm:sqref></x14:sparkline>' +
          '</x14:sparklines>' +
          '</x14:sparklineGroup>' +
          '</x14:sparklineGroups>' +
          '</ext></extLst>' +
          '</worksheet>'
      ),
      'xl/worksheets/_rels/sheet1.xml.rels': bytes(
        `<Relationships xmlns="${PACKAGE_REL}">` +
          `<Relationship Id="rIdDrw" Type="${REL}/drawing" Target="../drawings/drawing1.xml"/>` +
          `<Relationship Id="rIdTbl" Type="${REL}/table" Target="../tables/table1.xml"/>` +
          '</Relationships>'
      ),
      'xl/drawings/drawing1.xml': bytes(
        `<xdr:wsDr xmlns:xdr="${DRAWING}" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
          '<xdr:twoCellAnchor>' +
          '<xdr:from><xdr:col>4</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>1</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>' +
          '<xdr:to><xdr:col>10</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>12</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>' +
          '<xdr:graphicFrame macro="">' +
          '<xdr:nvGraphicFramePr><xdr:cNvPr id="1" name="图表 1"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>' +
          '<xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>' +
          `<a:graphic><a:graphicData uri="${CHART}">` +
          `<c:chart xmlns:c="${CHART}" xmlns:r="${REL}" r:id="rIdChart"/>` +
          '</a:graphicData></a:graphic>' +
          '</xdr:graphicFrame>' +
          '<xdr:clientData/>' +
          '</xdr:twoCellAnchor>' +
          '</xdr:wsDr>'
      ),
      'xl/drawings/_rels/drawing1.xml.rels': bytes(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rIdChart" Type="${REL}/chart" Target="../charts/chart1.xml"/></Relationships>`
      ),
      'xl/charts/chart1.xml': bytes(
        `<c:chartSpace xmlns:c="${CHART}" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${REL}">` +
          '<c:chart>' +
          '<c:title><c:tx><c:strRef><c:f>Data!$A$1</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>标题</c:v></c:pt></c:strCache></c:strRef></c:tx></c:title>' +
          '<c:plotArea><c:barChart><c:grouping val="clustered"/>' +
          '<c:ser><c:idx val="0"/><c:order val="0"/>' +
          '<c:tx><c:strRef><c:f>Summary!$B$1</c:f></c:strRef></c:tx>' +
          '<c:cat><c:numRef><c:f>Summary!$A$2:$A$5</c:f></c:numRef></c:cat>' +
          '<c:val><c:numRef><c:f>Data!$B$2:$B$5</c:f></c:numRef></c:val>' +
          '</c:ser>' +
          '<c:ser><c:idx val="1"/><c:order val="1"/>' +
          '<c:tx><c:strRef><c:f>[1]Data!$B$1</c:f></c:strRef></c:tx>' +
          '</c:ser>' +
          '<c:axId val="1"/><c:axId val="2"/>' +
          '</c:barChart></c:plotArea>' +
          '</c:chart>' +
          '</c:chartSpace>'
      ),
      'xl/tables/table1.xml': bytes(
        `<table xmlns="${SHEET}" id="1" name="Table1" displayName="Table1" ref="E2:F5">` +
          '<autoFilter ref="E2:F5"/>' +
          '<tableColumns count="2">' +
          '<tableColumn id="1" name="项目"/>' +
          '<tableColumn id="2" name="金额" totalsRowLabel="合计">' +
          '<calculatedColumnFormula>Table1[[#This Row],[项目]]*2+SUM(Data!B2:B3)</calculatedColumnFormula>' +
          '</tableColumn>' +
          '</tableColumns>' +
          '<tableStyleInfo name="TableStyleMedium2" showFirstColumn="0" showLastColumn="0" showRowStripes="1" showColumnStripes="0"/>' +
          '</table>'
      ),
      'xl/pivotCache/pivotCacheDefinition1.xml': bytes(
        `<pivotCacheDefinition xmlns="${SHEET}" xmlns:r="${REL}" r:id="rIdPCR" refreshedBy="KeeCo" refreshedDate="45000" createdVersion="3" refreshedVersion="3" minRefreshableVersion="3" recordCount="3">` +
          '<cacheSource type="worksheet"><worksheetSource ref="A1:B3" sheet="Data"/></cacheSource>' +
          '<cacheFields count="1"><cacheField name="项目" numFmtId="0"><sharedItems count="3"><s v="a"/><s v="b"/><s v="c"/></sharedItems></cacheField></cacheFields>' +
          '</pivotCacheDefinition>'
      ),
      'xl/pivotCache/_rels/pivotCacheDefinition1.xml.rels': bytes(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rIdPCR" Type="${REL}/pivotCacheRecords" Target="pivotCacheRecords1.xml"/></Relationships>`
      ),
      'xl/pivotCache/pivotCacheRecords1.xml': bytes(
        `<pivotCacheRecords xmlns="${SHEET}" xmlns:r="${REL}" count="3">` +
          '<r><x v="0"/><x v="1"/></r><r><x v="1"/><x v="2"/></r><r><x v="2"/><x v="0"/></r>' +
          '</pivotCacheRecords>'
      ),
      'xl/externalLinks/externalLink1.xml': bytes(
        `<externalLink xmlns="${SHEET}" xmlns:r="${REL}">` +
          '<externalBook r:id="rIdExt">' +
          '<sheetNames><sheet name="Data" sheetId="1"/><sheet name="Other" sheetId="2"/></sheetNames>' +
          '<sheetDataSet><sheetData sheetId="1"><row r="1"><cell r="A1" t="n"><v>42</v></cell></row></sheetData></sheetDataSet>' +
          '</externalBook>' +
          '</externalLink>'
      ),
      'xl/externalLinks/_rels/externalLink1.xml.rels': bytes(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rIdExt" Type="${REL}/externalLinkPath" Target="Book2.xlsx" TargetMode="External"/></Relationships>`
      )
    });
  }

  test('renames a referenced worksheet and rewrites formulas and defined names', () => {
    const engine = new XlsxFormatEngine();
    const source = referencedWorkbook();
    expect(engine.inspect(source).metadata).toMatchObject({ sheetStructureEditable: true });
    const result = engine.apply(source, [{ type: 'renameSheet', sheetId: 's5', name: 'Report' }]);
    expect(result.metadata).toMatchObject({
      sheetStructureEditable: true,
      sheets: [
        { sheetId: 's5', name: 'Report' },
        { sheetId: 's6', name: 'Summary' }
      ]
    });
    const archive = new OoxmlPackage(result.document);
    const decode = (part: string): string => new TextDecoder().decode(archive.part(part));
    const summary = decode('xl/worksheets/sheet1.xml');
    expect(summary).toContain('Report!A1+SUM(Report!A1:A2)');
    // The string literal keeps its text; the case variant and the quoted
    // reference follow the rename; the 3D reference renames one end.
    expect(summary).toContain(`IF(Report!A1="Data!",Report!A1,Report!A1)`);
    expect(summary).toContain('SUM(Report:Summary!A1)');
    const workbook = decode('xl/workbook.xml');
    expect(workbook).toContain('<definedName name="Total">Report!$A$1</definedName>');
    expect(workbook).toContain(
      '<definedName name="Scoped" localSheetId="0">Report!$A$2</definedName>'
    );
    expect(workbook).toContain(
      '<definedName name="Later" localSheetId="1">Summary!$A$1</definedName>'
    );
    expect(archive.has('xl/calcChain.xml')).toBe(true);
    expect(engine.inspect(result.document).metadata).toMatchObject({
      statistics: { sheets: 2 }
    });
  });

  test('renames a worksheet in a workbook with charts, tables, pivot caches and external links', () => {
    const engine = new XlsxFormatEngine();
    const source = structuredWorkbook();
    // Rename capability is per sheet and independent from delete: no blocker is
    // reported, while the workbook-level reason stays about delete and duplicate.
    const inspected = engine.inspect(source).metadata;
    expect(inspected).toMatchObject({
      sheetRenameEditable: true,
      sheetStructureEditable: false,
      sheets: [
        { sheetId: 's5', name: 'Data' },
        { sheetId: 's6', name: 'Summary' }
      ]
    });
    expect(String(inspected.sheetStructureReason)).toContain('删除');
    const inspectedSheets = inspected.sheets as Array<Record<string, unknown>>;
    expect(inspectedSheets[0]!.renameBlocked).toBeUndefined();

    const result = engine.apply(source, [{ type: 'renameSheet', sheetId: 's5', name: 'Report' }]);
    const archive = new OoxmlPackage(result.document);
    const decode = (part: string): string => new TextDecoder().decode(archive.part(part));

    // Worksheet formulas: local references follow the rename; references into
    // another workbook — including that workbook's own Data sheet — stay
    // verbatim, and the unrelated OtherData suffix is never touched.
    const summary = decode('xl/worksheets/sheet1.xml');
    expect(summary).toContain('Report!A9+[1]Data!A1+[1]OtherData!A1+[Book2.xlsx]Data!A1');
    expect(summary).toContain('Report!A9+OtherData!A9+SUM(Report!B2:B3)');
    // Internal hyperlink locations follow; same-sheet bookmarks stay.
    expect(summary).toContain('location="Report!B2"');
    expect(summary).toContain('location="Summary!A1"');
    // Sparkline formulas follow through their extension namespace.
    expect(summary).toContain('<xm:f>Report!B2:B10</xm:f>');
    expect(summary).toContain('<xm:f>Summary!B2:B10</xm:f>');

    // Chart part: title, series and category references follow; an external
    // workbook reference stays verbatim.
    const chart = decode('xl/charts/chart1.xml');
    expect(chart).toContain('<c:f>Report!$A$1</c:f>');
    expect(chart).toContain('<c:f>Summary!$B$1</c:f>');
    expect(chart).toContain('<c:f>Summary!$A$2:$A$5</c:f>');
    expect(chart).toContain('<c:f>Report!$B$2:$B$5</c:f>');
    expect(chart).toContain('<c:f>[1]Data!$B$1</c:f>');

    // Table part: only the explicit reference follows; the structured
    // reference and the table identity (name, displayName, range) stay.
    const table = decode('xl/tables/table1.xml');
    expect(table).toContain('Table1[[#This Row],[项目]]*2+SUM(Report!B2:B3)');
    expect(table).toContain('name="Table1" displayName="Table1" ref="E2:F5"');

    // Pivot cache: the worksheet source follows the rename, cache stays.
    expect(decode('xl/pivotCache/pivotCacheDefinition1.xml')).toContain('sheet="Report"');

    // Defined names: the local one follows, the external one stays verbatim.
    const workbook = decode('xl/workbook.xml');
    expect(workbook).toContain('<definedName name="ExternalTotal">[1]Data!$A$1</definedName>');
    expect(workbook).toContain('<definedName name="NamedTotal">Report!$A$1</definedName>');

    // The external link part (another workbook's own sheets), the pivot
    // records, the drawing and every part of the package survive unchanged.
    const before = new OoxmlPackage(source);
    for (const part of [
      'xl/externalLinks/externalLink1.xml',
      'xl/externalLinks/_rels/externalLink1.xml.rels',
      'xl/pivotCache/pivotCacheRecords1.xml',
      'xl/drawings/drawing1.xml',
      'xl/drawings/_rels/drawing1.xml.rels',
      'xl/worksheets/_rels/sheet1.xml.rels'
    ]) {
      expect(archive.part(part)).toEqual(before.part(part));
    }
    expect(archive.names()).toEqual(before.names());

    // Delete still needs those objects' lifecycle and keeps saying so.
    expect(() => engine.apply(result.document, [{ type: 'deleteSheet', sheetId: 's5' }])).toThrow(
      /charts/
    );
  });

  test('preserves external pivot sources when a same-named local sheet is renamed', () => {
    const engine = new XlsxFormatEngine();
    const original = new OoxmlPackage(structuredWorkbook());
    const part = 'xl/pivotCache/pivotCacheDefinition1.xml';
    const externalPart = 'xl/pivotCache/externalCache.xml';
    const externalCache = bytes(
      new TextDecoder()
        .decode(original.part(part))
        .replace(
          '<worksheetSource ref="A1:B3" sheet="Data"/>',
          '<worksheetSource ref="A1:B3" sheet="Data" r:id="rIdExternal"/>'
        )
    );
    const source = original.replaceParts({
      'xl/_rels/workbook.xml.rels': bytes(
        new TextDecoder()
          .decode(original.part('xl/_rels/workbook.xml.rels'))
          .replace(
            '</Relationships>',
            `<Relationship Id="rIdExternalCache" Type="${REL}/pivotCacheDefinition" Target="pivotCache/externalCache.xml"/></Relationships>`
          )
      ),
      [externalPart]: externalCache,
      'xl/pivotCache/_rels/externalCache.xml.rels': bytes(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rIdExternal" Type="${REL}/externalLinkPath" Target="file:///Other.xlsx" TargetMode="External"/></Relationships>`
      )
    });
    const result = engine.apply(source, [{ type: 'renameSheet', sheetId: 's5', name: 'Report' }]);
    const archive = new OoxmlPackage(result.document);
    expect(archive.part(externalPart)).toEqual(externalCache);
    expect(new TextDecoder().decode(archive.part(part))).toContain('sheet="Report"');
    expect(archive.part('xl/pivotCache/_rels/externalCache.xml.rels')).toEqual(
      new OoxmlPackage(source).part('xl/pivotCache/_rels/externalCache.xml.rels')
    );
  });

  test.each(['renameSheet', 'deleteSheet'] as const)(
    '%s rewrites nested x14 validation formulas without changing containers or strings',
    (type) => {
      const engine = new XlsxFormatEngine();
      const original = new OoxmlPackage(referencedWorkbook());
      const part = 'xl/worksheets/sheet1.xml';
      const source = original.replaceParts({
        [part]: bytes(
          new TextDecoder().decode(original.part(part)).replace(
            '</worksheet>',
            '<extLst><ext uri="validation" xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main" xmlns:xm="http://schemas.microsoft.com/office/excel/2006/main">' +
              '<x14:dataValidations count="1"><x14:dataValidation type="custom">' +
              '<x14:formula1><xm:f>Data!$A$1</xm:f></x14:formula1>' +
              '<x14:formula2><xm:f>IF(Summary!A1="Data!A1",Data!A2,0)</xm:f></x14:formula2>' +
              '<xm:sqref>B1</xm:sqref></x14:dataValidation></x14:dataValidations>' +
              '</ext></extLst></worksheet>'
          )
        )
      });
      const result = engine.apply(source, [
        type === 'renameSheet'
          ? { type, sheetId: 's5', name: 'Report' }
          : { type, sheetId: 's5' }
      ]);
      const xml = new TextDecoder().decode(new OoxmlPackage(result.document).part(part));
      const prefix = type === 'renameSheet' ? 'Report!' : '#REF!';
      expect(xml).toContain(`<x14:formula1><xm:f>${prefix}$A$1</xm:f></x14:formula1>`);
      expect(xml).toContain(
        `<x14:formula2><xm:f>IF(Summary!A1="Data!A1",${prefix}A2,0)</xm:f></x14:formula2>`
      );
      expect(xml).toContain('<xm:sqref>B1</xm:sqref>');
    }
  );

  test.each(['renameSheet', 'deleteSheet'] as const)(
    '%s accepts an x14 conditional-formatting formula wrapped in xm:f',
    (type) => {
      // Extended conditional formatting puts its formula in an `x14:formula`.
      // Some producers wrap the text in an `xm:f` leaf; that container must be
      // exempted like the x14 validation ones, or the whole edit fails with
      // "Worksheet formula has unsupported content" and the user cannot rename
      // the sheet at all.
      const engine = new XlsxFormatEngine();
      const original = new OoxmlPackage(referencedWorkbook());
      const part = 'xl/worksheets/sheet1.xml';
      const source = original.replaceParts({
        [part]: bytes(
          new TextDecoder()
            .decode(original.part(part))
            .replace(
              '</worksheet>',
              '<extLst><ext uri="{78C0D931-6437-407d-A8EE-F0AAD7539E65}" ' +
                'xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main" ' +
                'xmlns:xm="http://schemas.microsoft.com/office/excel/2006/main">' +
                '<x14:conditionalFormattings><x14:conditionalFormatting>' +
                '<x14:cfRule type="expression" priority="1" id="{AAAA}">' +
                '<x14:formula><xm:f>Data!$A$1&gt;0</xm:f></x14:formula>' +
                '</x14:cfRule><xm:sqref>B1</xm:sqref></x14:conditionalFormatting>' +
                '</x14:conditionalFormattings></ext></extLst></worksheet>'
            )
        )
      });
      const result = engine.apply(source, [
        type === 'renameSheet' ? { type, sheetId: 's5', name: 'Report' } : { type, sheetId: 's5' }
      ]);
      const xml = new TextDecoder().decode(new OoxmlPackage(result.document).part(part));
      const prefix = type === 'renameSheet' ? 'Report!' : '#REF!';
      expect(xml).toContain(`<x14:formula><xm:f>${prefix}$A$1&gt;0</xm:f></x14:formula>`);
      expect(xml).toContain('<xm:sqref>B1</xm:sqref>');
    }
  );

  test('reports per-sheet rename blockers only for protected workbooks', () => {
    const engine = new XlsxFormatEngine();
    const source = new OoxmlPackage(structuredWorkbook()).replaceParts({
      'xl/workbook.xml': bytes(
        new TextDecoder()
          .decode(new OoxmlPackage(structuredWorkbook()).part('xl/workbook.xml'))
          .replace('<sheets>', '<workbookProtection lockStructure="1"/><sheets>')
      )
    });
    const inspected = engine.inspect(source).metadata;
    expect(inspected).toMatchObject({
      sheetRenameEditable: false,
      sheetStructureEditable: false,
      sheetStructureConstraint: 'protected_workbook'
    });
    const inspectedSheets = inspected.sheets as Array<Record<string, unknown>>;
    for (const sheet of inspectedSheets) {
      expect(sheet.renameBlocked).toBe(true);
      expect(String(sheet.renameReason)).toContain('保护');
    }
    expect(() =>
      engine.apply(source, [{ type: 'renameSheet', sheetId: 's5', name: 'Report' }])
    ).toThrow(/protected/);
  });

  test('rejects a rename atomically when a chart formula cannot be rewritten', () => {
    const engine = new XlsxFormatEngine();
    const broken = new OoxmlPackage(structuredWorkbook()).replaceParts({
      'xl/charts/chart1.xml': bytes(
        '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart><c:plotArea><c:barChart><c:ser><c:tx><c:strRef><c:f><b>child</b></c:f></c:strRef></c:tx></c:ser></c:barChart></c:plotArea></c:chart></c:chartSpace>'
      )
    });
    // The full replacement plan is built before anything is written, so the
    // refusal leaves the input package untouched.
    expect(() =>
      engine.apply(broken, [{ type: 'renameSheet', sheetId: 's5', name: 'Report' }])
    ).toThrow(/unsupported content/);
    expect(engine.inspect(broken).metadata).toMatchObject({
      sheets: [
        { sheetId: 's5', name: 'Data' },
        { sheetId: 's6', name: 'Summary' }
      ]
    });
  });

  test('deleting a referenced worksheet rewrites dependents to #REF! and drops the calc chain', () => {
    const engine = new XlsxFormatEngine();
    const source = referencedWorkbook();
    const result = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's5' }]);
    expect(result.metadata).toMatchObject({
      sheetStructureEditable: true,
      sheets: [{ sheetId: 's6', name: 'Summary' }]
    });
    const archive = new OoxmlPackage(result.document);
    const decode = (part: string): string => new TextDecoder().decode(archive.part(part));
    const summary = decode('xl/worksheets/sheet1.xml');
    expect(summary).toContain('#REF!A1+SUM(#REF!A1:A2)');
    expect(summary).toContain(`IF(#REF!A1="Data!",#REF!A1,#REF!A1)`);
    // The 3D span loses its start end and shrinks to the surviving sheet.
    expect(summary).toContain('SUM(Summary:Summary!A1)');
    const workbook = decode('xl/workbook.xml');
    expect(workbook).toContain('<definedName name="Total">#REF!$A$1</definedName>');
    expect(workbook).toContain(
      '<definedName name="Later" localSheetId="0">Summary!$A$1</definedName>'
    );
    expect(workbook).not.toContain('Scoped');
    expect(workbook).toContain('fullCalcOnLoad="1"');
    expect(archive.has('xl/calcChain.xml')).toBe(false);
    expect(archive.has('xl/worksheets/sheet9.xml')).toBe(false);
    expect(engine.inspect(result.document).metadata).toMatchObject({
      statistics: { sheets: 1 }
    });
  });

  test('deleting a worksheet drops the calc chain part, relationship and content type', () => {
    const engine = new XlsxFormatEngine();
    // A real Excel calc chain is registered three times: the part itself, a
    // workbook relationship and a content-type override. Dropping only some of
    // them leaves a dangling target that Excel reports as needing repair.
    const archive = new OoxmlPackage(referencedWorkbook());
    const relations = new TextDecoder().decode(archive.part('xl/_rels/workbook.xml.rels'));
    const contentTypes = new TextDecoder().decode(archive.part('[Content_Types].xml'));
    const source = archive.replaceParts({
      'xl/_rels/workbook.xml.rels': bytes(
        relations.replace(
          '</Relationships>',
          `<Relationship Id="rId20" Type="${REL}/calculationChain" Target="calcChain.xml"/></Relationships>`
        )
      ),
      '[Content_Types].xml': bytes(
        contentTypes.replace(
          '</Types>',
          '<Override PartName="/xl/calcChain.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.calcChain+xml"/></Types>'
        )
      )
    });
    expect(engine.inspect(source).metadata).toMatchObject({ sheetStructureEditable: true });

    const result = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's5' }]);
    const updated = new OoxmlPackage(result.document);
    expect(updated.has('xl/calcChain.xml')).toBe(false);
    const updatedRelations = new TextDecoder().decode(updated.part('xl/_rels/workbook.xml.rels'));
    expect(updatedRelations).not.toContain('calcChain');
    expect(updatedRelations).not.toContain('rId20');
    expect(updatedRelations).not.toContain('rId8');
    expect(new TextDecoder().decode(updated.part('[Content_Types].xml'))).not.toContain(
      '/xl/calcChain.xml'
    );
    // No workbook relationship may survive pointing at a part that is gone.
    const root = parseXml(updated.part('xl/_rels/workbook.xml.rels'));
    const targets = directChildren(root, PACKAGE_REL, 'Relationship').map(
      (item) => attr(item, 'Target') ?? ''
    );
    expect(targets.length).toBeGreaterThan(0);
    for (const target of targets)
      expect(updated.has(target.startsWith('/') ? target.slice(1) : `xl/${target}`)).toBe(true);
    // The surviving sheet recalculates instead of trusting the dropped chain.
    expect(new TextDecoder().decode(updated.part('xl/workbook.xml'))).toContain(
      'fullCalcOnLoad="1"'
    );
    expect(engine.inspect(result.document).metadata).toMatchObject({
      sheetStructureEditable: true,
      statistics: { sheets: 1 }
    });
  });

  test('rejects duplicate, invalid and reference-bearing structure edits', () => {
    const engine = new XlsxFormatEngine();
    const original = fixture(blank);
    expect(() => engine.apply(original, [{ type: 'addSheet', name: 'data' }])).toThrow(
      /already exists/
    );
    expect(() => engine.apply(original, [{ type: 'addSheet', name: 'Bad/Name' }])).toThrow(
      /invalid/
    );
    expect(() =>
      engine.apply(original, [{ type: 'renameSheet', sheetId: 's99', name: 'Other' }])
    ).toThrow(/not found/);
    expect(
      engine.apply(original, [{ type: 'renameSheet', sheetId: 's5', name: 'Data' }]).document
    ).toBe(original);
    expect(
      engine.apply(original, [{ type: 'renameSheet', sheetId: 's5', name: 'DATA' }]).metadata
    ).toMatchObject({ sheets: [{ name: 'DATA' }] });
    expect(engine.apply(fixture(), [{ type: 'addSheet', name: 'Other' }]).metadata).toMatchObject({
      statistics: { sheets: 2 }
    });
    const charted = new OoxmlPackage(fixture()).replaceParts({
      'xl/charts/chart1.xml': bytes(
        '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"/>'
      )
    });
    // A rename follows the chart's formulas, so the chart no longer locks it;
    // deleting a chart-bearing sheet still needs the object lifecycle.
    expect(
      engine.apply(charted, [{ type: 'renameSheet', sheetId: 's5', name: 'Other' }]).metadata
    ).toMatchObject({ sheets: [{ name: 'Other' }] });
    expect(() => engine.apply(charted, [{ type: 'deleteSheet', sheetId: 's5' }])).toThrow(/charts/);
    const protectedBook = fixture(
      `<worksheet xmlns="${SHEET}"><sheetProtection sheet="1"/><sheetData/></worksheet>`
    );
    expect(() =>
      engine.apply(protectedBook, [{ type: 'renameSheet', sheetId: 's5', name: 'Other' }])
    ).toThrow(/protected/);
    expect(() => engine.apply(original, [{ type: 'deleteSheet', sheetId: 's5' }])).toThrow(
      /visible worksheet/
    );
    const withHidden = new OoxmlPackage(
      engine.apply(original, [{ type: 'addSheet', name: 'Hidden' }]).document
    );
    const hiddenBook = new TextDecoder()
      .decode(withHidden.part('xl/workbook.xml'))
      .replace('name="Hidden" sheetId="6"', 'name="Hidden" sheetId="6" state="hidden"');
    expect(() =>
      engine.apply(withHidden.replace('xl/workbook.xml', bytes(hiddenBook)), [
        { type: 'deleteSheet', sheetId: 's5' }
      ])
    ).toThrow(/visible worksheet/);
    expect(() => engine.apply(original, [{ type: 'deleteSheet', sheetId: 's99' }])).toThrow(
      /not found/
    );
    expect(() => engine.apply(fixture(), [{ type: 'deleteSheet', sheetId: 's5' }])).toThrow(
      /visible worksheet/
    );
    const related = new OoxmlPackage(
      engine.apply(original, [{ type: 'addSheet', name: 'Related' }]).document
    ).replaceParts({
      'xl/worksheets/_rels/sheet1.xml.rels': bytes(`<Relationships xmlns="${PACKAGE_REL}"/>`)
    });
    expect(() => engine.apply(related, [{ type: 'deleteSheet', sheetId: 's6' }])).toThrow(
      /related parts/
    );
    const sharedPart = new OoxmlPackage(
      engine.apply(original, [{ type: 'addSheet', name: 'Shared' }]).document
    ).replace(
      'xl/workbook.xml',
      bytes(
        `<workbook xmlns="${SHEET}" xmlns:r="${REL}"><sheets><sheet name="Data" sheetId="5" r:id="rId8"/><sheet name="Shared" sheetId="6" r:id="rId8"/></sheets></workbook>`
      )
    );
    expect(() => engine.apply(sharedPart, [{ type: 'deleteSheet', sheetId: 's6' }])).toThrow(
      /shared/
    );
  });

  test('reorders worksheet tabs and keeps the active tab on the same sheet', () => {
    const engine = new XlsxFormatEngine();
    const added = engine.apply(fixture(blank), [
      { type: 'addSheet', name: 'Middle' },
      { type: 'addSheet', name: 'Last' }
    ]);
    const archive = new OoxmlPackage(added.document);
    const workbook = new TextDecoder().decode(archive.part('xl/workbook.xml'));
    const withView = archive.replace(
      'xl/workbook.xml',
      bytes(
        workbook.replace(
          '<sheets>',
          '<bookViews><workbookView activeTab="0" firstSheet="0"/></bookViews><sheets>'
        )
      )
    );
    const moved = engine.apply(withView, [{ type: 'moveSheet', sheetId: 's5', toIndex: 2 }]);
    expect(moved.metadata).toMatchObject({
      sheets: [
        { sheetId: 's6', name: 'Middle' },
        { sheetId: 's7', name: 'Last' },
        { sheetId: 's5', name: 'Data' }
      ]
    });
    const updated = new OoxmlPackage(moved.document);
    const updatedBook = new TextDecoder().decode(updated.part('xl/workbook.xml'));
    // Data was the active tab and is now third, so the view follows the sheet.
    expect(updatedBook).toContain('activeTab="2" firstSheet="2"');
    // Only the <sheet> order changed: worksheet parts stay byte-for-byte.
    expect(updated.part('xl/worksheets/sheet9.xml')).toEqual(
      archive.part('xl/worksheets/sheet9.xml')
    );
    expect([...updated.part('custom/unknown.bin')]).toEqual([7, 8, 9]);
  });

  test('moves a worksheet forward and rejects invalid positions', () => {
    const engine = new XlsxFormatEngine();
    const added = engine.apply(fixture(blank), [
      { type: 'addSheet', name: 'Middle' },
      { type: 'addSheet', name: 'Last' }
    ]);
    const moved = engine.apply(added.document, [{ type: 'moveSheet', sheetId: 's7', toIndex: 0 }]);
    expect(moved.metadata).toMatchObject({
      sheets: [{ name: 'Last' }, { name: 'Data' }, { name: 'Middle' }]
    });
    // Moving onto the current position is a no-op and keeps the package bytes.
    expect(
      engine.apply(added.document, [{ type: 'moveSheet', sheetId: 's6', toIndex: 1 }]).document
    ).toBe(added.document);
    expect(() =>
      engine.apply(added.document, [{ type: 'moveSheet', sheetId: 's99', toIndex: 0 }])
    ).toThrow(/not found/);
    expect(() =>
      engine.apply(added.document, [{ type: 'moveSheet', sheetId: 's5', toIndex: 3 }])
    ).toThrow(/out of range/);
    expect(() =>
      engine.apply(added.document, [{ type: 'moveSheet', sheetId: 's5', toIndex: -1 }])
    ).toThrow(/position is invalid/);
    expect(() =>
      engine.apply(added.document, [{ type: 'moveSheet', sheetId: 's5', toIndex: 1.5 }])
    ).toThrow(/position is invalid/);
    expect(() =>
      engine.apply(added.document, [
        { type: 'moveSheet', sheetId: 's5', toIndex: 1, extra: true } as never
      ])
    ).toThrow(/position is invalid/);
  });

  test('moves a worksheet in a formula workbook but refuses a protected one', () => {
    const engine = new XlsxFormatEngine();
    // fixture() carries a formula, which blocks rename/delete but not reordering.
    const added = engine.apply(fixture(), [{ type: 'addSheet', name: 'Notes' }]);
    expect(added.metadata).toMatchObject({
      sheets: [
        { sheetId: 's5', name: 'Data' },
        { sheetId: 's6', name: 'Notes' }
      ]
    });
    expect(
      engine.apply(added.document, [{ type: 'moveSheet', sheetId: 's5', toIndex: 1 }]).metadata
    ).toMatchObject({
      sheets: [
        { sheetId: 's6', name: 'Notes' },
        { sheetId: 's5', name: 'Data' }
      ]
    });
    const protectedBook = fixture(
      `<worksheet xmlns="${SHEET}"><sheetProtection sheet="1"/><sheetData/></worksheet>`
    );
    expect(() =>
      engine.apply(protectedBook, [{ type: 'moveSheet', sheetId: 's5', toIndex: 0 }])
    ).toThrow(/protected/);
  });

  test('turns a theme range into a table and still accepts a later value', () => {
    const engine = new XlsxFormatEngine();
    const partText = (content: Uint8Array, part: string) =>
      new TextDecoder().decode(new OoxmlPackage(content).part(part));
    const created = engine.create('汇总', 'briefing').document;
    const filled = engine.apply(created, [
      {
        type: 'setRangeValues',
        sheetId: 's1',
        range: 'A1:B3',
        values: [
          ['项目', '金额'],
          ['收入', 12],
          ['成本', 5]
        ]
      }
    ]).document;
    const tabledResult = engine.apply(filled, [
      { type: 'setTable', sheetId: 's1', range: 'A1:B3', name: '汇总表' }
    ]);
    const tabled = tabledResult.document;
    expect(tabledResult.metadata).toMatchObject({
      editable: true,
      sheets: [{ tables: [{ name: '汇总表', ref: 'A1:B3', style: 'ThemeTable' }] }]
    });
    expect(JSON.parse(draftTemplateManifest('xlsx', tabledResult.metadata))).toMatchObject({
      sheets: [{ tables: [{ name: '汇总表', ref: 'A1:B3', style: 'ThemeTable' }] }]
    });
    const table = partText(tabled, 'xl/tables/table1.xml');
    expect(table).toContain('displayName="汇总表"');
    expect(table).toContain('name="项目"');
    expect(table).toContain('name="金额"');
    expect(table).toContain('name="ThemeTable"');
    expect(partText(tabled, 'xl/worksheets/sheet1.xml')).toContain('rIdTable1');
    const edited = engine.apply(tabled, [
      { type: 'setTableCell', sheetId: 's1', cell: 'B2', number: 20 }
    ]).document;
    expect(partText(edited, 'xl/tables/table1.xml')).toContain('name="ThemeTable"');
    expect(() =>
      engine.apply(edited, [{ type: 'setTable', sheetId: 's1', range: 'A1:B3', name: '另一张' }])
    ).toThrow(/已经有表格/);
    expect(() =>
      engine.apply(created, [
        { type: 'setTable', sheetId: 's1', range: 'A1:B2', styleName: '没有这种样式' }
      ])
    ).toThrow(/不在这份工作簿里/);
  });

  test('refuses a table and a merge in the same cells, in either order', () => {
    // Excel cannot hold a merge inside a table: it strips the table on open.
    // Reject both creation orders instead of writing a package it will repair.
    const engine = new XlsxFormatEngine();
    const created = engine.create('数据', 'blank').document;
    const mergeFirst = engine.apply(created, [
      { type: 'mergeCells', sheetId: 's1', range: 'A2:B2' }
    ]).document;
    expect(() =>
      engine.apply(mergeFirst, [
        { type: 'setTable', sheetId: 's1', range: 'A1:C5', name: 'TableProbe' }
      ])
    ).toThrow(/合并单元格/);

    const tableFirst = engine.apply(created, [
      { type: 'setTable', sheetId: 's1', range: 'A1:C5', name: 'TableProbe' }
    ]).document;
    // A workbook that already carries a table only accepts table/chart edits, so
    // a later merge is refused by that broader gate (see the merge-over-table
    // guard in patchMergeCells for the same rule once that gate allows it).
    expect(() =>
      engine.apply(tableFirst, [{ type: 'mergeCells', sheetId: 's1', range: 'B2:C2' }])
    ).toThrow(/structured content/);
    // Unmerging is never blocked: it only removes merges.
    expect(
      engine.apply(mergeFirst, [{ type: 'unmergeCells', sheetId: 's1', range: 'A2:B2' }]).metadata
    ).toMatchObject({ sheets: [{ mergedCells: [] }] });
  });

  test.each(['column', 'bar', 'line', 'pie'])(
    'exposes a persisted %s chart preview for E11:F14',
    (chartType) => {
      const engine = new XlsxFormatEngine();
      const filled = engine.apply(engine.create('图表', 'briefing').document, [
        {
          type: 'setRangeValues',
          sheetId: 's1',
          range: 'E11:F14',
          values: [
            ['项目', '数量'],
            ['苹果', 10],
            ['香蕉', 20],
            ['橙子', 15]
          ]
        }
      ]).document;
      const saved = engine.apply(filled, [
        { type: 'insertChart', sheetId: 's1', range: 'E11:F14', chartType }
      ]);
      const preview = (metadata: Record<string, unknown>) =>
        (
          metadata.sheets as Array<{ charts: Array<{ svg: string; row: number; column: number }> }>
        )[0]!.charts[0]!;
      const chart = preview(saved.metadata);
      expect(chart).toMatchObject({ row: 11, column: 7 });
      expect(chart.svg).toContain('<svg');
      if (chartType !== 'pie') expect(chart.svg).toContain('苹果');
      expect(chart.svg).toMatch(/<(rect|path|polyline) /);
      expect(preview(engine.inspect(saved.document).metadata)).toEqual(chart);
    }
  );

  test('merges and unmerges cells in a chart workbook without changing chart parts', () => {
    const engine = new XlsxFormatEngine();
    const filled = engine.apply(engine.create('Chart').document, [
      {
        type: 'setRangeValues',
        sheetId: 's1',
        range: 'A2:B3',
        values: [
          ['Item', 'Count'],
          ['A', 10]
        ]
      }
    ]);
    const charted = engine.apply(filled.document, [
      { type: 'insertChart', sheetId: 's1', range: 'A2:B3', chartType: 'column' }
    ]);
    const hidden = engine.apply(charted.document, [
      { type: 'setRowHidden', sheetId: 's1', row: '2', hidden: true }
    ]);
    expect(hidden.metadata).toMatchObject({ sheets: [{ hiddenRows: [2] }] });
    const merged = engine.apply(charted.document, [
      { type: 'mergeCells', sheetId: 's1', range: 'D10:E10' }
    ]);
    expect(merged.metadata).toMatchObject({ sheets: [{ mergedCells: ['D10:E10'] }] });
    const unmerged = engine.apply(merged.document, [
      { type: 'unmergeCells', sheetId: 's1', range: 'D10:E10' }
    ]);
    expect(unmerged.metadata).toMatchObject({ sheets: [{ mergedCells: [] }] });
    const original = new OoxmlPackage(charted.document);
    for (const part of [
      'xl/tables/table1.xml',
      'xl/pivotTables/pivotTable1.xml',
      'xl/externalLinks/externalLink1.xml',
      'xl/calcChain.xml'
    ]) {
      const constrained = original.replaceParts({ [part]: bytes('<constraint/>') });
      for (const type of ['mergeCells', 'unmergeCells']) {
        expect(() =>
          engine.apply(constrained, [{ type, sheetId: 's1', range: 'D10:E10' }])
        ).toThrow(/protected or structured content/);
      }
    }
    for (const result of [merged, unmerged]) {
      const archive = new OoxmlPackage(result.document);
      expect(archive.names()).toEqual(original.names());
      for (const name of original.names()) {
        if (name !== 'xl/worksheets/sheet1.xml')
          expect(archive.part(name)).toEqual(original.part(name));
      }
    }
  });

  test('enables, reapplies and removes filters while preserving chart parts and drawings', () => {
    const engine = new XlsxFormatEngine();
    const filled = engine.apply(engine.create('Chart').document, [
      {
        type: 'setRangeValues',
        sheetId: 's1',
        range: 'C5:D8',
        values: [
          ['Status', 'Count'],
          ['Ready', 2],
          ['Pending', 1],
          ['Ready', 3]
        ]
      }
    ]);
    const charted = engine.apply(filled.document, [
      { type: 'insertChart', sheetId: 's1', range: 'C5:D8', chartType: 'column' }
    ]);
    const original = new OoxmlPackage(charted.document);
    let content = charted.document;
    for (const enabled of [true, true, false]) {
      const saved = engine.apply(content, [
        { type: 'setAutoFilter', sheetId: 's1', range: 'C5:C8', enabled }
      ]);
      const archive = new OoxmlPackage(saved.document);
      expect(archive.names()).toEqual(original.names());
      for (const name of original.names()) {
        if (name !== 'xl/worksheets/sheet1.xml' && name !== 'xl/workbook.xml')
          expect(archive.part(name)).toEqual(original.part(name));
      }
      expect(engine.inspect(saved.document).metadata).toMatchObject({
        sheets: [enabled ? { autoFilter: 'C5:C8' } : { sheetId: 's1' }]
      });
      if (!enabled)
        expect(new TextDecoder().decode(archive.part('xl/worksheets/sheet1.xml'))).not.toContain(
          'autoFilter'
        );
      content = saved.document;
    }
    for (const part of [
      'xl/tables/table1.xml',
      'xl/pivotTables/pivotTable1.xml',
      'xl/externalLinks/externalLink1.xml',
      'xl/calcChain.xml'
    ]) {
      const constrained = original.replaceParts({ [part]: bytes('<constraint/>') });
      expect(() =>
        engine.apply(constrained, [
          { type: 'setAutoFilter', sheetId: 's1', range: 'C5:C8', enabled: true }
        ])
      ).toThrow(/protected or structured content/);
    }
  });

  test('moves only the requested chart and persists offsets without changing chart data', () => {
    const engine = new XlsxFormatEngine();
    const filled = engine.apply(engine.create('图表', 'briefing').document, [
      {
        type: 'setRangeValues',
        sheetId: 's1',
        range: 'E11:F14',
        values: [
          ['项目', '数量'],
          ['苹果', 10],
          ['香蕉', 20],
          ['橙子', 15]
        ]
      }
    ]).document;
    const original = engine.apply(filled, [
      { type: 'insertChart', sheetId: 's1', range: 'E11:F14' },
      { type: 'insertChart', sheetId: 's1', range: 'E11:F14', chartType: 'bar' }
    ]);
    const charts = (metadata: Record<string, unknown>) =>
      (
        metadata.sheets as Array<{
          charts: Array<{
            chartId: string;
            row: number;
            column: number;
            offsetX: number;
            offsetY: number;
          }>;
        }>
      )[0]!.charts;
    const chartId = charts(original.metadata)[0]!.chartId;
    const command = { type: 'moveChart', sheetId: 's1', chartId, deltaX: 100.25, deltaY: 45.5 };
    const moved = engine.apply(original.document, [command]);
    expect(charts(moved.metadata)[0]).not.toEqual(charts(original.metadata)[0]);
    expect(charts(moved.metadata)[1]).toEqual(charts(original.metadata)[1]);
    expect(charts(engine.inspect(moved.document).metadata)).toEqual(charts(moved.metadata));
    const before = new OoxmlPackage(original.document),
      after = new OoxmlPackage(moved.document);
    expect(after.names()).toEqual(before.names());
    for (const name of before.names().filter((name) => !name.startsWith('xl/drawings/drawing')))
      expect(after.part(name)).toEqual(before.part(name));
    const restored = engine.apply(moved.document, [{ ...command, deltaX: -100.25, deltaY: -45.5 }]);
    expect(charts(restored.metadata)).toEqual(charts(original.metadata));
    const deleted = engine.apply(original.document, [
      { type: 'deleteChart', sheetId: 's1', chartId }
    ]);
    expect(charts(deleted.metadata)).toEqual([charts(original.metadata)[1]]);
    expect(charts(engine.inspect(deleted.document).metadata)).toEqual(charts(deleted.metadata));
    const remainingId = charts(deleted.metadata)[0]!.chartId;
    const empty = engine.apply(deleted.document, [
      { type: 'deleteChart', sheetId: 's1', chartId: remainingId }
    ]);
    expect((empty.metadata.sheets as Array<{ charts?: unknown }>)[0]!.charts).toBeUndefined();
    expect(() =>
      engine.apply(deleted.document, [{ type: 'deleteChart', sheetId: 's1', chartId }])
    ).toThrow();
    expect(() =>
      engine.apply(original.document, [{ type: 'deleteChart', sheetId: 's99', chartId }])
    ).toThrow();
    expect(() =>
      engine.apply(original.document, [{ type: 'deleteChart', sheetId: 's1', chartId, deltaX: 1 }])
    ).toThrow();
    const deletedArchive = new OoxmlPackage(deleted.document);
    expect(deletedArchive.part('xl/worksheets/sheet1.xml')).toEqual(
      before.part('xl/worksheets/sheet1.xml')
    );
    expect(deletedArchive.part('xl/charts/chart2.xml')).toEqual(
      before.part('xl/charts/chart2.xml')
    );
    const clamped = engine.apply(original.document, [
      { ...command, deltaX: -10000, deltaY: -10000 }
    ]);
    expect(charts(clamped.metadata)[0]).toMatchObject({
      row: 1,
      column: 1,
      offsetX: 0,
      offsetY: 0
    });
    for (const invalid of [
      { ...command, chartId: 'missing' },
      { ...command, chartId: '../chart1' },
      { ...command, deltaX: NaN },
      { ...command, deltaY: Infinity },
      { ...command, deltaX: 1000001 },
      { ...command, unexpected: true },
      { ...command, sheetId: 's99' }
    ])
      expect(() => engine.apply(original.document, [invalid])).toThrow();
    const scope = { documentId: 'doc', version: 1, digest: 'abc', format: 'xlsx', sheetId: 's1' };
    expect(scopesAuthorize([scope], 'doc', 'transact', [command])).toBe(true);
    expect(scopesAuthorize([{ ...scope, sheetId: 's2' }], 'doc', 'transact', [command])).toBe(
      false
    );
    expect(scopesAuthorize([{ ...scope, range: 'E11:F14' }], 'doc', 'transact', [command])).toBe(
      false
    );
  });

  test.each(['chart', 'table'])(
    'restores column B width and adjusts row height in a workbook with a %s',
    (kind) => {
      const engine = new XlsxFormatEngine();
      const filled = engine.apply(engine.create('尺寸', 'briefing').document, [
        {
          type: 'setRangeValues',
          sheetId: 's1',
          range: 'A1:B4',
          values: [
            ['项目', '数量'],
            ['苹果', 10],
            ['香蕉', 20],
            ['橙子', 15]
          ]
        },
        { type: 'setColumnWidth', sheetId: 's1', column: 'B', width: 30 }
      ]).document;
      const structured = engine.apply(filled, [
        {
          type: kind === 'chart' ? 'insertChart' : 'setTable',
          sheetId: 's1',
          range: 'A1:B4'
        }
      ]).document;
      const reset = [
        { type: 'setColumnWidth', sheetId: 's1', column: 'B', width: 8.43 },
        { type: 'setRowHeight', sheetId: 's1', row: 4, height: 24 }
      ];
      const resized = engine.apply(structured, reset);
      expect(resized.metadata).toMatchObject({
        sheets: [{ columnWidths: { B: 8.43 }, rowHeights: { 4: 24 } }]
      });
      expect(engine.inspect(resized.document).metadata).toMatchObject({
        sheets: [{ columnWidths: { B: 8.43 } }]
      });
      const before = new OoxmlPackage(structured),
        after = new OoxmlPackage(resized.document);
      for (const name of before.names().filter((name) => name !== 'xl/worksheets/sheet1.xml'))
        expect(after.part(name)).toEqual(before.part(name));
      for (const extra of [
        'xl/pivotTables/pivotTable1.xml',
        'xl/externalLinks/externalLink1.xml'
      ]) {
        const constrained = before.replaceParts({ [extra]: bytes('<unsupported/>') });
        expect(() => engine.apply(constrained, reset)).toThrow(/protected or structured/);
      }
      const protectedSheet = before.replace(
        'xl/worksheets/sheet1.xml',
        bytes(
          new TextDecoder()
            .decode(before.part('xl/worksheets/sheet1.xml'))
            .replace('</worksheet>', '<sheetProtection sheet="1"/></worksheet>')
        )
      );
      expect(() => engine.apply(protectedSheet, reset)).toThrow(/Protected worksheet/);
    }
  );

  test('copies a worksheet beside its source with the cells intact', () => {
    const engine = new XlsxFormatEngine();
    const partText = (content: Uint8Array, part: string) =>
      new TextDecoder().decode(new OoxmlPackage(content).part(part));
    const created = engine.create('汇总', 'briefing').document;
    const filled = engine.apply(created, [
      {
        type: 'setRangeValues',
        sheetId: 's1',
        range: 'A1:B2',
        values: [
          ['项目', '金额'],
          ['收入', 12]
        ]
      }
    ]).document;
    const styled = engine.apply(filled, [
      { type: 'setCellStyle', sheetId: 's1', cell: 'A1', bold: true, fillColor: '#FFE699' }
    ]).document;

    const copied = engine.apply(styled, [{ type: 'duplicateSheet', sheetId: 's1' }]);
    const sheets = (
      copied.metadata as {
        sheets: { sheetId: string; name: string; cells: { cell: string; value: string }[] }[];
      }
    ).sheets;
    expect(sheets.map((sheet) => sheet.name)).toEqual(['数据', '数据 (2)']);
    // The copy sits right after its source, not at the end of the workbook.
    expect(sheets[1]!.sheetId).toBe('s2');
    const copyCells = sheets[1]!.cells;
    expect(copyCells.find((cell) => cell.cell === 'A1')?.value).toBe('项目');
    expect(copyCells.find((cell) => cell.cell === 'B2')?.value).toBe('12');
    // The worksheet part is byte-identical, so styles come along.
    expect(partText(copied.document, 'xl/worksheets/sheet2.xml')).toBe(
      partText(styled, 'xl/worksheets/sheet1.xml')
    );

    // An explicit name is honoured, and a taken name is refused.
    const named = engine.apply(styled, [
      { type: 'duplicateSheet', sheetId: 's1', name: '副本' }
    ]).document;
    expect(
      (engine.inspect(named).metadata as { sheets: { name: string }[] }).sheets.map(
        (sheet) => sheet.name
      )
    ).toEqual(['数据', '副本']);
    expect(() =>
      engine.apply(named, [{ type: 'duplicateSheet', sheetId: 's1', name: '副本' }])
    ).toThrow(/name already exists/);
    expect(() => engine.apply(styled, [{ type: 'duplicateSheet', sheetId: 's9' }])).toThrow(
      /Worksheet not found/
    );
  });

  test('hides and unhides a worksheet tab without touching its cells', () => {
    const engine = new XlsxFormatEngine();
    const partText = (content: Uint8Array, part: string) =>
      new TextDecoder().decode(new OoxmlPackage(content).part(part));
    const created = engine.create('汇总', 'briefing').document;
    const twoSheets = engine.apply(created, [{ type: 'addSheet', name: '明细' }]).document;
    const workbookBefore = partText(twoSheets, 'xl/workbook.xml');
    expect(workbookBefore).not.toContain('state="hidden"');

    const hidden = engine.apply(twoSheets, [
      { type: 'setSheetVisibility', sheetId: 's1', visibility: 'hidden' }
    ]);
    // The tab disappears from the sheet list but keeps its package part.
    const hiddenSheets = (hidden.metadata as { sheets: { sheetId: string; hidden?: boolean }[] })
      .sheets;
    expect(hiddenSheets.find((item) => item.sheetId === 's1')?.hidden).toBe(true);
    expect(hiddenSheets.find((item) => item.sheetId === 's2')?.hidden).toBeUndefined();
    expect(partText(hidden.document, 'xl/workbook.xml')).toContain('state="hidden"');

    const shown = engine.apply(hidden.document, [
      { type: 'setSheetVisibility', sheetId: 's1', visibility: 'visible' }
    ]);
    // Unhiding drops the attribute entirely instead of writing state="visible".
    const workbook = partText(shown.document, 'xl/workbook.xml');
    expect(workbook).not.toContain('state=');
    const shownSheets = (shown.metadata as { sheets: { sheetId: string; hidden?: boolean }[] })
      .sheets;
    expect(shownSheets.find((item) => item.sheetId === 's1')?.hidden).toBeUndefined();

    // The last visible tab cannot be hidden, and a protected workbook refuses
    // the command outright.
    expect(() =>
      engine.apply(hidden.document, [
        { type: 'setSheetVisibility', sheetId: 's2', visibility: 'hidden' }
      ])
    ).toThrow(/At least one visible worksheet must remain/);
    expect(() =>
      engine.apply(created, [{ type: 'setSheetVisibility', sheetId: 's1', visibility: 'hidden' }])
    ).toThrow(/At least one visible worksheet must remain/);
    expect(() =>
      engine.apply(created, [{ type: 'setSheetVisibility', sheetId: 's1', visibility: 'visible' }])
    ).not.toThrow();
    expect(() =>
      engine.apply(twoSheets, [{ type: 'setSheetVisibility', sheetId: 's9', visibility: 'hidden' }])
    ).toThrow(/Worksheet not found/);
  });

  test('colors a worksheet tab and clears it again', () => {
    const engine = new XlsxFormatEngine();
    const partText = (content: Uint8Array, part: string) =>
      new TextDecoder().decode(new OoxmlPackage(content).part(part));
    const created = engine.create('汇总', 'briefing').document;
    const twoSheets = engine.apply(created, [{ type: 'addSheet', name: '明细' }]).document;

    const colored = engine.apply(twoSheets, [
      { type: 'setSheetTabColor', sheetId: 's1', color: '#DE3C36' }
    ]);
    // Excel reads the color from sheetPr/tabColor, not from the workbook list.
    expect(partText(colored.document, 'xl/worksheets/sheet1.xml')).toContain(
      '<tabColor rgb="FFDE3C36"/>'
    );
    const sheets = (colored.metadata as { sheets: { sheetId: string; tabColor?: string }[] })
      .sheets;
    expect(sheets.find((sheet) => sheet.sheetId === 's1')?.tabColor).toBe('#DE3C36');
    expect(sheets.find((sheet) => sheet.sheetId === 's2')?.tabColor).toBeUndefined();
    // The cell data is untouched: coloring only adds the sheetPr/tabColor node.
    const cellsOf = (content: Uint8Array) =>
      (engine.inspect(content).metadata as { sheets: { sheetId: string; cells: unknown[] }[] })
        .sheets.find((sheet) => sheet.sheetId === 's1')?.cells;
    expect(cellsOf(colored.document)).toEqual(cellsOf(twoSheets));

    // A second color replaces the first instead of stacking two tabColor nodes.
    const recolored = engine.apply(colored.document, [
      { type: 'setSheetTabColor', sheetId: 's1', color: '#319B62' }
    ]);
    const sheetXml = partText(recolored.document, 'xl/worksheets/sheet1.xml');
    expect(sheetXml).toContain('rgb="FF319B62"');
    expect(sheetXml).not.toContain('FFDE3C36');
    expect(sheetXml.match(/<tabColor/g)).toHaveLength(1);

    // Omitting the color clears it.
    const cleared = engine.apply(recolored.document, [{ type: 'setSheetTabColor', sheetId: 's1' }]);
    expect(partText(cleared.document, 'xl/worksheets/sheet1.xml')).not.toContain('<tabColor');

    expect(() =>
      engine.apply(twoSheets, [{ type: 'setSheetTabColor', sheetId: 's1', color: 'red' }])
    ).toThrow(/tab color/i);
    expect(() =>
      engine.apply(twoSheets, [{ type: 'setSheetTabColor', sheetId: 's9', color: '#DE3C36' }])
    ).toThrow(/Worksheet not found/);
  });

  test('writes the tab color into an existing sheetPr and reports theme colors', () => {
    const engine = new XlsxFormatEngine();
    const partText = (content: Uint8Array, part: string) =>
      new TextDecoder().decode(new OoxmlPackage(content).part(part));
    const sheetsOf = (content: Uint8Array) =>
      (
        engine.inspect(content).metadata as {
          sheets: { sheetId: string; tabColor?: string; tabColored?: boolean }[];
        }
      ).sheets;

    // sheetPr with attributes and existing children: tabColor must be inserted
    // as its first child, ahead of the outlinePr that follows it.
    const withProps = fixture(
      `<worksheet xmlns="${SHEET}"><sheetPr codeName="Sheet1"><outlinePr summaryBelow="0"/></sheetPr><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>`
    );
    const colored = engine.apply(withProps, [
      { type: 'setSheetTabColor', sheetId: 's5', color: '#00A3F5' }
    ]);
    const xml = partText(colored.document, 'xl/worksheets/sheet9.xml');
    expect(xml).toContain('<sheetPr codeName="Sheet1"><tabColor rgb="FF00A3F5"/><outlinePr');
    expect(xml.match(/<tabColor/g)).toHaveLength(1);

    // A self-closing sheetPr gets opened so the tabColor can go inside.
    const selfClosing = fixture(
      `<worksheet xmlns="${SHEET}"><sheetPr codeName="Sheet1"/><sheetData/></worksheet>`
    );
    const opened = engine.apply(selfClosing, [
      { type: 'setSheetTabColor', sheetId: 's5', color: '#319B62' }
    ]);
    expect(partText(opened.document, 'xl/worksheets/sheet9.xml')).toContain(
      '<sheetPr codeName="Sheet1"><tabColor rgb="FF319B62"/></sheetPr>'
    );

    // A sheet with no sheetPr gets one inserted at the head of the child order.
    const bare = fixture(`<worksheet xmlns="${SHEET}"><sheetData/></worksheet>`);
    const inserted = engine.apply(bare, [
      { type: 'setSheetTabColor', sheetId: 's5', color: '#9A38D7' }
    ]);
    expect(partText(inserted.document, 'xl/worksheets/sheet9.xml')).toContain(
      `<worksheet xmlns="${SHEET}"><sheetPr><tabColor rgb="FF9A38D7"/></sheetPr><sheetData/></worksheet>`
    );

    // A theme-colored tab exposes no rgb value, but inspect still marks it as
    // colored so the UI can offer to clear it.
    const themed = fixture(
      `<worksheet xmlns="${SHEET}"><sheetPr><tabColor theme="4" tint="-0.2"/></sheetPr><sheetData/></worksheet>`
    );
    const themedSheet = sheetsOf(themed).find((sheet) => sheet.sheetId === 's5');
    expect(themedSheet?.tabColor).toBeUndefined();
    expect(themedSheet?.tabColored).toBe(true);
    const clearedTheme = engine.apply(themed, [{ type: 'setSheetTabColor', sheetId: 's5' }]);
    expect(partText(clearedTheme.document, 'xl/worksheets/sheet9.xml')).not.toContain('<tabColor');
  });

  test('refuses to color a tab on a protected workbook', () => {
    const engine = new XlsxFormatEngine();
    const protectedWorkbook = engine.create('汇总', 'briefing').document;
    const locked = new OoxmlPackage(protectedWorkbook).replace(
      'xl/workbook.xml',
      bytes(
        new TextDecoder()
          .decode(new OoxmlPackage(protectedWorkbook).part('xl/workbook.xml'))
          .replace(
            '</workbook>',
            '<workbookProtection lockStructure="1" workbookPassword="FF"/></workbook>'
          )
      )
    );
    expect(() =>
      engine.apply(locked, [{ type: 'setSheetTabColor', sheetId: 's1', color: '#DE3C36' }])
    ).toThrow(/protected/i);
  });

  test('hides and shows a run of rows while keeping their values and heights', () => {
    const engine = new XlsxFormatEngine();
    const created = engine.create('汇总', 'briefing').document;
    const filled = engine.apply(created, [
      {
        type: 'setRangeValues',
        sheetId: 's1',
        range: 'A1:A4',
        values: [['项目'], ['收入'], ['成本'], ['合计']]
      }
    ]).document;
    const sized = engine.apply(filled, [
      { type: 'setRowHeight', sheetId: 's1', row: 2, height: 30 }
    ]).document;

    const hidden = engine.apply(sized, [
      { type: 'setRowHidden', sheetId: 's1', row: '2:3', hidden: true }
    ]);
    expect(hidden.metadata).toMatchObject({ sheets: [{ hiddenRows: [2, 3] }] });
    // Hiding a row never strips its cells.
    expect(hidden.metadata).toMatchObject({
      sheets: [{ cells: expect.arrayContaining([expect.objectContaining({ cell: 'A2' })]) }]
    });

    const shown = engine.apply(hidden.document, [
      { type: 'setRowHidden', sheetId: 's1', row: '2:3', hidden: false }
    ]);
    expect((shown.metadata as { sheets: { hiddenRows?: number[] }[] }).sheets[0]!.hiddenRows).toBe(
      undefined
    );
    // The row height set earlier survives both toggles.
    expect(shown.metadata).toMatchObject({ sheets: [{ rowHeights: { 2: 30 } }] });

    expect(() =>
      engine.apply(created, [{ type: 'setRowHidden', sheetId: 's1', row: '3:2', hidden: true }])
    ).toThrow(/Spreadsheet row visibility/);
    expect(() =>
      engine.apply(created, [{ type: 'setRowHidden', sheetId: 's1', row: 'A2', hidden: true }])
    ).toThrow(/Spreadsheet row visibility/);
  });

  test('restyles an existing table without touching its range or columns', () => {
    const engine = new XlsxFormatEngine();
    const partText = (content: Uint8Array, part: string) =>
      new TextDecoder().decode(new OoxmlPackage(content).part(part));
    const created = engine.create('汇总', 'briefing').document;
    const filled = engine.apply(created, [
      {
        type: 'setRangeValues',
        sheetId: 's1',
        range: 'A1:B3',
        values: [
          ['项目', '金额'],
          ['收入', 12],
          ['成本', 5]
        ]
      }
    ]).document;
    const tabled = engine.apply(filled, [
      { type: 'setTable', sheetId: 's1', range: 'A1:B3', name: '汇总表' }
    ]).document;
    const restyled = engine.apply(tabled, [
      { type: 'setTableStyle', sheetId: 's1', tableName: '汇总表', styleName: 'TableStyleLight1' }
    ]);
    expect(partText(restyled.document, 'xl/tables/table1.xml')).toContain(
      'name="TableStyleLight1"'
    );
    // The range and the column titles survive a style swap.
    expect(restyled.metadata).toMatchObject({
      sheets: [{ tables: [{ name: '汇总表', ref: 'A1:B3', style: 'TableStyleLight1' }] }]
    });
    expect(partText(restyled.document, 'xl/tables/table1.xml')).toContain('name="金额"');
    // Unknown tables and styles are refused instead of writing a broken part.
    expect(() =>
      engine.apply(tabled, [
        { type: 'setTableStyle', sheetId: 's1', tableName: '不存在', styleName: 'TableStyleLight1' }
      ])
    ).toThrow(/找不到表格/);
    expect(() =>
      engine.apply(tabled, [
        { type: 'setTableStyle', sheetId: 's1', tableName: '汇总表', styleName: '没有这种样式' }
      ])
    ).toThrow(/不在这份工作簿里/);
    expect(() =>
      engine.apply(created, [
        { type: 'setTableStyle', sheetId: 's1', tableName: '汇总表', styleName: 'TableStyleLight1' }
      ])
    ).toThrow(/还没有表格/);
  });

  test.each([
    '<tableStyleInfo showRowStripes="1"/>',
    '<tableStyleInfo name="TableStyleMedium2" showRowStripes="1"></tableStyleInfo>',
    ''
  ])('restyles tables with optional or paired style markup: %s', (styleMarkup) => {
    const engine = new XlsxFormatEngine();
    const partText = (content: Uint8Array, part: string) =>
      new TextDecoder().decode(new OoxmlPackage(content).part(part));
    const created = engine.create('汇总', 'briefing').document;
    const tabled = engine.apply(created, [
      { type: 'setTable', sheetId: 's1', range: 'A1:B3', name: '汇总表' }
    ]).document;
    const archive = new OoxmlPackage(tabled);
    const tablePart = 'xl/tables/table1.xml';
    const sourceXml = partText(tabled, tablePart);
    const source = archive.replace(
      tablePart,
      bytes(sourceXml.replace(/<tableStyleInfo\b[^>]*\/>/, styleMarkup))
    );
    const saved = engine.apply(source, [
      { type: 'setTableStyle', sheetId: 's1', tableName: '汇总表', styleName: 'TableStyleLight1' }
    ]);
    const root = parseXml(new OoxmlPackage(saved.document).part(tablePart));
    const styles = directChildren(root, SHEET, 'tableStyleInfo');
    expect(styles).toHaveLength(1);
    expect(attr(styles[0]!, 'name')).toBe('TableStyleLight1');
    expect(attr(styles[0]!, 'showRowStripes')).toBe(styleMarkup ? '1' : '0');
    expect(attr(root, 'ref')).toBe('A1:B3');
    expect(directChildren(root, SHEET, 'tableColumns')).toHaveLength(1);
  });

  test('charts a range with the theme accent and keeps the cells editable', () => {
    const engine = new XlsxFormatEngine();
    const partText = (content: Uint8Array, part: string) =>
      new TextDecoder().decode(new OoxmlPackage(content).part(part));
    const created = engine.create('汇总', 'briefing').document;
    const filled = engine.apply(created, [
      {
        type: 'setRangeValues',
        sheetId: 's1',
        range: 'A1:B3',
        values: [
          ['项目', '金额'],
          ['收入', 12],
          ['成本', 5]
        ]
      }
    ]).document;
    const chartedResult = engine.apply(filled, [
      { type: 'insertChart', sheetId: 's1', range: 'A1:B3', title: '收支' }
    ]);
    const charted = chartedResult.document;
    expect(chartedResult.metadata).toMatchObject({
      editable: true,
      sheets: [
        {
          sheetId: 's1',
          editable: true,
          charts: [{ name: 'Chart 1', style: '10', title: '收支', values: "'数据'!$B$2:$B$3" }]
        }
      ]
    });
    const chart = partText(charted, 'xl/charts/chart1.xml');
    expect(chart).toContain('<c:style val="10"/>');
    expect(chart.indexOf('<c:style')).toBeLessThan(chart.indexOf('<c:chart>'));
    expect(chart).toContain('<c:spPr><a:solidFill><a:schemeClr val="lt2"/></a:solidFill>');
    expect(chart).toContain('schemeClr val="accent1"');
    expect(chart).toContain("'数据'!$B$2:$B$3");
    expect(chart).toContain('收支');
    const edited = engine.apply(charted, [
      { type: 'setTableCell', sheetId: 's1', cell: 'B2', number: 20 }
    ]).document;
    const saved = partText(edited, 'xl/charts/chart1.xml');
    expect(saved).toContain('<c:style val="10"/>');
    expect(saved).toContain('<c:v>20</c:v>');
    expect(saved).not.toContain('<c:v>12</c:v>');
    const stale = new OoxmlPackage(charted).replace(
      'xl/charts/chart1.xml',
      new TextEncoder().encode(chart.replace('<c:v>12</c:v>', '<c:v>99</c:v>'))
    );
    expect(engine.inspect(stale).metadata).toMatchObject({
      sheets: [{ charts: [{ calculationMismatch: true }] }]
    });
    expect(() =>
      engine.apply(filled, [
        { type: 'insertChart', sheetId: 's1', range: 'A1:C3', chartType: 'pie' }
      ])
    ).toThrow(/Spreadsheet chart is invalid/);
  });

  test('allows a table or chart only inside the sealed range', () => {
    const scope = {
      documentId: 'doc',
      version: 1,
      digest: 'abc',
      format: 'xlsx',
      sheetId: 's1',
      range: 'A1:C4'
    };
    expect(
      scopesAuthorize([scope], 'doc', 'transact', [
        { type: 'setTable', sheetId: 's1', range: 'A1:B3' }
      ])
    ).toBe(true);
    expect(
      scopesAuthorize([scope], 'doc', 'transact', [
        { type: 'insertChart', sheetId: 's1', range: 'A1:B3' }
      ])
    ).toBe(true);
    expect(
      scopesAuthorize([scope], 'doc', 'transact', [
        { type: 'insertChart', sheetId: 's1', range: 'A1:D3' }
      ])
    ).toBe(false);
  });
  test('stores a cell text rotation and reads it back', () => {
    const engine = new XlsxFormatEngine();
    const original = fixture();
    const styled = engine.apply(original, [
      { type: 'setCellStyle', sheetId: 's5', cell: 'A1', textRotation: 45 },
      { type: 'setCellStyle', sheetId: 's5', cell: 'A2', textRotation: 255 }
    ]);
    const sheets = styled.metadata['sheets'] as Array<{
      cells: Array<{ cell: string; format: Record<string, unknown> }>;
    }>;
    expect(sheets[0]!.cells.find((entry) => entry.cell === 'A1')!.format['textRotation']).toBe(45);
    expect(sheets[0]!.cells.find((entry) => entry.cell === 'A2')!.format['textRotation']).toBe(255);
    const styles = new TextDecoder().decode(
      new OoxmlPackage(styled.document).part('xl/styles.xml')
    );
    expect(styles).toContain('textRotation="45"');
    expect(styles).toContain('textRotation="255"');
    expect(() =>
      engine.apply(original, [
        { type: 'setCellStyle', sheetId: 's5', cell: 'A1', textRotation: 181 }
      ])
    ).toThrow(/style property/);
  });
});

test.each(['table', 'chart', 'both'] as const)(
  'hides and restores column A while preserving %s workbook structures',
  (structure) => {
    const engine = new XlsxFormatEngine();
    let document = engine.apply(engine.create('Visibility').document, [
      {
        type: 'setRangeValues',
        sheetId: 's1',
        range: 'A1:B3',
        values: [
          ['Item', 'Count'],
          ['A', 10],
          ['B', 20]
        ]
      }
    ]).document;
    if (structure !== 'chart')
      document = engine.apply(document, [
        { type: 'setTable', sheetId: 's1', range: 'A1:B3', name: 'Items' }
      ]).document;
    if (structure !== 'table')
      document = engine.apply(document, [
        { type: 'insertChart', sheetId: 's1', range: 'A1:B3', chartType: 'column' }
      ]).document;
    const original = new OoxmlPackage(document);
    for (const hidden of [true, false]) {
      document = engine.apply(document, [
        { type: 'setColumnHidden', sheetId: 's1', column: 'A', hidden }
      ]).document;
      const sheet = (
        engine.inspect(document).metadata['sheets'] as Array<{ hiddenColumns?: string[] }>
      )[0]!;
      expect(sheet.hiddenColumns ?? []).toEqual(hidden ? ['A'] : []);
      const archive = new OoxmlPackage(document);
      expect(archive.names()).toEqual(original.names());
      for (const name of original.names()) {
        if (name !== 'xl/worksheets/sheet1.xml')
          expect(archive.part(name)).toEqual(original.part(name));
      }
    }
    for (const part of [
      'xl/pivotTables/pivotTable1.xml',
      'xl/externalLinks/externalLink1.xml',
      'xl/calcChain.xml'
    ]) {
      expect(() =>
        engine.apply(original.replaceParts({ [part]: bytes('<constraint/>') }), [
          { type: 'setColumnHidden', sheetId: 's1', column: 'A', hidden: true }
        ])
      ).toThrow(/protected or structured content/);
    }
  }
);

test.each([2, 4])(
  'hides default gaps around an existing column %i and preserves its width on restore',
  (column) => {
    const engine = new XlsxFormatEngine();
    const original = fixture(
      `<worksheet xmlns="${SHEET}"><cols><col min="${column}" max="${column}" width="20" customWidth="1"/></cols><sheetData><row r="1"><c r="A1"><v>7</v></c></row></sheetData></worksheet>`
    );
    const hidden = engine.apply(original, [
      { type: 'setColumnHidden', sheetId: 's5', column: 'A:C', hidden: true }
    ]);
    expect(
      engine.inspect(hidden.document, {
        sheetId: 's5',
        rowStart: 1,
        rowCount: 2,
        columnStart: 1,
        columnCount: 5
      }).metadata
    ).toMatchObject({ sheets: [{ hiddenColumns: ['A', 'B', 'C'] }] });
    const shown = engine.apply(hidden.document, [
      { type: 'setColumnHidden', sheetId: 's5', column: 'A:C', hidden: false }
    ]);
    const restored = engine.inspect(shown.document, {
      sheetId: 's5',
      rowStart: 1,
      rowCount: 2,
      columnStart: 1,
      columnCount: 5
    }).metadata;
    expect(restored).toMatchObject({
      sheets: [{ columnWidths: { [column === 2 ? 'B' : 'D']: 20 } }]
    });
    expect(
      (restored['sheets'] as Array<{ hiddenColumns?: string[] }>)[0]!.hiddenColumns ?? []
    ).toEqual([]);
  }
);

test('hides rows on an empty worksheet inside its sheet data', () => {
  const engine = new XlsxFormatEngine();
  const sheetPart = (content: Uint8Array) =>
    new TextDecoder().decode(new OoxmlPackage(content).part('xl/worksheets/sheet9.xml'));
  const hidden = engine.apply(fixture(`<worksheet xmlns="${SHEET}"><sheetData/></worksheet>`), [
    { type: 'setRowHidden', sheetId: 's5', row: '3:4', hidden: true }
  ]);
  expect(sheetPart(hidden.document)).toBe(
    `<worksheet xmlns="${SHEET}"><sheetData><row r="3" hidden="1"/><row r="4" hidden="1"/></sheetData></worksheet>`
  );
  expect(hidden.metadata).toMatchObject({ sheets: [{ hiddenRows: [3, 4] }] });
  // The sheet stays editable: the new rows must not become an unknown extension.
  const merged = engine.apply(hidden.document, [
    { type: 'mergeCells', sheetId: 's5', range: 'A1:B1' }
  ]);
  expect(merged.metadata).toMatchObject({ sheets: [{ mergedCells: ['A1:B1'] }] });
  const shown = engine.apply(hidden.document, [
    { type: 'setRowHidden', sheetId: 's5', row: '3:4', hidden: false }
  ]);
  expect(
    (shown.metadata as { sheets: Array<{ hiddenRows?: number[] }> }).sheets[0]!.hiddenRows ?? []
  ).toEqual([]);
});

test('encodes carriage returns as &#13; in cell XML so CRLF and CR survive XML 1.0 line normalization', () => {
  const engine = new XlsxFormatEngine();
  const value = 'line 1\r\nline 2\rline 3';
  const saved = engine.apply(fixture(), [
    { type: 'setTableCell', sheetId: 's5', cell: 'A1', value },
    { type: 'setRangeValues', sheetId: 's5', range: 'A2:A2', values: [[value]] }
  ]);
  const rawXml = new TextDecoder().decode(
    new OoxmlPackage(saved.document).part('xl/worksheets/sheet9.xml')
  );
  expect(rawXml).not.toContain('\r');
  expect(rawXml).toContain('&#13;\nline 2&#13;line 3');
  // Simulate standard XML 1.0 end-of-line normalization before parsing.
  const xml10Normalized = new OoxmlPackage(saved.document).replace(
    'xl/worksheets/sheet9.xml',
    bytes(rawXml.replace(/\r\n?/g, '\n'))
  );
  const inspected = engine.inspect(xml10Normalized, {
    sheetId: 's5',
    rowStart: 1,
    rowCount: 2,
    columnStart: 1,
    columnCount: 1
  }).metadata;
  expect(inspected).toMatchObject({
    sheets: [
      {
        cells: expect.arrayContaining([
          expect.objectContaining({ cell: 'A1', value }),
          expect.objectContaining({ cell: 'A2', value })
        ])
      }
    ]
  });
});
