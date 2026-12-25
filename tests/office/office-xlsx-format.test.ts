import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { attr, directChildren, parseXml, parseZip, zipFromParts } from '@keeco/office-kernel';
import { draftTemplateManifest } from '../../packages/office/src/service.js';
import { scopesAuthorize } from '../../packages/office/src/review-scope.js';
import { XlsxFormatEngine } from '../../packages/office/src/xlsx-format.js';
import { OoxmlPackage } from '../../packages/office/src/ooxml-package.js';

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

/** Resolve a relationship target the way OPC does: absolute targets are
 * package-rooted, relative ones are resolved against the owner part's
 * directory. */
function relationTargetPart(owner: string, target: string): string {
  const segments = target.startsWith('/')
    ? target.slice(1).split('/')
    : [...(owner === '' ? [] : owner.split('/')), ...target.split('/')];
  const resolved: string[] = [];
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') resolved.pop();
    else resolved.push(segment);
  }
  return resolved.join('/');
}

/** A structural edit must leave the package graph itself intact: the same part
 * set, the same content types, and every internal relationship pointing at a
 * part that exists. A dangling target is what makes Excel report the file as
 * needing repair. */
function expectPackageIntact(before: OoxmlPackage, after: OoxmlPackage): void {
  expect([...after.names()].sort()).toEqual([...before.names()].sort());
  expect(after.part('[Content_Types].xml')).toEqual(before.part('[Content_Types].xml'));
  for (const name of after.names()) {
    if (!name.endsWith('.rels')) continue;
    const marker = name.lastIndexOf('/_rels/');
    const owner = marker === -1 ? '' : name.slice(0, marker);
    const root = parseXml(after.part(name));
    for (const relationship of directChildren(root, PACKAGE_REL, 'Relationship')) {
      if (attr(relationship, 'TargetMode') === 'External') continue;
      const target = attr(relationship, 'Target');
      expect(target, `${name}: relationship without a target`).toBeTruthy();
      expect(
        after.has(relationTargetPart(owner, target!)),
        `${name} -> ${target} is dangling`
      ).toBe(true);
    }
  }
}

/** A delete changes the part set on purpose; what must stay true is that the
 * remaining graph is closed: every internal relationship points at a part
 * that exists, and every content-type override describes a part that exists.
 * A dangling target or a dead override is what makes Excel report the file as
 * needing repair. */
function expectPackageConsistent(archive: OoxmlPackage): void {
  const names = new Set(archive.names());
  for (const name of archive.names()) {
    if (!name.endsWith('.rels')) continue;
    const marker = name.lastIndexOf('/_rels/');
    const owner = marker === -1 ? '' : name.slice(0, marker);
    const root = parseXml(archive.part(name));
    for (const relationship of directChildren(root, PACKAGE_REL, 'Relationship')) {
      if (attr(relationship, 'TargetMode') === 'External') continue;
      const target = attr(relationship, 'Target');
      expect(target, `${name}: relationship without a target`).toBeTruthy();
      expect(
        names.has(relationTargetPart(owner, target!)),
        `${name} -> ${target} is dangling`
      ).toBe(true);
    }
  }
  const types = parseXml(archive.part('[Content_Types].xml'));
  for (const override of directChildren(types, CONTENT_TYPES, 'Override')) {
    const part = attr(override, 'PartName');
    expect(part, 'content type override without a part').toBeTruthy();
    expect(names.has(part!.slice(1)), `${part} override is dead`).toBe(true);
  }
}

/** The identities Excel tracks per worksheet: sheetId and the workbook
 * relationship id. A rename keeps both, so cached references, slicers and
 * pivot caches keep addressing the same sheet. */
function sheetIdentities(archive: OoxmlPackage): string[] {
  const root = parseXml(archive.part('xl/workbook.xml'));
  return directChildren(root, SHEET, 'sheets').flatMap((group) =>
    directChildren(group, SHEET, 'sheet').map(
      (sheet) => `${attr(sheet, 'sheetId')}@${attr(sheet, 'id', REL)}`
    )
  );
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

  test.each([
    ['\\¥#,##0.00', '1234.5', '¥1,234.50'],
    ['yyyy\\年m\\月d\\日', '45000', '2023年3月15日'],
    ['_¥#,##0', '1234', ' 1,234'],
    ['0\\"元', '5', '5"元'],
    ['"¥"#,##0.00', '1234.5', '¥1,234.50']
  ])(
    'displays the stored number format %s after reopening',
    (numberFormat, value, displayValue) => {
      const source = fixture(
        `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1"><v>${value}</v></c></row></sheetData></worksheet>`
      );
      const saved = engine.apply(source, [
        { type: 'setRangeStyle', sheetId: 's5', range: 'A1:A1', style: { numberFormat } }
      ]);
      expect(engine.inspect(saved.document).metadata).toMatchObject({
        sheets: [{ cells: [{ cell: 'A1', value, displayValue, format: { numberFormat } }] }]
      });
    }
  );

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

  test('writes and reads a cell indent level, and clears it at zero', () => {
    const engine = new XlsxFormatEngine();
    const indented = engine.apply(fixture(), [
      { type: 'setCellStyle', sheetId: 's5', cell: 'C1', align: 'left', indent: 3 }
    ]);
    expect(partText(indented.document, 'xl/styles.xml')).toContain('indent="3"');
    const cell = (
      indented.metadata['sheets'] as Array<{
        cells: Array<{ cell: string; format: Record<string, unknown> }>;
      }>
    )[0]!.cells.find((item) => item.cell === 'C1')!;
    expect(cell.format['indent']).toBe(3);
    const cleared = engine.apply(indented.document, [
      { type: 'setCellStyle', sheetId: 's5', cell: 'C1', indent: 0 }
    ]);
    const clearedCell = (
      cleared.metadata['sheets'] as Array<{
        cells: Array<{ cell: string; format: Record<string, unknown> }>;
      }>
    )[0]!.cells.find((item) => item.cell === 'C1')!;
    expect(clearedCell.format['indent']).toBeUndefined();
    expect(() =>
      engine.apply(indented.document, [
        { type: 'setCellStyle', sheetId: 's5', cell: 'C1', indent: 251 }
      ])
    ).toThrow();
  });

  test('writes and reads a cell reading order, and rejects an out-of-range value', () => {
    const engine = new XlsxFormatEngine();
    const ordered = engine.apply(fixture(), [
      { type: 'setCellStyle', sheetId: 's5', cell: 'C1', readingOrder: 2 }
    ]);
    expect(partText(ordered.document, 'xl/styles.xml')).toContain('readingOrder="2"');
    const cell = (
      ordered.metadata['sheets'] as Array<{
        cells: Array<{ cell: string; format: Record<string, unknown> }>;
      }>
    )[0]!.cells.find((item) => item.cell === 'C1')!;
    expect(cell.format['readingOrder']).toBe(2);
    expect(() =>
      engine.apply(ordered.document, [
        { type: 'setCellStyle', sheetId: 's5', cell: 'C1', readingOrder: 3 }
      ])
    ).toThrow();
  });

  test('toggles a cell shrink-to-fit alignment and reads it back', () => {
    const engine = new XlsxFormatEngine();
    const shrunk = engine.apply(fixture(), [
      { type: 'setCellStyle', sheetId: 's5', cell: 'C1', shrinkToFit: true }
    ]);
    expect(partText(shrunk.document, 'xl/styles.xml')).toContain('shrinkToFit="1"');
    const cell = (
      shrunk.metadata['sheets'] as Array<{
        cells: Array<{ cell: string; format: Record<string, unknown> }>;
      }>
    )[0]!.cells.find((item) => item.cell === 'C1')!;
    expect(cell.format['shrinkToFit']).toBe(true);
    const restored = engine.apply(shrunk.document, [
      { type: 'setCellStyle', sheetId: 's5', cell: 'C1', shrinkToFit: false }
    ]);
    const restoredCell = (
      restored.metadata['sheets'] as Array<{
        cells: Array<{ cell: string; format: Record<string, unknown> }>;
      }>
    )[0]!.cells.find((item) => item.cell === 'C1')!;
    expect(restoredCell.format['shrinkToFit']).toBe(false);
  });

  test('locks and hides a cell through protection and reads it back', () => {
    const engine = new XlsxFormatEngine();
    const protectedCell = engine.apply(fixture(), [
      { type: 'setCellStyle', sheetId: 's5', cell: 'C1', locked: false, formulaHidden: true }
    ]);
    const xml = partText(protectedCell.document, 'xl/styles.xml');
    expect(xml).toContain('locked="0"');
    expect(xml).toContain('hidden="1"');
    const cell = (
      protectedCell.metadata['sheets'] as Array<{
        cells: Array<{ cell: string; format: Record<string, unknown> }>;
      }>
    )[0]!.cells.find((item) => item.cell === 'C1')!;
    expect(cell.format['locked']).toBe(false);
    expect(cell.format['formulaHidden']).toBe(true);
  });

  test('applies a double underline and reads it back distinctly from a single one', () => {
    const engine = new XlsxFormatEngine();
    const doubled = engine.apply(fixture(), [
      { type: 'setCellStyle', sheetId: 's5', cell: 'C1', doubleUnderline: true }
    ]);
    expect(partText(doubled.document, 'xl/styles.xml')).toContain('val="double"');
    const readCell = (document: Uint8Array) =>
      (
        engine.inspect(document).metadata['sheets'] as Array<{
          cells: Array<{ cell: string; format: Record<string, unknown> }>;
        }>
      )[0]!.cells.find((item) => item.cell === 'C1')!;
    expect(readCell(doubled.document).format['doubleUnderline']).toBe(true);
    expect(readCell(doubled.document).format['underline']).toBeUndefined();
    const single = engine.apply(fixture(), [
      { type: 'setCellStyle', sheetId: 's5', cell: 'C1', underline: true }
    ]);
    expect(readCell(single.document).format['underline']).toBe(true);
    expect(readCell(single.document).format['doubleUnderline']).toBeUndefined();
  });

  test('applies a superscript and subscript and reads them back from the font', () => {
    const engine = new XlsxFormatEngine();
    const readCell = (document: Uint8Array) =>
      (
        engine.inspect(document).metadata['sheets'] as Array<{
          cells: Array<{ cell: string; format: Record<string, unknown> }>;
        }>
      )[0]!.cells.find((cell) => cell.cell === 'C1')!;
    const superscript = engine.apply(fixture(), [
      { type: 'setCellStyle', sheetId: 's5', cell: 'C1', vertAlign: 'superscript' }
    ]);
    expect(partText(superscript.document, 'xl/styles.xml')).toContain(
      'vertAlign val="superscript"'
    );
    expect(readCell(superscript.document).format['vertAlign']).toBe('superscript');
    const subscript = engine.apply(superscript.document, [
      { type: 'setCellStyle', sheetId: 's5', cell: 'C1', vertAlign: 'subscript' }
    ]);
    expect(readCell(subscript.document).format['vertAlign']).toBe('subscript');
    const baseline = engine.apply(subscript.document, [
      { type: 'setCellStyle', sheetId: 's5', cell: 'C1', vertAlign: 'baseline' }
    ]);
    expect(readCell(baseline.document).format['vertAlign']).toBeUndefined();
  });

  test('applies a styled cell border and reads its style back', () => {
    const engine = new XlsxFormatEngine();
    const readBorder = (document: Uint8Array) =>
      (
        engine.inspect(document).metadata['sheets'] as Array<{
          cells: Array<{ cell: string; format: Record<string, unknown> }>;
        }>
      )[0]!.cells.find((cell) => cell.cell === 'C1')!.format['border'];
    for (const style of ['medium', 'thick', 'dashed', 'dotted', 'double'] as const) {
      const saved = engine.apply(fixture(), [
        { type: 'setCellStyle', sheetId: 's5', cell: 'C1', border: style }
      ]);
      expect(partText(saved.document, 'xl/styles.xml')).toContain(`style="${style}"`);
      expect(readBorder(saved.document)).toBe(style);
    }
    const cleared = engine.apply(fixture(), [
      { type: 'setCellStyle', sheetId: 's5', cell: 'C1', border: 'medium' }
    ]);
    const none = engine.apply(cleared.document, [
      { type: 'setCellStyle', sheetId: 's5', cell: 'C1', border: '' }
    ]);
    expect(readBorder(none.document)).toBeUndefined();
  });

  test('applies a fill pattern and reads it back with its ink colour', () => {
    const engine = new XlsxFormatEngine();
    const readFormat = (document: Uint8Array) =>
      (
        engine.inspect(document).metadata['sheets'] as Array<{
          cells: Array<{ cell: string; format: Record<string, unknown> }>;
        }>
      )[0]!.cells.find((cell) => cell.cell === 'C1')!.format;
    const saved = engine.apply(fixture(), [
      {
        type: 'setCellStyle',
        sheetId: 's5',
        cell: 'C1',
        fillColor: '#336699',
        fillPattern: 'gray125'
      }
    ]);
    expect(partText(saved.document, 'xl/styles.xml')).toContain('patternType="gray125"');
    const format = readFormat(saved.document);
    expect(format['fillPattern']).toBe('gray125');
    expect(format['fillColor']).toBe('#336699');
    const solid = engine.apply(saved.document, [
      { type: 'setCellStyle', sheetId: 's5', cell: 'C1', fillPattern: 'solid' }
    ]);
    expect(readFormat(solid.document)['fillPattern']).toBeUndefined();
    expect(readFormat(solid.document)['fillColor']).toBe('#336699');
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

  test('declares every setCellStyle font/alignment field the parser accepts', () => {
    const schemas = new XlsxFormatEngine().capabilities()['commandSchemas'] as Record<
      string,
      { properties: Record<string, unknown> }
    >;
    const properties = schemas['setCellStyle']!.properties;
    for (const field of ['bold', 'italic', 'underline', 'strike', 'wrapText'])
      expect(properties).toHaveProperty(field);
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

  test('writes only the named input area when a workbook declares one', () => {
    const engine = new XlsxFormatEngine();
    const form = engine.apply(
      readFileSync(
        new URL('../../packages/office-kernel/templates/expense-claim.xlsx', import.meta.url)
      ),
      [{ type: 'setDefinedName', name: '输入', refersTo: '费用报销单!$B$6:$G$17' }]
    ).document;
    expect(() =>
      engine.apply(form, [{ type: 'setTableCell', sheetId: 's1', cell: 'A1', value: '科目' }])
    ).toThrow(/单元格 A1 不在可填写区域「输入」内/);
    expect(() =>
      engine.apply(form, [
        { type: 'setRangeValues', sheetId: 's1', range: 'A6:B6', values: [['成本', 9]] }
      ])
    ).toThrow(/单元格 A6 不在可填写区域「输入」内/);
    const written = engine.apply(form, [
      {
        type: 'setRangeValues',
        sheetId: 's1',
        range: 'E6:F7',
        values: [
          [1, 354.5],
          [2, 42]
        ]
      }
    ]);
    expect(engine.inspect(written.document).metadata['styleParts']).toEqual(
      engine.inspect(form).metadata['styleParts']
    );
    expect(written.metadata).toMatchObject({
      sheets: [
        {
          cells: expect.arrayContaining([
            expect.objectContaining({ cell: 'E18', value: '3' }),
            expect.objectContaining({ cell: 'F18', value: '396.5', displayValue: '396.50' })
          ])
        }
      ]
    });
  });

  test('reads each cell rule with its side and colour, and a drawn box as one border', () => {
    const engine = new XlsxFormatEngine();
    const { document } = engine.apply(
      readFileSync(new URL('../../packages/office-kernel/templates/summary.xlsx', import.meta.url)),
      [{ type: 'setCellStyle', sheetId: 's1', cell: 'B6', border: 'thin' }]
    );
    const { sheets } = engine.inspect(document).metadata as {
      sheets: { cells: { cell: string; format: Record<string, unknown> }[] }[];
    };
    const format = (cell: string) => sheets[0]!.cells.find((entry) => entry.cell === cell)!.format;
    expect(format('B5')).toMatchObject({
      border: 'thin',
      borderEdges: { bottom: 'thin #E1E5EA' }
    });
    expect(format('B6')['border']).toBe('thin');
    expect(format('B6')).not.toHaveProperty('borderEdges');
  });

  test('stores a typed date or percentage as the number its cell format shows', () => {
    const engine = new XlsxFormatEngine();
    const { metadata } = engine.apply(
      readFileSync(
        new URL('../../packages/office-kernel/templates/project-schedule.xlsx', import.meta.url)
      ),
      [
        { type: 'setTableCell', sheetId: 's1', cell: 'I2', value: '2026-11-16' },
        {
          type: 'setRangeValues',
          sheetId: 's1',
          range: 'B6:E6',
          values: [['2026-11-16', '', '2026/11/16', '2026年11月27日']]
        },
        { type: 'setTableCell', sheetId: 's1', cell: 'G6', value: '50%' },
        { type: 'setTableCell', sheetId: 's1', cell: 'D7', value: '2026-02-30' }
      ]
    );
    const shown = new Map(
      (
        metadata as { sheets: { cells: { cell: string; displayValue: string }[] }[] }
      ).sheets[0]!.cells.map((cell) => [cell.cell, cell])
    );
    for (const [cell, value, displayValue] of [
      ['I2', '46342', '2026/11/16'],
      ['B6', '2026-11-16', '2026-11-16'],
      ['D6', '46342', '2026/11/16'],
      ['E6', '46353', '2026/11/27'],
      ['F6', '12', '12'],
      ['G6', '0.5', '50%'],
      ['J6', '███', '███'],
      ['K6', '', ''],
      ['D7', '2026-02-30', '2026-02-30']
    ])
      expect(shown.get(cell!)).toMatchObject({ value, displayValue });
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

  test('preserves iterative calculation settings when editing formulas', () => {
    const engine = new XlsxFormatEngine();
    const original = new OoxmlPackage(fixture()).replace(
      'xl/workbook.xml',
      bytes(
        `<workbook xmlns="${SHEET}" xmlns:r="${REL}"><sheets><sheet name="Data" sheetId="5" r:id="rId8"/></sheets><calcPr calcId="191029" calcMode="auto" iterate="1"><iterate iterateCount="100" iterateDelta="0.001"/></calcPr></workbook>`
      )
    );
    const edited = engine.apply(original, [
      { type: 'setCellFormula', sheetId: 's5', cell: 'C2', formula: '=A2*2' }
    ]);
    const workbook = new TextDecoder().decode(
      new OoxmlPackage(edited.document).part('xl/workbook.xml')
    );
    expect(workbook).toContain(
      '<calcPr calcId="191029" calcMode="auto" iterate="1" fullCalcOnLoad="1" forceFullCalc="1"><iterate iterateCount="100" iterateDelta="0.001"/></calcPr>'
    );
  });

  test('preserves iterative calculation settings when deleting a worksheet', () => {
    const engine = new XlsxFormatEngine();
    const added = engine.apply(fixture(), [{ type: 'addSheet', name: 'Keep' }]);
    const archive = new OoxmlPackage(added.document);
    const withIterate = archive.replace(
      'xl/workbook.xml',
      bytes(
        new TextDecoder()
          .decode(archive.part('xl/workbook.xml'))
          .replace(
            '</workbook>',
            '<calcPr calcId="191029" calcMode="manual" iterate="1">\n  <iterate iterateCount="50" iterateDelta="0.01"/>\n</calcPr></workbook>'
          )
      )
    );
    const deleted = engine.apply(withIterate, [{ type: 'deleteSheet', sheetId: 's5' }]);
    expect(deleted.metadata).toMatchObject({
      statistics: { sheets: 1 },
      sheets: [{ sheetId: 's6', name: 'Keep' }]
    });
    const workbook = new TextDecoder().decode(
      new OoxmlPackage(deleted.document).part('xl/workbook.xml')
    );
    expect(workbook).toContain(
      '<calcPr calcId="191029" calcMode="auto" iterate="1" fullCalcOnLoad="1" forceFullCalc="1">\n  <iterate iterateCount="50" iterateDelta="0.01"/>\n</calcPr>'
    );
  });

  test('still rejects unsupported calcPr child elements', () => {
    const engine = new XlsxFormatEngine();
    const original = new OoxmlPackage(fixture()).replace(
      'xl/workbook.xml',
      bytes(
        `<workbook xmlns="${SHEET}" xmlns:r="${REL}"><sheets><sheet name="Data" sheetId="5" r:id="rId8"/></sheets><calcPr calcId="191029"><extLst><ext/></extLst></calcPr></workbook>`
      )
    );
    expect(() =>
      engine.apply(original, [{ type: 'setTableCell', sheetId: 's5', cell: 'A2', number: 4 }])
    ).toThrow('Workbook calculation settings are complex.');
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

  test('a dead sheet reference loses its address the way Excel writes it', () => {
    // Excel rewrites `Data!A1` to a bare `#REF!` when Data is deleted: the
    // address belongs to the sheet that died. Keeping it (`#REF!A1`) made the
    // calculation layer carry a compatibility regex just to strip it back.
    const engine = new XlsxFormatEngine();
    const added = engine.apply(fixture(blank), [{ type: 'addSheet', name: 'Summary' }]);
    const withFormulas = engine.apply(added.document, [
      { type: 'setCellFormula', sheetId: 's6', cell: 'A1', formula: 'Data!A1+Data!$A$1:$B$3' },
      {
        type: 'setCellFormula',
        sheetId: 's6',
        cell: 'A2',
        formula: 'SUM(Data!B2:B3)+SUM(Data!A:A)+SUM(Data!1:3)+Data!A1#'
      },
      { type: 'setCellFormula', sheetId: 's6', cell: 'A3', formula: "'Data'!A1+OtherData!A1" }
    ]);
    const archive = new OoxmlPackage(withFormulas.document);
    const workbook = new TextDecoder().decode(archive.part('xl/workbook.xml'));
    const source = archive.replaceParts({
      'xl/workbook.xml': bytes(
        workbook.replace(
          '</sheets>',
          '</sheets><definedNames><definedName name="Dead">Data!$A$1</definedName></definedNames>'
        )
      )
    });
    const result = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's5' }]);
    expect(formulasOf(result.document, 'xl/worksheets/sheet1.xml')).toEqual([
      '#REF!+#REF!',
      'SUM(#REF!)+SUM(#REF!)+SUM(#REF!)+#REF!',
      '#REF!+OtherData!A1'
    ]);
    const names = new TextDecoder().decode(
      new OoxmlPackage(result.document).part('xl/workbook.xml')
    );
    expect(names).toContain('<definedName name="Dead">#REF!</definedName>');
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
      'OtherData!A1+#REF!+#REF!',
      `'Prior Data'!A1+SUM(OtherData!A1:A3)+IF(#REF!="OtherData!",1,2)`,
      'SUM(OtherData:OtherData!A1)'
    ]);
    const workbook = new TextDecoder().decode(
      new OoxmlPackage(result.document).part('xl/workbook.xml')
    );
    expect(workbook).toContain('<definedName name="Target">#REF!</definedName>');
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
      const workbook = new TextDecoder().decode(new OoxmlPackage(document).part('xl/workbook.xml'));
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
      'SUM(#REF!)',
      '#REF!+Delta!A2'
    ]);
    expect(spanOf(middle.document)).toBe('Alpha:Gamma!$A$1');

    // Deleting the end (Gamma) pulls that end back to the previous tab.
    const end = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's8' }]);
    expect(formulasOf(end.document, 'xl/worksheets/sheet9.xml')[0]).toBe(`SUM('Alpha:Beta X'!A1)`);
    expect(spanOf(end.document)).toBe(`'Alpha:Beta X'!$A$1`);

    // Deleting the workbook's last sheet shrinks a span that ended on it and
    // fails only the single-sheet reference.
    const last = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's9' }]);
    expect(formulasOf(last.document, 'xl/worksheets/sheet9.xml')).toEqual([
      'SUM(Alpha:Gamma!A1)',
      `SUM('Beta X:Gamma'!A1)`,
      `SUM('Beta X:Beta X'!A1)`,
      `'Beta X'!A1+#REF!`
    ]);

    // Every result still recalculates and passes a structural re-inspection.
    for (const result of [start, middle, end, last]) {
      expect(
        new TextDecoder().decode(new OoxmlPackage(result.document).part('xl/workbook.xml'))
      ).toContain('fullCalcOnLoad="1"');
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
      '[1]Data!A1+#REF!+[1]Summary!B1+SUM(Table1[Data])+#REF!'
    ]);
  });

  test('keeps pronunciation annotations out of displayed shared and inline cell text', () => {
    const annotated = '<r><t>東</t></r><r><t>京</t></r><rPh sb="0" eb="2"><t>とうきょう</t></rPh>';
    const source = new OoxmlPackage(
      fixture(
        `<worksheet xmlns="${SHEET}"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is>${annotated}</is></c><c r="C1" t="s"><v>1</v></c></row></sheetData></worksheet>`
      )
    ).replaceParts({
      'xl/sharedStrings.xml': bytes(
        `<sst xmlns="${SHEET}"><si>${annotated}</si><si><r><t>Caf</t></r><r><t>é</t></r></si></sst>`
      )
    });
    const view = new XlsxFormatEngine().inspect(source).metadata;
    expect(view).toMatchObject({
      sheets: [
        {
          cells: [
            { cell: 'A1', value: '東京', displayValue: '東京', rawValue: '0' },
            { cell: 'B1', value: '東京', displayValue: '東京' },
            { cell: 'C1', value: 'Café', displayValue: 'Café', rawValue: '1' }
          ]
        }
      ]
    });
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

    const deleted = decode(engine.apply(source, [{ type: 'deleteSheet', sheetId: 's5' }]).document);
    expect(deleted).toContain('location="#REF!"');
    expect(deleted).toContain(`location="'Summary'!B2"`);
    expect(deleted).toContain('r:id="rId1"');
  });

  test.each(['renameSheet', 'deleteSheet'] as const)(
    '%s preserves external workbook hyperlink locations and relationships',
    (type) => {
      const engine = new XlsxFormatEngine();
      const source = externallyReferencedWorkbook();
      const result = engine.apply(source, [
        type === 'renameSheet' ? { type, sheetId: 's5', name: 'Report' } : { type, sheetId: 's5' }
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

  /** Data (s5, sheet9.xml) + Summary (s6, sheet1.xml) where Summary's internal
   * hyperlink is spelled the way a producer that escapes its relationship
   * targets writes it: the jump lives in the `#` fragment of an external-mode
   * relationship and is repeated in the worksheet's own `location`. */
  function escapedFragmentWorkbook(target: string, sheetName = 'Data'): Uint8Array {
    const engine = new XlsxFormatEngine();
    const added = engine.apply(fixture(blank), [{ type: 'addSheet', name: 'Summary' }]);
    const archive = new OoxmlPackage(added.document);
    const decodePart = (part: string): string => new TextDecoder().decode(archive.part(part));
    return archive.replaceParts({
      'xl/workbook.xml': bytes(
        decodePart('xl/workbook.xml').replace('name="Data"', `name="${sheetName}"`)
      ),
      'xl/worksheets/sheet1.xml': bytes(
        decodePart('xl/worksheets/sheet1.xml').replace(
          '</worksheet>',
          `<hyperlinks><hyperlink ref="B9" xmlns:r="${REL}" r:id="rId3" location="'${sheetName}'!A1"/></hyperlinks></worksheet>`
        )
      ),
      'xl/worksheets/_rels/sheet1.xml.rels': bytes(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId3" Type="${REL}/hyperlink" Target="${target}" TargetMode="External"/></Relationships>`
      )
    });
  }

  const fragmentTargetOf = (document: Uint8Array): string =>
    new TextDecoder().decode(
      new OoxmlPackage(document).part('xl/worksheets/_rels/sheet1.xml.rels')
    );

  test('renaming follows an internal hyperlink target escaped as a URI fragment', () => {
    const engine = new XlsxFormatEngine();
    // A space cannot stay literal in a relationship target, so producers that
    // follow the URI rules escape it. The scanner reads references the way
    // Excel spells them, so the target is decoded first — and written back
    // escaped the same way, keeping the jump and the `location` beside it in
    // step instead of leaving one of them on the old name.
    const source = escapedFragmentWorkbook("#'Q1%20Data'!A1", 'Q1 Data');
    const result = engine.apply(source, [
      { type: 'renameSheet', sheetId: 's5', name: 'Q1 Report' }
    ]);
    expect(fragmentTargetOf(result.document)).toContain(
      `Target="#'Q1%20Report'!A1" TargetMode="External"`
    );
    const summary = new TextDecoder().decode(
      new OoxmlPackage(result.document).part('xl/worksheets/sheet1.xml')
    );
    expect(summary).toContain(`location="'Q1 Report'!A1"`);
    expectPackageIntact(new OoxmlPackage(source), new OoxmlPackage(result.document));
  });

  test('renaming an escaped fragment target keeps the escape style of the file', () => {
    const engine = new XlsxFormatEngine();
    // Non-ASCII names are either literal or escaped as UTF-8, in upper or lower
    // case hex; the rewrite reproduces whichever style the file already used
    // instead of respelling the whole target.
    const source = escapedFragmentWorkbook("#'%e6%95%b0%e6%8d%ae'!A1", '数据');
    const result = engine.apply(source, [{ type: 'renameSheet', sheetId: 's5', name: '报表' }]);
    expect(fragmentTargetOf(result.document)).toContain(
      `Target="#%e6%8a%a5%e8%a1%a8!A1" TargetMode="External"`
    );
    expect(fragmentTargetOf(result.document)).not.toContain('%e6%95%b0');
  });

  test('refuses a rename an escaped fragment it cannot respell still references', () => {
    const engine = new XlsxFormatEngine();
    // `%27` for the quotes is an escape style the engine cannot reproduce, so
    // rewriting the target would respell all of it. Refusing names the part and
    // only blocks the sheet the fragment addresses; the other tab renames, and
    // nothing is written before the refusal.
    const source = escapedFragmentWorkbook('#%27Data%27!A1');
    const part = 'xl/worksheets/_rels/sheet1.xml.rels';
    const inspected = engine.inspect(source).metadata;
    expect(inspected.sheetRenameEditable).toBe(false);
    const inspectedSheets = inspected.sheets as Array<Record<string, unknown>>;
    expect(inspectedSheets[0]!.renameBlocked).toBe(true);
    expect(String(inspectedSheets[0]!.renameReason)).toContain(part);
    expect(inspectedSheets[1]!.renameBlocked).toBeUndefined();

    expect(() =>
      engine.apply(source, [{ type: 'renameSheet', sheetId: 's5', name: 'Report' }])
    ).toThrow(/转义/);

    const renamed = engine.apply(source, [
      { type: 'renameSheet', sheetId: 's6', name: 'Overview' }
    ]);
    // The untouched fragment still addresses Data, which still exists.
    expect(fragmentTargetOf(renamed.document)).toContain(`Target="#%27Data%27!A1"`);
    expectPackageIntact(new OoxmlPackage(source), new OoxmlPackage(renamed.document));
  });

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
<Override PartName="/xl/charts/chartEx1.xml" ContentType="application/vnd.ms-office.chartex+xml"/>
<Override PartName="/xl/ctrlProps/ctrlProp1.xml" ContentType="application/vnd.ms-excel.controlproperties+xml"/>
<Override PartName="/xl/drawings/vmlDrawing1.vml" ContentType="application/vnd.openxmlformats-officedocument.vmlDrawing+xml"/>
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
          '<hyperlink ref="C3" r:id="rIdLink" location="\'Data\'!C5" display="片段链接"/>' +
          '</hyperlinks>' +
          '<drawing r:id="rIdDrw"/>' +
          '<legacyDrawing r:id="rIdVml"/>' +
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
          `<Relationship Id="rIdVml" Type="${REL}/vmlDrawing" Target="../drawings/vmlDrawing1.vml"/>` +
          `<Relationship Id="rIdLink" Type="${REL}/hyperlink" Target="#'Data'!C5" TargetMode="External"/>` +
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
          '<xdr:twoCellAnchor>' +
          '<xdr:from><xdr:col>1</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>20</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>' +
          '<xdr:to><xdr:col>3</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>23</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>' +
          '<xdr:sp macro="" textlink="Data!B2">' +
          '<xdr:nvSpPr><xdr:cNvPr id="2" name="矩形 2">' +
          '<a:hlinkClick location="Data!B2" tooltip="跳到 Data"/>' +
          '</xdr:cNvPr><xdr:cNvSpPr/></xdr:nvSpPr>' +
          '<xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm>' +
          '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr>' +
          '<xdr:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>跳转</a:t></a:r></a:p></xdr:txBody>' +
          '</xdr:sp>' +
          '<xdr:clientData/>' +
          '</xdr:twoCellAnchor>' +
          '</xdr:wsDr>'
      ),
      'xl/drawings/_rels/drawing1.xml.rels': bytes(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rIdChart" Type="${REL}/chart" Target="../charts/chart1.xml"/><Relationship Id="rIdChartEx" Type="${REL}/chartEx" Target="../charts/chartEx1.xml"/></Relationships>`
      ),
      'xl/charts/chartEx1.xml': bytes(
        '<cx:chartSpace xmlns:cx="http://schemas.microsoft.com/office/drawing/2014/chartex">' +
          '<cx:date1904 val="0"/><cx:lang val="zh-CN"/><cx:roundedCorners val="0"/>' +
          '<cx:chartEx>' +
          '<cx:title><cx:tx><cx:strRef><cx:f>Data!$A$1</cx:f>' +
          '<cx:strCache><cx:ptCount val="1"/><cx:pt idx="0"><cx:v>层次图</cx:v></cx:pt></cx:strCache>' +
          '</cx:strRef></cx:tx></cx:title>' +
          '<cx:plotArea><cx:plotAreaRegion>' +
          '<cx:series layoutId="treemap">' +
          '<cx:tx><cx:strRef><cx:f>Summary!$B$1</cx:f></cx:strRef></cx:tx>' +
          '<cx:data>' +
          '<cx:numDim><cx:f>Data!$B$2:$B$5</cx:f><cx:lvls count="1"/></cx:numDim>' +
          '<cx:strDim><cx:f>Summary!$A$2:$A$5</cx:f><cx:lvls count="1"/></cx:strDim>' +
          '</cx:data>' +
          '</cx:series>' +
          '<cx:axis id="axis0"/>' +
          '</cx:plotAreaRegion></cx:plotArea>' +
          '</cx:chartEx>' +
          '</cx:chartSpace>'
      ),
      'xl/ctrlProps/ctrlProp1.xml': bytes(
        `<formControlPr xmlns="${X14}" objectType="List" fmlaLink="Data!$A$9" fmlaRange="Summary!$A$2:$A$5" sel="1" lockText="1" noThreeD="1"/>`
      ),
      'xl/drawings/vmlDrawing1.vml': bytes(
        '<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel">' +
          '<o:shapelayout v:ext="edit"><o:idmap v:ext="edit" data="1"/></o:shapelayout>' +
          '<v:shape id="_x0000_s1025" type="#_x0000_t201" style="position:absolute" filled="f">' +
          '<x:ClientData ObjectType="List">' +
          '<x:Anchor>1, 15, 5, 10, 3, 45, 12, 5</x:Anchor>' +
          '<x:AutoFill>False</x:AutoFill><x:AutoLine>False</x:AutoLine>' +
          '<x:Checked>Unchecked</x:Checked><x:NoThreeD/>' +
          '</x:ClientData>' +
          '</v:shape>' +
          '</xml>'
      ),
      'xl/drawings/_rels/vmlDrawing1.vml.rels': bytes(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rIdCtrl" Type="${REL}/ctrlProp" Target="../ctrlProps/ctrlProp1.xml"/></Relationships>`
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

  /** `docProps/app.xml` the way Excel writes it: the worksheet titles come
   * first in `TitlesOfParts`, bounded by the first `HeadingPairs` count, then
   * the defined-name titles — one of which reads exactly like a worksheet, to
   * prove the region boundary holds. */
  function appPropertiesWorkbook(headingCount = 2): Uint8Array {
    const EXT = 'http://schemas.openxmlformats.org/officeDocument/2006/extended-properties';
    const VT = 'http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes';
    const archive = new OoxmlPackage(referencedWorkbook());
    return archive.replaceParts({
      '[Content_Types].xml': bytes(
        new TextDecoder()
          .decode(archive.part('[Content_Types].xml'))
          .replace(
            '</Types>',
            '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>'
          )
      ),
      'docProps/app.xml': bytes(
        `<Properties xmlns="${EXT}" xmlns:vt="${VT}"><Application>Microsoft Excel</Application><DocSecurity>0</DocSecurity><HeadingPairs><vt:vector size="4" baseType="variant"><vt:variant><vt:lpstr>Worksheets</vt:lpstr></vt:variant><vt:variant><vt:i4>${headingCount}</vt:i4></vt:variant><vt:variant><vt:lpstr>Named Ranges</vt:lpstr></vt:variant><vt:variant><vt:i4>3</vt:i4></vt:variant></vt:vector></HeadingPairs><TitlesOfParts><vt:vector size="5" baseType="lpstr"><vt:lpstr>Data</vt:lpstr><vt:lpstr>Summary</vt:lpstr><vt:lpstr>Total</vt:lpstr><vt:lpstr>Data</vt:lpstr><vt:lpstr>Scoped</vt:lpstr></vt:vector></TitlesOfParts></Properties>`
      )
    });
  }

  test('worksheet titles in docProps/app.xml follow the rename past same-named defined titles', () => {
    const engine = new XlsxFormatEngine();
    const source = appPropertiesWorkbook();
    const result = engine.apply(source, [{ type: 'renameSheet', sheetId: 's5', name: 'Report' }]);
    const archive = new OoxmlPackage(result.document);
    const app = new TextDecoder().decode(archive.part('docProps/app.xml'));
    const titles = app.slice(app.indexOf('<TitlesOfParts>'));
    // The worksheet region follows the rename; the defined-name title that
    // reads exactly like the old sheet name stays put, and so do the counts.
    expect(titles).toContain('<vt:lpstr>Report</vt:lpstr>');
    expect(titles).toContain('<vt:lpstr>Summary</vt:lpstr>');
    expect(titles.match(/<vt:lpstr>Data<\/vt:lpstr>/g)).toHaveLength(1);
    expect(app).toContain('<vt:i4>2</vt:i4>');
    expect(app).toContain('<vt:vector size="5" baseType="lpstr">');
    expectPackageIntact(new OoxmlPackage(source), archive);
  });

  test.each(['D<!-- split -->ata', 'Da<?split title?>ta', 'Data<!-- split -->'])(
    'renames the complete app.xml title %s while preserving XML markup',
    (title) => {
      const archive = new OoxmlPackage(appPropertiesWorkbook());
      const xml = new TextDecoder().decode(archive.part('docProps/app.xml'));
      const source = archive.replaceParts({
        'docProps/app.xml': bytes(
          xml.replace('<vt:lpstr>Data</vt:lpstr>', `<vt:lpstr>${title}</vt:lpstr>`)
        )
      });
      const result = new XlsxFormatEngine().apply(source, [
        { type: 'renameSheet', sheetId: 's5', name: 'R&D' }
      ]);
      const updated = new OoxmlPackage(result.document);
      const expected = xml.replace(
        '<vt:lpstr>Data</vt:lpstr>',
        `<vt:lpstr>R&amp;D${title.includes('<?') ? '<?split title?>' : '<!-- split -->'}</vt:lpstr>`
      );
      expect(new TextDecoder().decode(updated.part('docProps/app.xml'))).toBe(expected);
      expectPackageIntact(new OoxmlPackage(source), updated);
    }
  );

  test('app.xml title with only a matching text prefix stays byte-identical', () => {
    const archive = new OoxmlPackage(appPropertiesWorkbook());
    const xml = new TextDecoder().decode(archive.part('docProps/app.xml'));
    const original = bytes(
      xml.replace('<vt:lpstr>Data</vt:lpstr>', '<vt:lpstr>Data<!-- split -->Other</vt:lpstr>')
    );
    const source = archive.replaceParts({ 'docProps/app.xml': original });
    const result = new XlsxFormatEngine().apply(source, [
      { type: 'renameSheet', sheetId: 's5', name: 'Report' }
    ]);
    expect(new OoxmlPackage(result.document).part('docProps/app.xml')).toEqual(original);
  });

  test('a renamed worksheet title is escaped in docProps/app.xml', () => {
    const engine = new XlsxFormatEngine();
    const source = appPropertiesWorkbook();
    const result = engine.apply(source, [{ type: 'renameSheet', sheetId: 's5', name: 'R&D' }]);
    const app = new TextDecoder().decode(
      new OoxmlPackage(result.document).part('docProps/app.xml')
    );
    expect(app).toContain('<vt:lpstr>R&amp;D</vt:lpstr>');
  });

  test('app.xml whose heading count does not match the workbook stays byte-identical', () => {
    const engine = new XlsxFormatEngine();
    const source = appPropertiesWorkbook(3);
    const result = engine.apply(source, [{ type: 'renameSheet', sheetId: 's5', name: 'Report' }]);
    // The rename itself succeeds — stale metadata never blocks it — but a
    // region this engine cannot reconcile is left exactly as it was.
    expect(new OoxmlPackage(result.document).part('docProps/app.xml')).toEqual(
      new OoxmlPackage(source).part('docProps/app.xml')
    );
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
    expect(String(inspected.sheetStructureReason)).toContain('复制');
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

    // Chart extension part (treemap): title, series and both dimensions follow,
    // and the cached values that belong to the old references are untouched.
    const chartEx = decode('xl/charts/chartEx1.xml');
    expect(chartEx).toContain('<cx:f>Report!$A$1</cx:f>');
    expect(chartEx).toContain('<cx:f>Summary!$B$1</cx:f>');
    expect(chartEx).toContain('<cx:f>Report!$B$2:$B$5</cx:f>');
    expect(chartEx).toContain('<cx:f>Summary!$A$2:$A$5</cx:f>');
    expect(chartEx).toContain('<cx:v>层次图</cx:v>');

    // Form control: the linked cell and the list source range follow, the
    // control's own identity and state stay.
    const control = decode('xl/ctrlProps/ctrlProp1.xml');
    expect(control).toContain('fmlaLink="Report!$A$9"');
    expect(control).toContain('fmlaRange="Summary!$A$2:$A$5"');
    expect(control).toContain('objectType="List"');

    // Shape hyperlink: both the DrawingML location and the `textlink` copy of
    // the same jump follow the rename.
    const drawing = decode('xl/drawings/drawing1.xml');
    expect(drawing).toContain('location="Report!B2"');
    expect(drawing).toContain('textlink="Report!B2"');

    // Internal hyperlink stored as a `#` fragment in the worksheet
    // relationships follows too; the `location` that repeats the same jump
    // follows with it, so the two spellings cannot drift apart.
    expect(summary).toContain('location="Report!C5"');
    const sheetRelations = decode('xl/worksheets/_rels/sheet1.xml.rels');
    expect(sheetRelations).toContain('Target="#Report!C5" TargetMode="External"');

    // Defined names: the local one follows, the external one stays verbatim.
    const workbook = decode('xl/workbook.xml');
    expect(workbook).toContain('<definedName name="ExternalTotal">[1]Data!$A$1</definedName>');
    expect(workbook).toContain('<definedName name="NamedTotal">Report!$A$1</definedName>');

    // The external link part (another workbook's own sheets), the pivot
    // records, the legacy VML shapes and the drawing relationships survive
    // unchanged: a rename touches references, never the package graph.
    const before = new OoxmlPackage(source);
    for (const part of [
      'xl/externalLinks/externalLink1.xml',
      'xl/externalLinks/_rels/externalLink1.xml.rels',
      'xl/pivotCache/pivotCacheRecords1.xml',
      'xl/drawings/vmlDrawing1.vml',
      'xl/drawings/_rels/vmlDrawing1.vml.rels',
      'xl/drawings/_rels/drawing1.xml.rels'
    ]) {
      expect(archive.part(part), `${part} must stay byte-identical`).toEqual(before.part(part));
    }
    expect(archive.names()).toEqual(before.names());
    expectPackageIntact(before, archive);
    expect(sheetIdentities(archive)).toEqual(sheetIdentities(before));
    // The chart caches keep the values Excel wrote; only the formulas moved.
    expect(decode('xl/charts/chart1.xml')).toContain('<c:v>标题</c:v>');

    // Deleting the renamed source invalidates chart references while keeping
    // the surviving pivot cache and its historical source name verbatim.
    const deleted = engine.apply(result.document, [{ type: 'deleteSheet', sheetId: 's5' }]);
    const afterDelete = new OoxmlPackage(deleted.document);
    expectPackageConsistent(afterDelete);
    for (const part of [
      'xl/pivotCache/pivotCacheDefinition1.xml',
      'xl/pivotCache/pivotCacheRecords1.xml'
    ])
      expect(afterDelete.part(part), `${part} stays verbatim`).toEqual(archive.part(part));
    expect(
      (deleted.metadata.sheets as Array<Record<string, unknown>>).map((sheet) => sheet.name)
    ).toEqual(['Summary']);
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
          new TextDecoder()
            .decode(original.part(part))
            .replace(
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
        type === 'renameSheet' ? { type, sheetId: 's5', name: 'Report' } : { type, sheetId: 's5' }
      ]);
      const xml = new TextDecoder().decode(new OoxmlPackage(result.document).part(part));
      const dead = type === 'deleteSheet';
      const formula1 = dead ? '#REF!' : 'Report!$A$1';
      const formula2 = dead
        ? 'IF(Summary!A1="Data!A1",#REF!,0)'
        : 'IF(Summary!A1="Data!A1",Report!A2,0)';
      expect(xml).toContain(`<x14:formula1><xm:f>${formula1}</xm:f></x14:formula1>`);
      expect(xml).toContain(`<x14:formula2><xm:f>${formula2}</xm:f></x14:formula2>`);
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
      const formula = type === 'deleteSheet' ? '#REF!&gt;0' : 'Report!$A$1&gt;0';
      expect(xml).toContain(`<x14:formula><xm:f>${formula}</xm:f></x14:formula>`);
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
      expect(sheet.deleteBlocked).toBe(true);
      expect(String(sheet.deleteReason)).toContain('保护');
    }
    expect(() =>
      engine.apply(source, [{ type: 'renameSheet', sheetId: 's5', name: 'Report' }])
    ).toThrow(/protected/);
    expect(() => engine.apply(source, [{ type: 'deleteSheet', sheetId: 's5' }])).toThrow(
      /protected/
    );
  });

  test('reports per-sheet delete capability with the exact blocker', () => {
    const engine = new XlsxFormatEngine();
    const source = structuredWorkbook();
    const inspected = engine.inspect(source).metadata;
    const inspectedSheets = inspected.sheets as Array<Record<string, unknown>>;
    // Data owns nothing, and the chart title and series on Summary no longer
    // block its delete: they follow it to #REF! like cell formulas (#378). The
    // pivot cache keeps its historical snapshot, and the external `[1]Data`
    // reference belongs to another workbook and never blocks.
    expect(inspectedSheets[0]).not.toHaveProperty('deleteBlocked');
    expect(inspectedSheets[0]).not.toHaveProperty('deleteReason');
    // Summary owns the drawing (chart) and the table part through its own
    // worksheet relationships, so deleting it needs their lifecycle.
    expect(inspectedSheets[1]!.deleteBlocked).toBe(true);
    expect(String(inspectedSheets[1]!.deleteReason)).toContain('对象');
    // Duplicate keeps the whole-workbook lock, with a reason about duplicate
    // only — delete no longer appears in it.
    expect(inspected.sheetStructureEditable).toBe(false);
    expect(String(inspected.sheetStructureReason)).not.toContain('删除');
    const deleted = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's5' }]);
    expectPackageConsistent(new OoxmlPackage(deleted.document));
    expect(() => engine.apply(source, [{ type: 'deleteSheet', sheetId: 's6' }])).toThrow(
      /not removable yet/
    );
  });

  test('deletes a worksheet unrelated to the charts, tables and pivots', () => {
    const engine = new XlsxFormatEngine();
    // Rewire every chart and pivot source onto Summary, leaving Data plain:
    // the objects stay in the workbook but none of them owns or names Data,
    // so deleting it no longer needs the whole workbook to be locked. The
    // external `[1]Data` chart reference stays — it is another workbook's
    // own Data sheet.
    const original = new OoxmlPackage(structuredWorkbook());
    const source = original.replaceParts({
      'xl/charts/chart1.xml': bytes(
        new TextDecoder()
          .decode(original.part('xl/charts/chart1.xml'))
          .replace('Data!$A$1', 'Summary!$A$1')
          .replace('Data!$B$2:$B$5', 'Summary!$B$2:$B$5')
      ),
      'xl/charts/chartEx1.xml': bytes(
        new TextDecoder()
          .decode(original.part('xl/charts/chartEx1.xml'))
          .replace('Data!$A$1', 'Summary!$A$1')
          .replace('Data!$B$2:$B$5', 'Summary!$B$2:$B$5')
      ),
      'xl/pivotCache/pivotCacheDefinition1.xml': bytes(
        new TextDecoder()
          .decode(original.part('xl/pivotCache/pivotCacheDefinition1.xml'))
          .replace('sheet="Data"', 'sheet="Summary"')
      )
    });
    const inspected = engine.inspect(source).metadata;
    const inspectedSheets = inspected.sheets as Array<Record<string, unknown>>;
    expect(inspectedSheets[0]).not.toHaveProperty('deleteBlocked');
    expect(inspectedSheets[1]!.deleteBlocked).toBe(true);

    const result = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's5' }]);
    expect(result.metadata).toMatchObject({
      statistics: { sheets: 1 },
      sheets: [{ sheetId: 's6', name: 'Summary' }]
    });
    const archive = new OoxmlPackage(result.document);
    // The objects survive untouched — object identity, formulas and caches
    // belong to Summary now and the next open recalculates the dependents.
    for (const part of [
      'xl/charts/chart1.xml',
      'xl/charts/chartEx1.xml',
      'xl/pivotCache/pivotCacheDefinition1.xml'
    ]) {
      expect(archive.part(part)).toEqual(new OoxmlPackage(source).part(part));
    }
    // The surviving table's calculated-column formula names the deleted sheet,
    // so it follows the delete to #REF! while the structured reference stays.
    const table = new TextDecoder().decode(archive.part('xl/tables/table1.xml'));
    expect(table).toContain('SUM(#REF!)');
    expect(table).toContain('Table1[[#This Row],[项目]]');
    // The surviving sheet's own relationships change on purpose: the `#`
    // fragment that jumped to the deleted sheet follows it to #REF!.
    const survivingRels = new TextDecoder().decode(
      archive.part('xl/worksheets/_rels/sheet1.xml.rels')
    );
    expect(survivingRels).toContain(`Target="##REF!"`);
    expect(survivingRels).toContain(`Type="${REL}/drawing"`);
    // The local defined name follows the deleted sheet to #REF! while the
    // external one (another workbook's Data) stays verbatim.
    const workbook = new TextDecoder().decode(archive.part('xl/workbook.xml'));
    expect(workbook).toContain('<definedName name="ExternalTotal">[1]Data!$A$1</definedName>');
    expect(workbook).toContain('<definedName name="NamedTotal">#REF!</definedName>');
    // The survivor still owns its drawing and table, so it stays
    // undeletable while duplicate keeps the whole-workbook lock.
    const after = engine.inspect(result.document).metadata;
    expect(after.sheetStructureEditable).toBe(false);
    expect((after.sheets as Array<Record<string, unknown>>)[0]!.deleteBlocked).toBe(true);
  });

  test('deletes a chart data source worksheet and keeps the chart with invalidated references', () => {
    const engine = new XlsxFormatEngine();
    // A chart-only workbook on Keeper: the chart title and one series read
    // Data, the second series is an external `[1]Data` reference (another
    // workbook's own sheet), and the deleted series keeps a cached snapshot
    // that must never be drawn again (#378). No tables, pivots or external
    // link parts: cell edits stay available so a recalculation save can be
    // exercised end to end.
    const CHART = 'http://schemas.openxmlformats.org/drawingml/2006/chart';
    const CHART_EX = 'http://schemas.microsoft.com/office/drawing/2014/chartex';
    const DRAWING = 'http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing';
    const added = new OoxmlPackage(
      engine.apply(fixture(blank), [{ type: 'addSheet', name: 'Keeper' }]).document
    );
    const source = added.replaceParts({
      'xl/worksheets/sheet1.xml': bytes(
        `<worksheet xmlns="${SHEET}" xmlns:r="${REL}"><sheetData><row r="1"><c r="B1"><v>2</v></c><c r="C1"><v>3</v></c></row></sheetData><drawing r:id="rIdDrw"/></worksheet>`
      ),
      'xl/worksheets/_rels/sheet1.xml.rels': bytes(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rIdDrw" Type="${REL}/drawing" Target="../drawings/drawing1.xml"/></Relationships>`
      ),
      'xl/drawings/drawing1.xml': bytes(
        `<xdr:wsDr xmlns:xdr="${DRAWING}" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${REL}">` +
          '<xdr:twoCellAnchor><xdr:from><xdr:col>1</xdr:col><xdr:row>1</xdr:row></xdr:from><xdr:to><xdr:col>7</xdr:col><xdr:row>12</xdr:row></xdr:to>' +
          '<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="1" name="图表 1"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>' +
          `<a:graphic><a:graphicData uri="${CHART}"><c:chart xmlns:c="${CHART}" r:id="rIdChart"/></a:graphicData></a:graphic>` +
          '</xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor></xdr:wsDr>'
      ),
      'xl/drawings/_rels/drawing1.xml.rels': bytes(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rIdChart" Type="${REL}/chart" Target="../charts/chart1.xml"/><Relationship Id="rIdChartEx" Type="${REL}/chartEx" Target="../charts/chartEx1.xml"/></Relationships>`
      ),
      'xl/charts/chart1.xml': bytes(
        `<c:chartSpace xmlns:c="${CHART}" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
          '<c:chart>' +
          '<c:title><c:tx><c:strRef><c:f>Data!$A$1</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>标题</c:v></c:pt></c:strCache></c:strRef></c:tx></c:title>' +
          '<c:plotArea><c:barChart><c:grouping val="clustered"/>' +
          '<c:ser><c:idx val="0"/><c:order val="0"/>' +
          '<c:tx><c:strRef><c:f>Keeper!$B$1</c:f></c:strRef></c:tx>' +
          '<c:cat><c:numRef><c:f>Keeper!$A$2:$A$4</c:f></c:numRef></c:cat>' +
          '<c:val><c:numRef><c:f>Data!$B$2:$B$4</c:f><c:numCache><c:ptCount val="3"/>' +
          '<c:pt idx="0"><c:v>11</c:v></c:pt><c:pt idx="1"><c:v>12</c:v></c:pt>' +
          '<c:pt idx="2"><c:v>13</c:v></c:pt></c:numCache></c:numRef></c:val>' +
          '</c:ser>' +
          '<c:ser><c:idx val="1"/><c:order val="1"/>' +
          '<c:tx><c:strRef><c:f>[1]Data!$B$1</c:f></c:strRef></c:tx>' +
          '<c:val><c:numRef><c:f>Keeper!$C$1:$C$1</c:f><c:numCache><c:ptCount val="1"/><c:pt idx="0"><c:v>3</c:v></c:pt></c:numCache></c:numRef></c:val>' +
          '</c:ser>' +
          '<c:axId val="1"/><c:axId val="2"/>' +
          '</c:barChart></c:plotArea>' +
          '</c:chart>' +
          '</c:chartSpace>'
      ),
      'xl/charts/chartEx1.xml': bytes(
        `<cx:chartSpace xmlns:cx="${CHART_EX}">` +
          '<cx:chartEx><cx:title><cx:tx><cx:strRef><cx:f>Data!$A$1</cx:f></cx:strRef></cx:tx></cx:title>' +
          '<cx:plotArea><cx:plotAreaRegion><cx:series layoutId="treemap">' +
          '<cx:tx><cx:strRef><cx:f>Keeper!$B$1</cx:f></cx:strRef></cx:tx>' +
          '<cx:data><cx:numDim><cx:f>Data!$B$2:$B$4</cx:f></cx:numDim>' +
          '<cx:strDim><cx:f>Keeper!$A$2:$A$4</cx:f></cx:strDim></cx:data>' +
          '</cx:series></cx:plotAreaRegion></cx:plotArea></cx:chartEx></cx:chartSpace>'
      ),
      '[Content_Types].xml': bytes(
        new TextDecoder()
          .decode(added.part('[Content_Types].xml'))
          .replace(
            '</Types>',
            `<Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>` +
              `<Override PartName="/xl/charts/chart1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>` +
              `<Override PartName="/xl/charts/chartEx1.xml" ContentType="application/vnd.ms-office.chartex+xml"/></Types>`
          )
      )
    });
    const inspectedSheets = engine.inspect(source).metadata.sheets as Array<
      Record<string, unknown>
    >;
    // The chart no longer locks the delete: its references follow the sheet.
    expect(inspectedSheets[0]).not.toHaveProperty('deleteBlocked');

    // A title can lose its source independently of the numeric series.
    const titleOnlySource = new OoxmlPackage(source).replaceParts({
      'xl/charts/chart1.xml': bytes(
        new TextDecoder()
          .decode(new OoxmlPackage(source).part('xl/charts/chart1.xml'))
          .replace('Data!$B$2:$B$4', 'Keeper!$B$2:$B$4')
      )
    });
    const titleOnlyResult = engine.apply(titleOnlySource, [{ type: 'deleteSheet', sheetId: 's5' }]);
    const titleOnlySheets = engine.inspect(titleOnlyResult.document).metadata.sheets as Array<
      Record<string, unknown>
    >;
    const titleOnlyChart = (titleOnlySheets[0]!['charts'] as Array<Record<string, unknown>>)[0]!;
    expect(titleOnlyChart['titleSourceDeleted']).toBe(true);
    expect(titleOnlyChart['dataSourceDeleted']).toBeUndefined();
    expect(String(titleOnlyChart['svg'])).toContain('标题数据源已删除');

    const result = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's5' }]);
    const after = new OoxmlPackage(result.document);
    expectPackageConsistent(after);
    // The chart survives: the Data references became #REF! with the cached
    // snapshot kept as history, the Keeper references and the external
    // workbook reference are untouched.
    const chart = new TextDecoder().decode(after.part('xl/charts/chart1.xml'));
    expect(chart).toContain('<c:f>#REF!</c:f>');
    expect(chart).toContain('<c:f>Keeper!$A$2:$A$4</c:f>');
    expect(chart).toContain('<c:numCache><c:ptCount val="3"/><c:pt idx="0"><c:v>11</c:v></c:pt>');
    expect(chart).toContain('<c:f>Keeper!$A$2:$A$4</c:f>');
    expect(chart).toContain('<c:f>Keeper!$C$1:$C$1</c:f>');
    expect(chart).toContain('<c:f>[1]Data!$B$1</c:f>');
    // Chart extensions follow the same rules.
    const chartEx = new TextDecoder().decode(after.part('xl/charts/chartEx1.xml'));
    expect(chartEx).toContain('<cx:f>#REF!</cx:f>');
    expect(chartEx).toContain('<cx:f>Keeper!$A$2:$A$4</cx:f>');

    // The view names the series that lost its data source, the render says
    // so instead of drawing the snapshot, and a recalculating save keeps the
    // same states for the next open.
    const viewOf = (document: Uint8Array) => {
      const sheets = engine.inspect(document).metadata.sheets as Array<Record<string, unknown>>;
      return (sheets[0]!['charts'] as Array<Record<string, unknown>>)[0]!;
    };
    const chartView = viewOf(result.document);
    expect(chartView['dataSourceDeleted']).toEqual(['系列 1']);
    expect(String(chartView['svg'])).toContain('数据源已删除');
    expect(String(chartView['svg'])).not.toContain('>11<');
    expect(String(chartView['svg'])).toContain('>3</text>');
    const saved = engine.apply(result.document, [
      { type: 'setRangeValues', sheetId: 's6', range: 'E1', parseFormulas: false, values: [[7]] }
    ]);
    expect(
      new TextDecoder().decode(new OoxmlPackage(saved.document).part('xl/charts/chart1.xml'))
    ).toContain('<c:f>#REF!</c:f>');
    const reopened = viewOf(saved.document);
    expect(reopened['dataSourceDeleted']).toEqual(['系列 1']);
    expect(String(reopened['svg'])).toContain('数据源已删除');
  });

  /** A workbook where the pivot tables and their caches are wired the way
   * Excel writes them: the pivot table hangs off a worksheet relationship, it
   * reaches its cache definition through its own `.rels`, the definition
   * points at its records, and the workbook registers the cache in
   * `<pivotCaches>` through a workbook relationship. `cacheId` pairs the two
   * registrations. */
  function pivotWorkbook(options: {
    /** Pivot tables to place: the worksheet that owns each one. */
    owners: string[];
    /** The cache definition each pivot table pivots from (index into the
     * pivot table list), so two tables can share one cache. */
    caches: number[];
    /** The sheet each cache definition sources. */
    sources: string[];
  }): Uint8Array {
    const engine = new XlsxFormatEngine();
    const added = engine.apply(fixture(blank), [
      { type: 'addSheet', name: 'Keeper' },
      { type: 'addSheet', name: 'Pivot' }
    ]);
    const base = new OoxmlPackage(added.document);
    // Resolve each sheet name to its real worksheet part through the workbook
    // relationships, so the fixture does not depend on which part id addSheet
    // happened to hand out.
    const workbookRoot = parseXml(base.part('xl/workbook.xml'));
    const workbookRelations = parseXml(base.part('xl/_rels/workbook.xml.rels'));
    const partOfRelationship = new Map<string, string>();
    for (const relationship of directChildren(workbookRelations, PACKAGE_REL, 'Relationship')) {
      const id = attr(relationship, 'Id');
      const target = attr(relationship, 'Target');
      if (id && target) partOfRelationship.set(id, relationTargetPart('xl', target));
    }
    const sheetPartOf = (name: string): string => {
      for (const group of directChildren(workbookRoot, SHEET, 'sheets'))
        for (const sheet of directChildren(group, SHEET, 'sheet'))
          if (attr(sheet, 'name') === name) {
            const id = attr(sheet, 'id', REL);
            const part = id ? partOfRelationship.get(id) : undefined;
            if (part) return part;
          }
      throw new Error(`worksheet ${name} is missing from the fixture`);
    };
    const patches: Record<string, Uint8Array> = {};
    const types: string[] = [];
    const workbookRels: string[] = [];
    const pivotCaches: string[] = [];
    // Every pivot table gets its own worksheet relationship id, so a sheet
    // owning two of them stays unambiguous.
    const sheetRelations = new Map<string, string[]>();
    for (const [position, owner] of options.owners.entries()) {
      const table = `xl/pivotTables/pivotTable${position + 1}.xml`;
      const cache = `xl/pivotCache/pivotCacheDefinition${options.caches[position]! + 1}.xml`;
      patches[table] = bytes(
        `<pivotTableDefinition xmlns="${SHEET}" xmlns:r="${REL}" name="PivotTable${position + 1}" cacheId="${options.caches[position]! + 1}" dataOnRows="1"/>`
      );
      patches[`xl/pivotTables/_rels/pivotTable${position + 1}.xml.rels`] = bytes(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rIdCache" Type="${REL}/pivotCacheDefinition" Target="../pivotCache/pivotCacheDefinition${options.caches[position]! + 1}.xml"/></Relationships>`
      );
      types.push(
        `<Override PartName="/${table}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.pivotTable+xml"/>`
      );
      const ids = sheetRelations.get(owner) ?? [];
      ids.push(
        `<Relationship Id="rIdPivot${position + 1}" Type="${REL}/pivotTable" Target="../${table.slice('xl/'.length)}"/>`
      );
      sheetRelations.set(owner, ids);
      // `cache` is kept for the assertions below.
      void cache;
    }
    for (const [owner, relationships] of sheetRelations) {
      const part = sheetPartOf(owner);
      const rels = `xl/worksheets/_rels/${part.slice('xl/worksheets/'.length)}.rels`;
      patches[rels] = bytes(
        `<Relationships xmlns="${PACKAGE_REL}">${relationships.join('')}</Relationships>`
      );
    }
    for (const [index, source] of options.sources.entries()) {
      const definition = `xl/pivotCache/pivotCacheDefinition${index + 1}.xml`;
      const records = `xl/pivotCache/pivotCacheRecords${index + 1}.xml`;
      patches[definition] = bytes(
        `<pivotCacheDefinition xmlns="${SHEET}" xmlns:r="${REL}" r:id="rIdPCR" refreshedVersion="3" recordCount="1">` +
          `<cacheSource type="worksheet"><worksheetSource ref="A1:B3" sheet="${source}"/></cacheSource>` +
          '<cacheFields count="1"><cacheField name="项目" numFmtId="0"><sharedItems count="1"><s v="a"/></sharedItems></cacheField></cacheFields>' +
          '</pivotCacheDefinition>'
      );
      patches[`xl/pivotCache/_rels/pivotCacheDefinition${index + 1}.xml.rels`] = bytes(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rIdPCR" Type="${REL}/pivotCacheRecords" Target="pivotCacheRecords${index + 1}.xml"/></Relationships>`
      );
      patches[records] = bytes(
        `<pivotCacheRecords xmlns="${SHEET}" count="1"><r><x v="0"/></r></pivotCacheRecords>`
      );
      types.push(
        `<Override PartName="/${definition}" ContentType="application/vnd.openxmlformats.spreadsheetml.pivotCacheDefinition+xml"/>`,
        `<Override PartName="/${records}" ContentType="application/vnd.openxmlformats.spreadsheetml.pivotCacheRecords+xml"/>`
      );
      workbookRels.push(
        `<Relationship Id="rIdCache${index + 1}" Type="${REL}/pivotCacheDefinition" Target="${definition.slice('xl/'.length)}"/>`
      );
      pivotCaches.push(`<pivotCache cacheId="${index + 1}" r:id="rIdCache${index + 1}"/>`);
    }
    // Content types keep the real spreadsheetml media types; the fixture above
    // already declares the pivot table one correctly.
    patches['[Content_Types].xml'] = bytes(
      new TextDecoder()
        .decode(base.part('[Content_Types].xml'))
        .replace('</Types>', `${types.join('')}</Types>`)
    );
    patches['xl/_rels/workbook.xml.rels'] = bytes(
      new TextDecoder()
        .decode(base.part('xl/_rels/workbook.xml.rels'))
        .replace('</Relationships>', `${workbookRels.join('')}</Relationships>`)
    );
    patches['xl/workbook.xml'] = bytes(
      new TextDecoder()
        .decode(base.part('xl/workbook.xml'))
        .replace('</sheets>', `</sheets><pivotCaches>${pivotCaches.join('')}</pivotCaches>`)
    );
    return base.replaceParts(patches);
  }

  /** The sheetId Excel assigned to a sheet name, so a test can delete by
   * name instead of hard-coding the identity the fixture happened to get. */
  const sheetIdOf = (source: Uint8Array, name: string): string => {
    const root = parseXml(new OoxmlPackage(source).part('xl/workbook.xml'));
    for (const group of directChildren(root, SHEET, 'sheets'))
      for (const sheet of directChildren(group, SHEET, 'sheet'))
        if (attr(sheet, 'name') === name) return `s${attr(sheet, 'sheetId')}`;
    throw new Error(`worksheet ${name} is missing`);
  };

  test.each([
    {
      part: 'xl/slicerCaches/slicerCache1.xml',
      namespace: '2009/9/main',
      root: 'slicerCacheDefinition',
      child: 'tabular'
    },
    {
      part: 'xl/timelineCaches/timelineCache1.xml',
      namespace: '2010/11/main',
      root: 'timelineCacheDefinition',
      child: 'state'
    }
  ])(
    'recycles the extension cache that names a recycled cache by ID in $part',
    ({ part, namespace, root, child }) => {
      const engine = new XlsxFormatEngine();
      const base = pivotWorkbook({ owners: ['Pivot'], caches: [0], sources: ['Data'] });
      const extension = (id: string): Uint8Array =>
        bytes(
          `<${root} xmlns="http://schemas.microsoft.com/office/spreadsheetml/${namespace}" name="Filter1" sourceName="项目"><${child} pivotCacheId="${id}"/></${root}>`
        );
      const source = new OoxmlPackage(base).replaceParts({ [part]: extension('1') });
      const sheetId = sheetIdOf(source, 'Pivot');
      const sheets = engine.inspect(source).metadata.sheets as Array<Record<string, unknown>>;
      const sheet = sheets.find((entry) => entry.sheetId === sheetId)!;
      // The cache names the workbook cache ID the deleted sheet's pivot table
      // pivots from, so it follows the recycled definition: Excel removes a
      // slicer with its pivot table (#378).
      expect(sheet.deleteBlocked).toBeUndefined();
      const result = engine.apply(source, [{ type: 'deleteSheet', sheetId }]);
      const archive = new OoxmlPackage(result.document);
      expect(archive.has(part)).toBe(false);
      expect(archive.has('xl/pivotCache/pivotCacheDefinition1.xml')).toBe(false);
      expectPackageConsistent(archive);

      // An unrelated cache ID must not disable the deletion either: nothing in
      // the cascade names that cache, so the extension part stays verbatim.
      const unrelated = new OoxmlPackage(base).replaceParts({ [part]: extension('99') });
      const kept = engine.apply(unrelated, [{ type: 'deleteSheet', sheetId }]);
      const after = new OoxmlPackage(kept.document);
      expect(after.part(part)).toEqual(extension('99'));
      expectPackageConsistent(after);
    }
  );

  test.each([false, true])(
    'maintains cache records relationships with surviving user: %s',
    (shared) => {
      const engine = new XlsxFormatEngine();
      const base = pivotWorkbook({
        owners: shared ? ['Pivot', 'Data'] : ['Pivot'],
        caches: shared ? [0, 0] : [0],
        sources: ['Data']
      });
      const rels = 'xl/pivotCache/_rels/pivotCacheRecords1.xml.rels';
      const relationships = bytes(`<Relationships xmlns="${PACKAGE_REL}"/>`);
      const source = new OoxmlPackage(base).replaceParts({ [rels]: relationships });
      const result = engine.apply(source, [
        { type: 'deleteSheet', sheetId: sheetIdOf(source, 'Pivot') }
      ]);
      const archive = new OoxmlPackage(result.document);
      expect(archive.has(rels)).toBe(shared);
      expect(archive.has('xl/pivotCache/pivotCacheRecords1.xml')).toBe(shared);
      if (shared) expect(archive.part(rels)).toEqual(relationships);
      expectPackageConsistent(archive);
    }
  );

  test("deletes a worksheet whose pivot table is the cache's last user", () => {
    const engine = new XlsxFormatEngine();
    // Pivot (sheet1) owns the only pivot table, sourced from Data (sheet9).
    // Deleting Pivot takes the pivot table with it, and the cache definition
    // loses its last user: the whole cache - definition, records, both `.rels`
    // and the workbook registration - is recycled instead of dangling.
    const source = pivotWorkbook({ owners: ['Pivot'], caches: [0], sources: ['Data'] });
    const before = new OoxmlPackage(source);
    expectPackageConsistent(before);
    const inspected = engine.inspect(source).metadata.sheets as Array<Record<string, unknown>>;
    // Data is the cache's source; deleting it keeps the cache as a historical
    // snapshot, so it no longer blocks. Pivot owns the only pivot table and
    // is a plain sheet otherwise.
    expect(inspected[0]).not.toHaveProperty('deleteBlocked');
    expect(inspected[1]).not.toHaveProperty('deleteBlocked');

    const result = engine.apply(source, [
      { type: 'deleteSheet', sheetId: sheetIdOf(source, 'Pivot') }
    ]);
    const archive = new OoxmlPackage(result.document);
    expectPackageConsistent(archive);
    for (const part of [
      'xl/pivotTables/pivotTable1.xml',
      'xl/pivotTables/_rels/pivotTable1.xml.rels',
      'xl/pivotCache/pivotCacheDefinition1.xml',
      'xl/pivotCache/_rels/pivotCacheDefinition1.xml.rels',
      'xl/pivotCache/pivotCacheRecords1.xml'
    ])
      expect(archive.names(), `${part} should be recycled`).not.toContain(part);
    const workbook = new TextDecoder().decode(archive.part('xl/workbook.xml'));
    expect(workbook).not.toContain('pivotCaches');
    expect(workbook).not.toContain('rIdCache1');
    const workbookRels = new TextDecoder().decode(archive.part('xl/_rels/workbook.xml.rels'));
    expect(workbookRels).not.toContain('pivotCacheDefinition');
    // The surviving sheet and its data are untouched.
    expect(archive.part('xl/worksheets/sheet9.xml')).toEqual(
      before.part('xl/worksheets/sheet9.xml')
    );
  });

  test('keeps a pivot cache a surviving pivot table still uses', () => {
    const engine = new XlsxFormatEngine();
    // Two pivot tables share one cache definition: Pivot owns one of them and
    // Data owns the other. Deleting Pivot leaves Data's pivot table - and so
    // the shared cache, its records and the workbook registration - in place.
    const source = pivotWorkbook({
      owners: ['Pivot', 'Data'],
      caches: [0, 0],
      sources: ['Data']
    });
    const before = new OoxmlPackage(source);
    expectPackageConsistent(before);
    // Data owns a pivot table over the same cache it sources; the source
    // delete keeps the cache as a snapshot, so neither sheet is blocked.
    const inspected = engine.inspect(source).metadata.sheets as Array<Record<string, unknown>>;
    expect(inspected[0]).not.toHaveProperty('deleteBlocked');
    expect(inspected[1]).not.toHaveProperty('deleteBlocked');

    const result = engine.apply(source, [
      { type: 'deleteSheet', sheetId: sheetIdOf(source, 'Pivot') }
    ]);
    const archive = new OoxmlPackage(result.document);
    expectPackageConsistent(archive);
    // The deleted sheet's own pivot table goes, the shared cache does not.
    expect(archive.names()).not.toContain('xl/pivotTables/pivotTable1.xml');
    expect(archive.names()).toContain('xl/pivotTables/pivotTable2.xml');
    expect(archive.names()).toContain('xl/pivotCache/pivotCacheDefinition1.xml');
    expect(archive.names()).toContain('xl/pivotCache/pivotCacheRecords1.xml');
    expect(archive.part('xl/pivotCache/pivotCacheDefinition1.xml')).toEqual(
      before.part('xl/pivotCache/pivotCacheDefinition1.xml')
    );
    // The workbook still registers the cache the survivor pivots from.
    const workbook = new TextDecoder().decode(archive.part('xl/workbook.xml'));
    expect(workbook).toContain('<pivotCache cacheId="1" r:id="rIdCache1"/>');
    expect(new TextDecoder().decode(archive.part('xl/_rels/workbook.xml.rels'))).toContain(
      'pivotCache/pivotCacheDefinition1.xml'
    );
  });

  test('deletes a worksheet a surviving pivot cache still sources', () => {
    const engine = new XlsxFormatEngine();
    // Pivot owns a pivot table whose cache sources Data. Deleting Data keeps
    // the cache - definition, records, both `.rels` and the workbook
    // registration - exactly as it was (#378): the source text becomes a
    // historical snapshot, the way Excel leaves a pivot table showing its last
    // data after its source worksheet is deleted, with refresh reporting the
    // broken source instead of succeeding silently.
    const source = pivotWorkbook({ owners: ['Pivot'], caches: [0], sources: ['Data'] });
    const before = new OoxmlPackage(source);
    expectPackageConsistent(before);
    const inspected = engine.inspect(source).metadata.sheets as Array<Record<string, unknown>>;
    expect(inspected[0]).not.toHaveProperty('deleteBlocked');

    const result = engine.apply(source, [
      { type: 'deleteSheet', sheetId: sheetIdOf(source, 'Data') }
    ]);
    const archive = new OoxmlPackage(result.document);
    expectPackageConsistent(archive);
    // Everything the surviving pivot table needs stays byte-identical,
    // including the source text that now names a deleted sheet.
    for (const part of [
      'xl/pivotTables/pivotTable1.xml',
      'xl/pivotTables/_rels/pivotTable1.xml.rels',
      'xl/pivotCache/pivotCacheDefinition1.xml',
      'xl/pivotCache/_rels/pivotCacheDefinition1.xml.rels',
      'xl/pivotCache/pivotCacheRecords1.xml'
    ])
      expect(archive.part(part), `${part} stays verbatim`).toEqual(before.part(part));
    expect(
      new TextDecoder().decode(archive.part('xl/pivotCache/pivotCacheDefinition1.xml'))
    ).toContain('sheet="Data"');
    expect(new TextDecoder().decode(archive.part('xl/workbook.xml'))).toContain(
      '<pivotCache cacheId="1" r:id="rIdCache1"/>'
    );
    // The stale source text never resurfaces as a phantom blocker: another
    // rename follows the live sheets, and deleting the last pivot table user
    // afterwards recycles the whole cache.
    const renamed = engine.apply(result.document, [
      { type: 'renameSheet', sheetId: sheetIdOf(result.document, 'Pivot'), name: 'Report' }
    ]);
    expect(
      (renamed.metadata.sheets as Array<Record<string, unknown>>).some(
        (sheet) => sheet['name'] === 'Report'
      )
    ).toBe(true);
    expect(
      new TextDecoder().decode(
        new OoxmlPackage(renamed.document).part('xl/pivotCache/pivotCacheDefinition1.xml')
      )
    ).toContain('sheet="Data"');
    const recycled = engine.apply(renamed.document, [
      { type: 'deleteSheet', sheetId: sheetIdOf(renamed.document, 'Report') }
    ]);
    const finalArchive = new OoxmlPackage(recycled.document);
    expect(finalArchive.names()).not.toContain('xl/pivotCache/pivotCacheDefinition1.xml');
    expect(finalArchive.names()).not.toContain('xl/pivotCache/pivotCacheRecords1.xml');
    expect(new TextDecoder().decode(finalArchive.part('xl/workbook.xml'))).not.toContain(
      'pivotCaches'
    );
    expectPackageConsistent(finalArchive);
  });

  /** Data (s5, sheet9.xml) owns a drawing with a chart that names Data and
   * Keeper alike, a shared and an exclusive image, a table, comments with
   * their legacy drawing, a threaded comment and printer settings; Keeper
   * (s6, sheet1.xml) owns a drawing that shares one image and carries a `#`
   * fragment hyperlink to Data. */
  function ownedObjectsWorkbook(): Uint8Array {
    const engine = new XlsxFormatEngine();
    const DRAWING = 'http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing';
    const CHART = 'http://schemas.openxmlformats.org/drawingml/2006/chart';
    const added = engine.apply(fixture(blank), [{ type: 'addSheet', name: 'Keeper' }]);
    const base = new OoxmlPackage(added.document);
    return base.replaceParts({
      'xl/worksheets/sheet9.xml': bytes(
        `<worksheet xmlns="${SHEET}" xmlns:r="${REL}">` +
          '<sheetData><row r="1"><c r="A1"><f>Keeper!A1+SUM(SalesTable[金额])</f><v>0</v></c></row></sheetData>' +
          '<drawing r:id="rIdDrw"/>' +
          '<legacyDrawing r:id="rIdVml"/>' +
          '<tableParts count="1"><tablePart r:id="rIdTbl"/></tableParts>' +
          '</worksheet>'
      ),
      'xl/worksheets/_rels/sheet9.xml.rels': bytes(
        `<Relationships xmlns="${PACKAGE_REL}">` +
          `<Relationship Id="rIdDrw" Type="${REL}/drawing" Target="../drawings/drawing1.xml"/>` +
          `<Relationship Id="rIdVml" Type="${REL}/vmlDrawing" Target="../drawings/vmlDrawing1.vml"/>` +
          `<Relationship Id="rIdTbl" Type="${REL}/table" Target="../tables/table1.xml"/>` +
          `<Relationship Id="rIdCmt" Type="${REL}/comments" Target="../comments/comment1.xml"/>` +
          `<Relationship Id="rIdThr" Type="${REL}/threadedComment" Target="../threadedComments/threadedComment1.xml"/>` +
          `<Relationship Id="rIdPrn" Type="${REL}/printerSettings" Target="../printerSettings/printerSettings1.bin"/>` +
          '</Relationships>'
      ),
      'xl/drawings/drawing1.xml': bytes(
        `<xdr:wsDr xmlns:xdr="${DRAWING}" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${REL}">` +
          '<xdr:twoCellAnchor><xdr:from><xdr:col>0</xdr:col><xdr:row>1</xdr:row></xdr:from><xdr:to><xdr:col>6</xdr:col><xdr:row>10</xdr:row></xdr:to>' +
          '<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="1" name="图表 1"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>' +
          `<a:graphic><a:graphicData uri="${CHART}"><c:chart xmlns:c="${CHART}" r:id="rIdChart"/></a:graphicData></a:graphic>` +
          '</xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor>' +
          '<xdr:twoCellAnchor><xdr:from><xdr:col>7</xdr:col><xdr:row>1</xdr:row></xdr:from><xdr:to><xdr:col>8</xdr:col><xdr:row>4</xdr:row></xdr:to>' +
          '<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="2" name="共享图片"/><xdr:cNvPicPr/></xdr:nvPicPr>' +
          '<xdr:blipFill><a:blip r:id="rIdShared"/></xdr:blipFill><xdr:spPr/></xdr:pic>' +
          '<xdr:clientData/></xdr:twoCellAnchor>' +
          '<xdr:twoCellAnchor><xdr:from><xdr:col>9</xdr:col><xdr:row>1</xdr:row></xdr:from><xdr:to><xdr:col>10</xdr:col><xdr:row>4</xdr:row></xdr:to>' +
          '<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="3" name="独占图片"/><xdr:cNvPicPr/></xdr:nvPicPr>' +
          '<xdr:blipFill><a:blip r:id="rIdOwn"/></xdr:blipFill><xdr:spPr/></xdr:pic>' +
          '<xdr:clientData/></xdr:twoCellAnchor>' +
          '</xdr:wsDr>'
      ),
      'xl/drawings/_rels/drawing1.xml.rels': bytes(
        `<Relationships xmlns="${PACKAGE_REL}">` +
          `<Relationship Id="rIdChart" Type="${REL}/chart" Target="../charts/chart1.xml"/>` +
          `<Relationship Id="rIdShared" Type="${REL}/image" Target="../media/image1.png"/>` +
          `<Relationship Id="rIdOwn" Type="${REL}/image" Target="../media/image2.png"/>` +
          '</Relationships>'
      ),
      'xl/charts/chart1.xml': bytes(
        `<c:chartSpace xmlns:c="${CHART}" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${REL}">` +
          '<c:chart><c:plotArea><c:barChart>' +
          '<c:ser><c:tx><c:strRef><c:f>Data!$A$1</c:f></c:strRef></c:tx>' +
          '<c:cat><c:strRef><c:f>Keeper!$B$1</c:f></c:strRef></c:cat>' +
          '<c:val><c:numRef><c:f>Data!$B$2:$B$5</c:f></c:numRef></c:val></c:ser>' +
          '</c:barChart></c:plotArea></c:chart></c:chartSpace>'
      ),
      'xl/charts/_rels/chart1.xml.rels': bytes(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rIdColor" Type="${REL}/chartColorStyle" Target="colors1.xml"/></Relationships>`
      ),
      'xl/charts/colors1.xml': bytes(
        '<cs:colorStyle xmlns:cs="http://schemas.microsoft.com/office/drawing/2012/chartStyle" val="accent1"/>'
      ),
      'xl/media/image1.png': bytes('shared-image'),
      'xl/media/image2.png': bytes('own-image'),
      'xl/comments/comment1.xml': bytes(
        `<comments xmlns="${SHEET}" xmlns:r="${REL}"><authors><author>KeeCo</author></authors><comment ref="A1" authorId="0"><text><r><t>note</t></r></text></comment></comments>`
      ),
      'xl/threadedComments/threadedComment1.xml': bytes(
        '<ThreadedComments xmlns="http://schemas.microsoft.com/office/spreadsheetml/2018/threadedcomments"><threadedComment ref="A1" dT="2026-11-27T00:00:00Z" personId="1"><text>thread</text></threadedComment></ThreadedComments>'
      ),
      'xl/drawings/vmlDrawing1.vml': bytes(
        `<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel">` +
          '<v:shape id="_x0000_s1025" type="#_x0000_t202" style="position:absolute"><v:fill/><v:stroke/><v:textbox><div>note</div></v:textbox>' +
          '<x:ClientData ObjectType="Note"><x:MoveWithCells/><x:Anchor>1, 15, 1, 10, 3, 45, 4, 5</x:Anchor></x:ClientData>' +
          '</v:shape></xml>'
      ),
      'xl/printerSettings/printerSettings1.bin': bytes('printer-settings'),
      'xl/tables/table1.xml': bytes(
        `<table xmlns="${SHEET}" id="1" name="SalesTable" displayName="SalesTable" ref="E2:F5">` +
          '<tableColumns count="2"><tableColumn id="1" name="项目"/><tableColumn id="2" name="金额"/></tableColumns>' +
          '</table>'
      ),
      'xl/worksheets/sheet1.xml': bytes(
        `<worksheet xmlns="${SHEET}" xmlns:r="${REL}">` +
          '<sheetData><row r="1"><c r="A1"><v>7</v></c></row><row r="2"><c r="A2"><f>Data!A1+SUM(Data!B2:B3)</f><v>0</v></c></row></sheetData>' +
          '<hyperlinks><hyperlink ref="C3" r:id="rIdFrag" location="\'Data\'!C5" display="片段链接"/></hyperlinks>' +
          '<drawing r:id="rIdDrw"/>' +
          '</worksheet>'
      ),
      'xl/worksheets/_rels/sheet1.xml.rels': bytes(
        `<Relationships xmlns="${PACKAGE_REL}">` +
          `<Relationship Id="rIdFrag" Type="${REL}/hyperlink" Target="#'Data'!C5" TargetMode="External"/>` +
          `<Relationship Id="rIdDrw" Type="${REL}/drawing" Target="../drawings/drawing2.xml"/>` +
          '</Relationships>'
      ),
      'xl/drawings/drawing2.xml': bytes(
        `<xdr:wsDr xmlns:xdr="${DRAWING}" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${REL}">` +
          '<xdr:twoCellAnchor><xdr:from><xdr:col>1</xdr:col><xdr:row>5</xdr:row></xdr:from><xdr:to><xdr:col>2</xdr:col><xdr:row>8</xdr:row></xdr:to>' +
          '<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="1" name="邻居图片"/><xdr:cNvPicPr/></xdr:nvPicPr>' +
          '<xdr:blipFill><a:blip r:id="rIdImg"/></xdr:blipFill><xdr:spPr/></xdr:pic>' +
          '<xdr:clientData/></xdr:twoCellAnchor></xdr:wsDr>'
      ),
      'xl/drawings/_rels/drawing2.xml.rels': bytes(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rIdImg" Type="${REL}/image" Target="../media/image1.png"/></Relationships>`
      ),
      '[Content_Types].xml': bytes(
        new TextDecoder()
          .decode(base.part('[Content_Types].xml'))
          .replace(
            '</Types>',
            `<Default Extension="png" ContentType="image/png"/><Default Extension="bin" ContentType="application/vnd.openxmlformats-officedocument.printerSettings"/>` +
              `<Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>` +
              `<Override PartName="/xl/drawings/drawing2.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>` +
              `<Override PartName="/xl/charts/chart1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>` +
              `<Override PartName="/xl/charts/colors1.xml" ContentType="application/vnd.ms-office.chartcolorstyle+xml"/>` +
              `<Override PartName="/xl/comments/comment1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.comments+xml"/>` +
              `<Override PartName="/xl/threadedComments/threadedComment1.xml" ContentType="application/vnd.ms-office.spreadsheetmlthreadedcomments+xml"/>` +
              `<Override PartName="/xl/drawings/vmlDrawing1.vml" ContentType="application/vnd.openxmlformats-officedocument.vmlDrawing"/>` +
              `<Override PartName="/xl/tables/table1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.table+xml"/></Types>`
          )
      )
    });
  }

  test('deletes a worksheet with the objects it owns and recycles only unshared resources', () => {
    const engine = new XlsxFormatEngine();
    const source = ownedObjectsWorkbook();
    // The chart the sheet owns names the sheet itself and its neighbour, but
    // it dies with the sheet, so it stops counting as a blocker; the objects
    // it owns never lock the tab either.
    const inspected = engine.inspect(source).metadata;
    const inspectedSheets = inspected.sheets as Array<Record<string, unknown>>;
    expect(inspectedSheets[0]).not.toHaveProperty('deleteBlocked');
    // The neighbour is named by the chart the deleted sheet owns, but that
    // chart survives the neighbour's delete too: its category reference
    // follows the delete to #REF!, so the neighbour is deletable (#378).
    expect(inspectedSheets[1]).not.toHaveProperty('deleteBlocked');

    const result = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's5' }]);
    expect(result.metadata).toMatchObject({ sheets: [{ sheetId: 's6', name: 'Keeper' }] });
    const archive = new OoxmlPackage(result.document);
    // The worksheet, its relationships and every object it owns leave with it.
    for (const part of [
      'xl/worksheets/sheet9.xml',
      'xl/worksheets/_rels/sheet9.xml.rels',
      'xl/drawings/drawing1.xml',
      'xl/drawings/_rels/drawing1.xml.rels',
      'xl/charts/chart1.xml',
      'xl/charts/_rels/chart1.xml.rels',
      'xl/charts/colors1.xml',
      'xl/media/image2.png',
      'xl/comments/comment1.xml',
      'xl/threadedComments/threadedComment1.xml',
      'xl/drawings/vmlDrawing1.vml',
      'xl/printerSettings/printerSettings1.bin',
      'xl/tables/table1.xml'
    ]) {
      expect(archive.has(part), `${part} survives the delete`).toBe(false);
    }
    // The shared image and the neighbour's drawing survive untouched; the
    // neighbour's own worksheet and relationships carry its rewritten
    // references instead.
    for (const part of [
      'xl/media/image1.png',
      'xl/drawings/drawing2.xml',
      'xl/drawings/_rels/drawing2.xml.rels'
    ]) {
      expect(archive.has(part), `${part} left with the deleted sheet`).toBe(true);
      expect(archive.part(part)).toEqual(new OoxmlPackage(source).part(part));
    }
    // Every registration of a removed part goes with it: content types never
    // describe a part that is gone.
    const types = new TextDecoder().decode(archive.part('[Content_Types].xml'));
    expect(types).not.toContain('/xl/drawings/drawing1.xml');
    expect(types).not.toContain('/xl/charts/');
    expect(types).not.toContain('/xl/comments/');
    expect(types).not.toContain('/xl/threadedComments/');
    expect(types).not.toContain('/xl/drawings/vmlDrawing1.vml');
    expect(types).not.toContain('/xl/tables/table1.xml');
    expect(types).toContain('/xl/drawings/drawing2.xml');
    expect(types).toContain('Extension="png"');
    // The survivor's formulas point at #REF! while its fragment hyperlink
    // follows the deleted sheet in the relationship target.
    const keeper = new TextDecoder().decode(archive.part('xl/worksheets/sheet1.xml'));
    expect(keeper).toContain('#REF!+SUM(#REF!)');
    expect(keeper).toContain(`location="#REF!"`);
    const keeperRels = new TextDecoder().decode(
      archive.part('xl/worksheets/_rels/sheet1.xml.rels')
    );
    expect(keeperRels).toContain(`Target="##REF!"`);
    // The remaining package graph is closed: no dangling relationship target,
    // no dead content-type override.
    expectPackageConsistent(archive);
  });

  test('deletes a worksheet with modern comments without recycling the shared author list', () => {
    const engine = new XlsxFormatEngine();
    const base = new OoxmlPackage(
      engine.apply(fixture(blank), [{ type: 'addSheet', name: 'Keeper' }]).document
    );
    const authors = bytes(
      `<personList xmlns="http://schemas.microsoft.com/office/spreadsheetml/2018/threadedcomments"><person displayName="作者" id="{1}" userId="a" providerId="None"/></personList>`
    );
    // Excel hangs both relationships off the worksheet: the comment part is
    // this sheet's, the author list is the workbook's.
    const source = base.replaceParts({
      'xl/worksheets/_rels/sheet9.xml.rels': bytes(
        `<Relationships xmlns="${PACKAGE_REL}">` +
          `<Relationship Id="rIdTC" Type="http://schemas.microsoft.com/office/2017/10/relationships/threadedComment" Target="../threadedComments/threadedComment1.xml"/>` +
          `<Relationship Id="rIdP" Type="http://schemas.microsoft.com/office/2017/10/relationships/person" Target="../persons/person.xml"/>` +
          '</Relationships>'
      ),
      'xl/threadedComments/threadedComment1.xml': bytes(
        `<ThreadedComments xmlns="http://schemas.microsoft.com/office/spreadsheetml/2018/threadedcomments"><threadedComment ref="A1" personId="{1}" id="{2}"><text>hi</text></threadedComment></ThreadedComments>`
      ),
      'xl/persons/person.xml': authors
    });
    const inspected = engine.inspect(source).metadata.sheets as Array<Record<string, unknown>>;
    expect(inspected[0]).not.toHaveProperty('deleteBlocked');

    const result = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's5' }]);
    const archive = new OoxmlPackage(result.document);
    expect(archive.has('xl/threadedComments/threadedComment1.xml')).toBe(false);
    // The author list belongs to the workbook: the surviving sheet's comments
    // still name these authors, so the part stays byte for byte.
    expect(archive.has('xl/persons/person.xml')).toBe(true);
    expect(archive.part('xl/persons/person.xml')).toEqual(authors);
    expectPackageConsistent(archive);
  });

  test('keeps shared drawing and chart relationships when deleting their original sheet', () => {
    const original = new OoxmlPackage(ownedObjectsWorkbook());
    const source = original.replaceParts({
      'xl/worksheets/_rels/sheet1.xml.rels': bytes(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rIdDrw" Type="${REL}/drawing" Target="../drawings/drawing1.xml"/></Relationships>`
      ),
      'xl/charts/chart1.xml': bytes(
        new TextDecoder()
          .decode(original.part('xl/charts/chart1.xml'))
          .replaceAll('Data!', 'Keeper!')
      )
    });
    const result = new XlsxFormatEngine().apply(source, [{ type: 'deleteSheet', sheetId: 's5' }]);
    const archive = new OoxmlPackage(result.document);
    const before = new OoxmlPackage(source);
    for (const part of [
      'xl/drawings/drawing1.xml',
      'xl/drawings/_rels/drawing1.xml.rels',
      'xl/charts/chart1.xml',
      'xl/charts/_rels/chart1.xml.rels',
      'xl/charts/colors1.xml',
      'xl/media/image1.png',
      'xl/media/image2.png'
    ]) {
      expect(archive.has(part), part).toBe(true);
      expect(archive.part(part)).toEqual(before.part(part));
    }
    expectPackageConsistent(archive);
  });

  test('keeps a shared chart through a delete and invalidates only the deleted references', () => {
    const engine = new XlsxFormatEngine();
    const original = new OoxmlPackage(ownedObjectsWorkbook());
    // Both worksheets anchor the same drawing, so the drawing - and the chart
    // it carries - must survive either delete. The surviving chart follows the
    // deleted sheet to #REF! series by series; the references that stay valid
    // are untouched (#378).
    const source = original.replaceParts({
      'xl/worksheets/_rels/sheet1.xml.rels': bytes(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rIdDrw" Type="${REL}/drawing" Target="../drawings/drawing1.xml"/></Relationships>`
      ),
      'xl/worksheets/_rels/sheet9.xml.rels': bytes(
        new TextDecoder()
          .decode(original.part('xl/worksheets/_rels/sheet9.xml.rels'))
          .replace('Target="../comments/comment1.xml"', 'Target="../drawings/drawing1.xml"')
      )
    });
    const inspected = engine.inspect(source).metadata;
    const inspectedSheets = inspected.sheets as Array<Record<string, unknown>>;
    expect(inspectedSheets[0]).not.toHaveProperty('deleteBlocked');
    expect(inspectedSheets[1]).not.toHaveProperty('deleteBlocked');

    const result = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's5' }]);
    const after = new OoxmlPackage(result.document);
    expectPackageConsistent(after);
    // The shared chart survives with its Data references invalidated to #REF!
    // while the Keeper category reference keeps its sheet.
    const chart = new TextDecoder().decode(after.part('xl/charts/chart1.xml'));
    expect(chart).toContain('<c:f>#REF!</c:f>');
    expect(chart).toContain('<c:f>Keeper!$B$1</c:f>');
    // The view names the series that lost its data source and the render
    // reports it instead of drawing the historical snapshot.
    const sheet = (
      engine.inspect(result.document).metadata.sheets as Array<Record<string, unknown>>
    )[0]!;
    const chartView = (sheet['charts'] as Array<Record<string, unknown>>)[0]!;
    expect(chartView['dataSourceDeleted']).toEqual(['系列 1']);
    expect(String(chartView['svg'])).toContain('数据源已删除');
  });

  /** A two-sheet workbook whose tabs each anchor one form control the way
   * Excel writes it: a legacy VML drawing for the shape and one `ctrlProp`
   * part for the behaviour, both related from the worksheet's own
   * relationships (`.../vmlDrawing` and `.../ctrlProp`). Data owns drawing
   * number 1, Keeper number 2, so each lifecycle case states exactly who
   * owns what. `keeperLink` is the surviving control's linked-cell formula. */
  function formControlsWorkbook(keeperLink = 'Data!$A$9'): Uint8Array {
    const X14 = 'http://schemas.microsoft.com/office/spreadsheetml/2009/9/main';
    const engine = new XlsxFormatEngine();
    const base = new OoxmlPackage(
      engine.apply(fixture(blank), [{ type: 'addSheet', name: 'Keeper' }]).document
    );
    const control = (link: string): Uint8Array =>
      bytes(
        `<formControlPr xmlns="${X14}" objectType="Checkbox" fmlaLink="${link}" lockText="1" noThreeD="1"/>`
      );
    const vml = (): Uint8Array =>
      bytes(
        '<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel">' +
          '<v:shape id="_x0000_s1025" type="#_x0000_t201" style="position:absolute" filled="f">' +
          '<x:ClientData ObjectType="Checkbox"><x:Anchor>1, 15, 0, 10, 3, 45, 2, 5</x:Anchor>' +
          '<x:Checked>Unchecked</x:Checked><x:NoThreeD/></x:ClientData>' +
          '</v:shape></xml>'
      );
    const worksheet = (vml: string): Uint8Array =>
      bytes(
        `<worksheet xmlns="${SHEET}" xmlns:r="${REL}"><sheetData/><legacyDrawing r:id="${vml}"/></worksheet>`
      );
    const sheetRels = (vml: string, ctrl: string, drawing: number): Uint8Array =>
      bytes(
        `<Relationships xmlns="${PACKAGE_REL}">` +
          `<Relationship Id="${vml}" Type="${REL}/vmlDrawing" Target="../drawings/vmlDrawing${drawing}.vml"/>` +
          `<Relationship Id="${ctrl}" Type="${REL}/ctrlProp" Target="../ctrlProps/ctrlProp${drawing}.xml"/>` +
          '</Relationships>'
      );
    return base.replaceParts({
      'xl/worksheets/sheet9.xml': worksheet('rIdVmlA'),
      'xl/worksheets/_rels/sheet9.xml.rels': sheetRels('rIdVmlA', 'rIdCtrlA', 1),
      'xl/worksheets/sheet1.xml': worksheet('rIdVmlB'),
      'xl/worksheets/_rels/sheet1.xml.rels': sheetRels('rIdVmlB', 'rIdCtrlB', 2),
      'xl/drawings/vmlDrawing1.vml': vml(),
      'xl/drawings/vmlDrawing2.vml': vml(),
      'xl/ctrlProps/ctrlProp1.xml': control('Data!$A$9'),
      'xl/ctrlProps/ctrlProp2.xml': control(keeperLink),
      '[Content_Types].xml': bytes(
        new TextDecoder()
          .decode(base.part('[Content_Types].xml'))
          .replace(
            '</Types>',
            '<Override PartName="/xl/drawings/vmlDrawing1.vml" ContentType="application/vnd.openxmlformats-officedocument.vmlDrawing"/>' +
              '<Override PartName="/xl/drawings/vmlDrawing2.vml" ContentType="application/vnd.openxmlformats-officedocument.vmlDrawing"/>' +
              '<Override PartName="/xl/ctrlProps/ctrlProp1.xml" ContentType="application/vnd.ms-excel.controlproperties+xml"/>' +
              '<Override PartName="/xl/ctrlProps/ctrlProp2.xml" ContentType="application/vnd.ms-excel.controlproperties+xml"/></Types>'
          )
      )
    });
  }

  test('deletes a worksheet with the form control properties it owns', () => {
    const engine = new XlsxFormatEngine();
    const source = formControlsWorkbook();
    // The control is anchored on Data through a legacy drawing and its ctrlProp
    // part is related from Data's own relationships, so the whole control dies
    // with the sheet instead of locking the tab (#378).
    const inspected = engine.inspect(source).metadata;
    const inspectedSheets = inspected.sheets as Array<Record<string, unknown>>;
    expect(inspectedSheets[0]).not.toHaveProperty('deleteBlocked');

    const result = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's5' }]);
    expect(result.metadata).toMatchObject({ sheets: [{ sheetId: 's6', name: 'Keeper' }] });
    const archive = new OoxmlPackage(result.document);
    // The control's three registrations - the ctrlProp part, the worksheet
    // relationship that names it and the content-type override - leave with
    // the sheet, together with the VML drawing the control is anchored on.
    for (const part of [
      'xl/worksheets/sheet9.xml',
      'xl/worksheets/_rels/sheet9.xml.rels',
      'xl/drawings/vmlDrawing1.vml',
      'xl/ctrlProps/ctrlProp1.xml'
    ]) {
      expect(archive.has(part), `${part} survives the delete`).toBe(false);
    }
    const types = new TextDecoder().decode(archive.part('[Content_Types].xml'));
    expect(types).not.toContain('/xl/ctrlProps/ctrlProp1.xml');
    expect(types).not.toContain('/xl/drawings/vmlDrawing1.vml');
    expect(types).toContain('/xl/ctrlProps/ctrlProp2.xml');
    expectPackageConsistent(archive);
  });

  test('invalidates the surviving control that addresses the deleted sheet', () => {
    const engine = new XlsxFormatEngine();
    // The surviving control's linked cell sits on the deleted sheet, so its
    // formula follows the delete to a bare #REF! exactly like a cell formula
    // (#1026), while the control itself and its own sheet's references stay.
    const source = formControlsWorkbook('Data!$A$9');
    const result = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's5' }]);
    const archive = new OoxmlPackage(result.document);
    const control = new TextDecoder().decode(archive.part('xl/ctrlProps/ctrlProp2.xml'));
    expect(control).toContain('fmlaLink="#REF!"');
    expect(control).toContain('objectType="Checkbox"');
    expectPackageConsistent(archive);
  });

  test("keeps another tab's form control untouched through a delete", () => {
    const engine = new XlsxFormatEngine();
    // The surviving control addresses only its own sheet, so deleting the
    // neighbour must not touch a single byte of it: control property parts
    // belong to exactly one worksheet each (#378).
    const source = formControlsWorkbook('Keeper!$A$1');
    const result = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's5' }]);
    const archive = new OoxmlPackage(result.document);
    for (const part of [
      'xl/ctrlProps/ctrlProp2.xml',
      'xl/drawings/vmlDrawing2.vml',
      'xl/worksheets/_rels/sheet1.xml.rels'
    ]) {
      expect(archive.has(part), part).toBe(true);
      expect(archive.part(part)).toEqual(new OoxmlPackage(source).part(part));
    }
    expectPackageConsistent(archive);
  });

  test('still refuses a delete when a ctrlProp part owns relationships the engine cannot follow', () => {
    const engine = new XlsxFormatEngine();
    // A repair-package artifact: the ctrlProp part carries relationships of
    // its own - real form controls never do - and one of them addresses a
    // table part no worksheet owns. The closure is not the engine's to guess
    // away, so the delete keeps refusing and names the part.
    const original = new OoxmlPackage(formControlsWorkbook());
    const source = original.replaceParts({
      'xl/ctrlProps/_rels/ctrlProp1.xml.rels': bytes(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rIdTbl" Type="${REL}/table" Target="../tables/table1.xml"/></Relationships>`
      ),
      'xl/tables/table1.xml': bytes(
        `<table xmlns="${SHEET}" id="1" name="Table1" displayName="Table1" ref="A1:B2"/>`
      ),
      '[Content_Types].xml': bytes(
        new TextDecoder()
          .decode(original.part('[Content_Types].xml'))
          .replace(
            '</Types>',
            '<Override PartName="/xl/tables/table1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.table+xml"/></Types>'
          )
      )
    });
    const inspected = engine.inspect(source).metadata;
    const inspectedSheets = inspected.sheets as Array<Record<string, unknown>>;
    expect(inspectedSheets[0]!.deleteBlocked).toBe(true);
    expect(String(inspectedSheets[0]!.deleteReason)).toContain('xl/tables/table1.xml');
    expect(() => engine.apply(source, [{ type: 'deleteSheet', sheetId: 's5' }])).toThrow(
      /not removable yet/
    );
  });

  test('names the owned object a delete cannot remove yet', () => {
    const owned = { type: 'customXml', part: 'xl/customXml/item1.xml', match: /item1/ } as const;
    const engine = new XlsxFormatEngine();
    const base = new OoxmlPackage(
      engine.apply(fixture(blank), [{ type: 'addSheet', name: 'Keeper' }]).document
    );
    const source = base.replaceParts({
      'xl/worksheets/sheet9.xml': bytes(
        `<worksheet xmlns="${SHEET}" xmlns:r="${REL}"><sheetData/></worksheet>`
      ),
      'xl/worksheets/_rels/sheet9.xml.rels': bytes(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rIdOwn" Type="${REL}/${owned.type}" Target="../${owned.part.slice('xl/'.length)}"/></Relationships>`
      ),
      [owned.part]: bytes('<object/>'),
      '[Content_Types].xml': bytes(
        new TextDecoder()
          .decode(base.part('[Content_Types].xml'))
          .replace(
            '</Types>',
            `<Override PartName="/${owned.part}" ContentType="application/xml"/></Types>`
          )
      )
    });
    const inspected = engine.inspect(source).metadata;
    const inspectedSheets = inspected.sheets as Array<Record<string, unknown>>;
    expect(inspectedSheets[0]!.deleteBlocked).toBe(true);
    expect(String(inspectedSheets[0]!.deleteReason)).toContain(owned.part);
    expect(inspectedSheets[1]).not.toHaveProperty('deleteBlocked');
    expect(() => engine.apply(source, [{ type: 'deleteSheet', sheetId: 's5' }])).toThrow(
      owned.match
    );
  });

  test.each(['SalesTable', 'salestable', 'SalesTableOther'])(
    'checks a pivot cache table-name source before deleting its sheet (%s)',
    (name) => {
      const original = new OoxmlPackage(ownedObjectsWorkbook());
      const source = original.replaceParts({
        'xl/_rels/workbook.xml.rels': bytes(
          new TextDecoder()
            .decode(original.part('xl/_rels/workbook.xml.rels'))
            .replace(
              '</Relationships>',
              `<Relationship Id="rIdPivot" Type="${REL}/pivotCacheDefinition" Target="pivotCache/pivotCacheDefinition1.xml"/></Relationships>`
            )
        ),
        'xl/pivotCache/pivotCacheDefinition1.xml': bytes(
          `<pivotCacheDefinition xmlns="${SHEET}"><cacheSource type="worksheet"><worksheetSource name="${name}"/></cacheSource></pivotCacheDefinition>`
        )
      });
      const engine = new XlsxFormatEngine();
      const sheets = engine.inspect(source).metadata.sheets as Array<Record<string, unknown>>;
      if (name === 'SalesTableOther') {
        expect(sheets[0]).not.toHaveProperty('deleteBlocked');
        expect(() => engine.apply(source, [{ type: 'deleteSheet', sheetId: 's5' }])).not.toThrow();
      } else {
        expect(sheets[0]!.deleteBlocked).toBe(true);
        expect(String(sheets[0]!.deleteReason)).toContain('SalesTable');
        expect(() => engine.apply(source, [{ type: 'deleteSheet', sheetId: 's5' }])).toThrow(
          /SalesTable/
        );
      }
    }
  );

  test('blocks deleting a worksheet whose table other formulas still use', () => {
    const engine = new XlsxFormatEngine();
    const original = new OoxmlPackage(ownedObjectsWorkbook());
    // The neighbour's formula addresses the deleted sheet's table by name; the
    // table dies with the sheet, so the formula would dangle - the delete is
    // refused with the table named instead.
    const source = original.replaceParts({
      'xl/worksheets/sheet1.xml': bytes(
        new TextDecoder()
          .decode(original.part('xl/worksheets/sheet1.xml'))
          .replace('Data!A1+SUM(Data!B2:B3)', 'SUM(SalesTable[金额])+Data!A1')
      )
    });
    const inspected = engine.inspect(source).metadata;
    const inspectedSheets = inspected.sheets as Array<Record<string, unknown>>;
    expect(inspectedSheets[0]!.deleteBlocked).toBe(true);
    expect(String(inspectedSheets[0]!.deleteReason)).toContain('SalesTable');
    expect(String(inspectedSheets[0]!.deleteReason)).toContain('结构化引用');
    // Keeper is only named by the chart the deleted sheet owns; that chart
    // follows the delete to #REF! now, so Keeper itself stays deletable.
    expect(inspectedSheets[1]).not.toHaveProperty('deleteBlocked');
    expect(() => engine.apply(source, [{ type: 'deleteSheet', sheetId: 's5' }])).toThrow(
      /SalesTable/
    );
  });

  /** A two-sheet workbook whose Data tab owns a query table on connection 1.
   * `keeperConnectionId` gives the Keeper tab a query table of its own on that
   * connection, so each lifecycle case states exactly who shares what. */
  function queryTableWorkbook(connections: string, keeperConnectionId?: number): Uint8Array {
    const engine = new XlsxFormatEngine();
    const base = new OoxmlPackage(
      engine.apply(fixture(blank), [{ type: 'addSheet', name: 'Keeper' }]).document
    );
    const decode = (part: string): string => new TextDecoder().decode(base.part(part));
    const queryTableOverride = (part: string): string =>
      `<Override PartName="/${part}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.queryTable+xml"/>`;
    return base.replaceParts({
      'xl/_rels/workbook.xml.rels': bytes(
        decode('xl/_rels/workbook.xml.rels').replace(
          '</Relationships>',
          `<Relationship Id="rIdConn" Type="${REL}/connections" Target="connections.xml"/></Relationships>`
        )
      ),
      'xl/connections.xml': bytes(connections),
      'xl/worksheets/_rels/sheet9.xml.rels': bytes(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rIdQt" Type="${REL}/queryTable" Target="../queryTables/queryTable1.xml"/></Relationships>`
      ),
      'xl/queryTables/queryTable1.xml': bytes(
        `<queryTable xmlns="${SHEET}" name="外部数据" connectionId="1"/>`
      ),
      ...(keeperConnectionId === undefined
        ? {}
        : {
            'xl/worksheets/_rels/sheet1.xml.rels': bytes(
              `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rIdQt" Type="${REL}/queryTable" Target="../queryTables/queryTable2.xml"/></Relationships>`
            ),
            'xl/queryTables/queryTable2.xml': bytes(
              `<queryTable xmlns="${SHEET}" name="汇总数据" connectionId="${keeperConnectionId}"/>`
            )
          }),
      '[Content_Types].xml': bytes(
        decode('[Content_Types].xml').replace(
          '</Types>',
          '<Override PartName="/xl/connections.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.connections+xml"/>' +
            queryTableOverride('xl/queryTables/queryTable1.xml') +
            (keeperConnectionId === undefined
              ? ''
              : queryTableOverride('xl/queryTables/queryTable2.xml')) +
            '</Types>'
        )
      )
    });
  }

  test.each([undefined, 1])(
    'deletes a query table through its owning table with surviving connection user %s',
    (keeperConnectionId) => {
      const engine = new XlsxFormatEngine();
      const base = new OoxmlPackage(
        queryTableWorkbook(
          `<connections xmlns="${SHEET}"><connection id="1"/></connections>`,
          keeperConnectionId
        )
      );
      const source = base.replaceParts({
        'xl/worksheets/_rels/sheet9.xml.rels': bytes(
          `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rIdTable" Type="${REL}/table" Target="../tables/table1.xml"/></Relationships>`
        ),
        'xl/tables/table1.xml': bytes(
          `<table xmlns="${SHEET}" id="1" name="Table1" displayName="Table1" ref="A1:B2"><tableColumns count="2"><tableColumn id="1" name="A"/><tableColumn id="2" name="B"/></tableColumns></table>`
        ),
        'xl/tables/_rels/table1.xml.rels': bytes(
          `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rIdQt" Type="${REL}/queryTable" Target="../queryTables/queryTable1.xml"/></Relationships>`
        ),
        '[Content_Types].xml': bytes(
          new TextDecoder()
            .decode(base.part('[Content_Types].xml'))
            .replace(
              '</Types>',
              '<Override PartName="/xl/tables/table1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.table+xml"/></Types>'
            )
        )
      });
      const sheets = engine.inspect(source).metadata.sheets as Array<Record<string, unknown>>;
      expect(sheets[0]).not.toHaveProperty('deleteBlocked');
      const after = new OoxmlPackage(
        engine.apply(source, [{ type: 'deleteSheet', sheetId: 's5' }]).document
      );
      for (const part of [
        'xl/tables/table1.xml',
        'xl/tables/_rels/table1.xml.rels',
        'xl/queryTables/queryTable1.xml',
        'xl/worksheets/_rels/sheet9.xml.rels'
      ])
        expect(after.has(part)).toBe(false);
      const types = new TextDecoder().decode(after.part('[Content_Types].xml'));
      expect(types).not.toContain('/xl/tables/table1.xml');
      expect(types).not.toContain('/xl/queryTables/queryTable1.xml');
      if (keeperConnectionId === undefined) {
        expect(after.has('xl/connections.xml')).toBe(false);
        expect(types).not.toContain('/xl/connections.xml');
      } else {
        expect(after.part('xl/connections.xml')).toEqual(base.part('xl/connections.xml'));
        expect(after.part('xl/queryTables/queryTable2.xml')).toEqual(
          base.part('xl/queryTables/queryTable2.xml')
        );
      }
      expectPackageConsistent(after);
    }
  );

  test('keeps a workbook-level connection naming the deleted sheet as a snapshot', () => {
    const engine = new XlsxFormatEngine();
    const base = new OoxmlPackage(
      engine.apply(fixture(blank), [{ type: 'addSheet', name: 'Keeper' }]).document
    );
    const source = base.replaceParts({
      'xl/connections.xml': bytes(
        `<connections xmlns="${SHEET}" xmlns:r="${REL}"><connection id="1" name="Query" type="3" refreshVersion="1"><dbPr command="SELECT * FROM [Data$A1:B3]" connection="Provider=Placeholder"/></connection></connections>`
      ),
      'xl/_rels/workbook.xml.rels': bytes(
        new TextDecoder()
          .decode(base.part('xl/_rels/workbook.xml.rels'))
          .replace(
            '</Relationships>',
            `<Relationship Id="rIdConn" Type="${REL}/connections" Target="connections.xml"/></Relationships>`
          )
      ),
      '[Content_Types].xml': bytes(
        new TextDecoder()
          .decode(base.part('[Content_Types].xml'))
          .replace(
            '</Types>',
            '<Override PartName="/xl/connections.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.connections+xml"/></Types>'
          )
      )
    });
    // The connection belongs to the workbook, not to the deleted sheet, and
    // no query table dies here: it survives with its SQL command text keeping
    // the sheet name as a historical snapshot, the way a surviving pivot
    // cache keeps its rows (#378).
    const inspected = engine.inspect(source).metadata;
    const inspectedSheets = inspected.sheets as Array<Record<string, unknown>>;
    expect(inspectedSheets[0]).not.toHaveProperty('deleteBlocked');
    expect(inspectedSheets[1]).not.toHaveProperty('deleteBlocked');
    const result = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's5' }]);
    const after = new OoxmlPackage(result.document);
    const before = new OoxmlPackage(source);
    expect(after.part('xl/connections.xml')).toEqual(before.part('xl/connections.xml'));
    expect(new TextDecoder().decode(after.part('xl/connections.xml'))).toContain(
      'SELECT * FROM [Data$A1:B3]'
    );
    expectPackageConsistent(after);
    // Deleting the neighbour instead removes it and keeps the connection.
    const kept = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's6' }]);
    expect(kept.metadata).toMatchObject({ sheets: [{ name: 'Data' }] });
    expect(new OoxmlPackage(kept.document).has('xl/connections.xml')).toBe(true);
  });

  test('deletes a worksheet with its query table and recycles its exclusive connection', () => {
    const engine = new XlsxFormatEngine();
    // Data owns query table 1 on connection 1, Keeper owns query table 2 on
    // connection 2: deleting Data takes its query table - part, sheet
    // relationship, override - and connection 1 with it, while Keeper's side
    // of connections.xml stays untouched (#378).
    const source = queryTableWorkbook(
      `<connections xmlns="${SHEET}"><connection id="1" type="3" refreshVersion="1"><dbPr command="SELECT * FROM [Data$A1:B3]" connection="Provider=Placeholder"/></connection><connection id="2" type="3" refreshVersion="1"><dbPr command="SELECT * FROM [Keeper$A1:B2]" connection="Provider=Placeholder"/></connection></connections>`,
      2
    );
    const inspected = engine.inspect(source).metadata;
    const inspectedSheets = inspected.sheets as Array<Record<string, unknown>>;
    expect(inspectedSheets[0]).not.toHaveProperty('deleteBlocked');
    const result = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's5' }]);
    const after = new OoxmlPackage(result.document);
    const before = new OoxmlPackage(source);
    expect(after.has('xl/queryTables/queryTable1.xml')).toBe(false);
    expect(after.has('xl/worksheets/_rels/sheet9.xml.rels')).toBe(false);
    const types = new TextDecoder().decode(after.part('[Content_Types].xml'));
    expect(types).not.toContain('queryTable1');
    const connections = new TextDecoder().decode(after.part('xl/connections.xml'));
    expect(connections).not.toContain('id="1"');
    expect(connections).not.toContain('[Data$A1:B3]');
    expect(connections).toContain('SELECT * FROM [Keeper$A1:B2]');
    expect(after.part('xl/queryTables/queryTable2.xml')).toEqual(
      before.part('xl/queryTables/queryTable2.xml')
    );
    expectPackageConsistent(after);
  });

  test('recycles the whole connections part with the last query table using it', () => {
    const engine = new XlsxFormatEngine();
    // One connection, used only by the deleted sheet's query table: dropping
    // its element would leave connections.xml empty, so the part itself goes,
    // with its workbook relationship and content-type override (#378).
    const source = queryTableWorkbook(
      `<connections xmlns="${SHEET}"><connection id="1" type="3" refreshVersion="1"><dbPr command="SELECT * FROM [Data$A1:B3]" connection="Provider=Placeholder"/></connection></connections>`
    );
    const inspected = engine.inspect(source).metadata;
    const inspectedSheets = inspected.sheets as Array<Record<string, unknown>>;
    expect(inspectedSheets[0]).not.toHaveProperty('deleteBlocked');
    const result = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's5' }]);
    const after = new OoxmlPackage(result.document);
    expect(after.has('xl/connections.xml')).toBe(false);
    expect(after.has('xl/queryTables/queryTable1.xml')).toBe(false);
    const rels = new TextDecoder().decode(after.part('xl/_rels/workbook.xml.rels'));
    expect(rels).not.toContain('connections.xml');
    const types = new TextDecoder().decode(after.part('[Content_Types].xml'));
    expect(types).not.toContain('connections.xml');
    expect(types).not.toContain('queryTable1');
    expectPackageConsistent(after);
  });

  test('keeps a connection a surviving query table still uses as a snapshot', () => {
    const engine = new XlsxFormatEngine();
    // Both query tables read through connection 1, whose SQL names the
    // deleted sheet: the connection survives with Keeper's query table, and
    // its command text keeps `Data` as a historical snapshot (#378).
    const source = queryTableWorkbook(
      `<connections xmlns="${SHEET}"><connection id="1" type="3" refreshVersion="1"><dbPr command="SELECT * FROM [Data$A1:B3]" connection="Provider=Placeholder"/></connection></connections>`,
      1
    );
    const inspected = engine.inspect(source).metadata;
    const inspectedSheets = inspected.sheets as Array<Record<string, unknown>>;
    expect(inspectedSheets[0]).not.toHaveProperty('deleteBlocked');
    const result = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's5' }]);
    const after = new OoxmlPackage(result.document);
    const before = new OoxmlPackage(source);
    expect(after.has('xl/queryTables/queryTable1.xml')).toBe(false);
    expect(after.part('xl/queryTables/queryTable2.xml')).toEqual(
      before.part('xl/queryTables/queryTable2.xml')
    );
    expect(after.part('xl/connections.xml')).toEqual(before.part('xl/connections.xml'));
    expectPackageConsistent(after);
  });

  /** A two-sheet workbook whose Data tab is the sheet an XML map registers,
   * wired the way Excel wires one: the map part hangs off the workbook's own
   * relationships (`.../xmlMaps`) and `xl/workbook.xml` names the user through
   * `<xmlMap sheetId="N" r:id="..."/>`. A map is workbook property, not a
   * worksheet-owned object, so a sheet delete must leave the part, the
   * registration and the relationship alone (#378). `calcPr` switches the
   * recalculation-flag path: present, the delete patches it in place; absent,
   * it must be inserted next to the registration it does not know about. */
  function xmlMapsWorkbook(calcPr: boolean): Uint8Array {
    const engine = new XlsxFormatEngine();
    const base = new OoxmlPackage(
      engine.apply(fixture(blank), [{ type: 'addSheet', name: 'Keeper' }]).document
    );
    const decode = (part: string): string => new TextDecoder().decode(base.part(part));
    return base.replaceParts({
      'xl/workbook.xml': bytes(
        decode('xl/workbook.xml').replace(
          '</sheets>',
          `</sheets><xmlMaps><xmlMap sheetId="5" r:id="rIdMap"/></xmlMaps>${
            calcPr ? '<calcPr calcId="191029"/>' : ''
          }`
        )
      ),
      'xl/_rels/workbook.xml.rels': bytes(
        decode('xl/_rels/workbook.xml.rels').replace(
          '</Relationships>',
          `<Relationship Id="rIdMap" Type="${REL}/xmlMaps" Target="maps/map1.xml"/></Relationships>`
        )
      ),
      'xl/maps/map1.xml': bytes(
        `<Map xmlns="urn:schemas-microsoft-com:office:excel"><Entry ID="1" ProductName="KeeCo">` +
          '<Table ColumnCount="1" RowCount="1"><Row><Cell>Value</Cell></Row></Table>' +
          '</Entry></Map>'
      ),
      '[Content_Types].xml': bytes(
        decode('[Content_Types].xml').replace(
          '</Types>',
          '<Override PartName="/xl/maps/map1.xml" ContentType="text/xml"/></Types>'
        )
      )
    });
  }

  test('keeps the workbook XML maps when the registered sheet is deleted', () => {
    const engine = new XlsxFormatEngine();
    // The registration names Data's sheetId, so deleting Data is the delete
    // that would orphan the map if it were sheet property. It never is: the
    // map's source relationship is the workbook, so the part, the
    // registration and the relationship all stay (#378).
    const source = xmlMapsWorkbook(true);
    const inspected = engine.inspect(source).metadata;
    const inspectedSheets = inspected.sheets as Array<Record<string, unknown>>;
    expect(inspectedSheets[0]).not.toHaveProperty('deleteBlocked');
    const result = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's5' }]);
    expect(result.metadata).toMatchObject({ sheets: [{ sheetId: 's6', name: 'Keeper' }] });
    const after = new OoxmlPackage(result.document);
    expect(after.part('xl/maps/map1.xml')).toEqual(
      new OoxmlPackage(source).part('xl/maps/map1.xml')
    );
    const workbook = new TextDecoder().decode(after.part('xl/workbook.xml'));
    expect(workbook).toContain('<xmlMaps><xmlMap sheetId="5" r:id="rIdMap"/></xmlMaps>');
    const rels = new TextDecoder().decode(after.part('xl/_rels/workbook.xml.rels'));
    expect(rels).toContain(`Type="${REL}/xmlMaps"`);
    expect(rels).toContain('maps/map1.xml');
    const types = new TextDecoder().decode(after.part('[Content_Types].xml'));
    expect(types).toContain('/xl/maps/map1.xml');
    expectPackageConsistent(after);
  });

  test('keeps the workbook XML maps when an unregistered sheet is deleted', () => {
    const engine = new XlsxFormatEngine();
    // Keeper is not the registered user, so deleting it must not touch the
    // map any more than deleting the registered sheet does.
    const source = xmlMapsWorkbook(true);
    const result = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's6' }]);
    const after = new OoxmlPackage(result.document);
    expect(after.part('xl/maps/map1.xml')).toEqual(
      new OoxmlPackage(source).part('xl/maps/map1.xml')
    );
    const workbook = new TextDecoder().decode(after.part('xl/workbook.xml'));
    expect(workbook).toContain('<xmlMaps><xmlMap sheetId="5" r:id="rIdMap"/></xmlMaps>');
    const rels = new TextDecoder().decode(after.part('xl/_rels/workbook.xml.rels'));
    expect(rels).toContain(`Type="${REL}/xmlMaps"`);
    expectPackageConsistent(after);
  });

  test('inserts the recalculation flag in schema order beside an XML map registration', () => {
    const engine = new XlsxFormatEngine();
    // A workbook without calcPr has to gain one on the delete, inserted in
    // CT_Workbook order after the sheets and the xmlMaps registration it
    // meets on the way. Before xmlMaps was a known child, this insert refused
    // the whole delete with an unknown-direct-extension error.
    const source = xmlMapsWorkbook(false);
    const result = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's5' }]);
    expect(result.metadata).toMatchObject({ sheets: [{ sheetId: 's6', name: 'Keeper' }] });
    const workbook = new TextDecoder().decode(
      new OoxmlPackage(result.document).part('xl/workbook.xml')
    );
    expect(workbook).toContain('<xmlMaps><xmlMap sheetId="5" r:id="rIdMap"/></xmlMaps>');
    const sheets = workbook.indexOf('</sheets>');
    const maps = workbook.indexOf('<xmlMaps>');
    const calc = workbook.indexOf('<calcPr ');
    expect(sheets).toBeGreaterThanOrEqual(0);
    expect(maps).toBeGreaterThan(sheets);
    expect(calc).toBeGreaterThan(maps);
    expect(workbook).toContain('fullCalcOnLoad="1"');
    expectPackageConsistent(new OoxmlPackage(result.document));
  });

  /** A three-sheet workbook hosting one slicer (or timeline) the way Excel
   * writes one. Data is the pivot source, Pivot owns the only pivot table on
   * workbook cache 1, Host anchors the shape inside its own drawing. The
   * shape part (`xl/slicers/slicer1.xml`) is related from that drawing, while
   * the cache part (`xl/slicerCaches/slicerCache1.xml`) is related from the
   * workbook and addressed by the shape through `cache="Filter1"` - a NAME,
   * not a relationship. `secondUser` adds a second host sheet whose shape
   * names the same cache, `shapeWithPivot` puts the shape on the pivot-owner
   * sheet instead, so each lifecycle case states exactly who uses what. */
  function slicerWorkbook(options: {
    kind: 'slicer' | 'timeline';
    secondUser?: boolean;
    shapeWithPivot?: boolean;
  }): Uint8Array {
    const { kind } = options;
    const X14 = 'http://schemas.microsoft.com/office/spreadsheetml/2009/9/main';
    const X15 = 'http://schemas.microsoft.com/office/spreadsheetml/2010/11/main';
    const extension = kind === 'slicer' ? X14 : X15;
    const cachePart =
      kind === 'slicer'
        ? 'xl/slicerCaches/slicerCache1.xml'
        : 'xl/timelineCaches/timelineCache1.xml';
    const shapePart = kind === 'slicer' ? 'xl/slicers/slicer1.xml' : 'xl/timelines/timeline1.xml';
    const shapeRoot = kind === 'slicer' ? 'slicers' : 'timelines';
    const shapeElement = kind === 'slicer' ? 'slicer' : 'timeline';
    const cacheRoot = kind === 'slicer' ? 'slicerCacheDefinition' : 'timelineCacheDefinition';
    const cacheChild = kind === 'slicer' ? 'tabular' : 'state';
    const cacheRelType = kind === 'slicer' ? 'slicerCache' : 'timelineCache';
    const shapeRelType = kind === 'slicer' ? 'slicer' : 'timeline';
    const override = (part: string): string =>
      part.startsWith('xl/worksheets/')
        ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml'
        : part.startsWith('xl/pivotTables/')
          ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.pivotTable+xml'
          : part.startsWith('xl/pivotCache/pivotCacheDefinition')
            ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.pivotCacheDefinition+xml'
            : part.startsWith('xl/pivotCache/')
              ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.pivotCacheRecords+xml'
              : part.startsWith('xl/drawings/')
                ? 'application/vnd.openxmlformats-officedocument.drawing+xml'
                : part === cachePart
                  ? kind === 'slicer'
                    ? 'application/vnd.ms-excel.slicerCache+xml'
                    : 'application/vnd.ms-excel.timelineCache+xml'
                  : kind === 'slicer'
                    ? 'application/vnd.ms-excel.slicer+xml'
                    : 'application/vnd.ms-excel.timeline+xml';
    const shapeContent = (): Uint8Array =>
      bytes(
        '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
          '<xdr:absoluteAnchor><xdr:from><xdr:col>1</xdr:col><xdr:colOff>0</xdr:colOff>' +
          '<xdr:row>0</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:ext cx="1828800" cy="1828800"/>' +
          '<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">' +
          `<mc:Choice xmlns:sle="${extension}" Requires="sle15"><sle:${shapeElement} xmlns:sle="${extension}" xmlns:r="${REL}" r:id="rIdShape"/></mc:Choice>` +
          '<mc:Fallback><xdr:sp macro="" textlink=""/></mc:Fallback></mc:AlternateContent>' +
          '<xdr:clientData/></xdr:absoluteAnchor></xdr:wsDr>'
      );
    const shapeRels = (): Uint8Array =>
      bytes(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rIdShape" Type="${REL}/${shapeRelType}" Target="../${shapePart.replace('xl/', '')}"/></Relationships>`
      );
    const shape = (): Uint8Array =>
      bytes(
        `<${shapeRoot} xmlns="${extension}">` +
          `<${shapeElement} name="项目" cache="Filter1" caption="项目" rowHeight="234949"/>` +
          `</${shapeRoot}>`
      );
    const hostWorksheet = (): Uint8Array =>
      bytes(
        `<worksheet xmlns="${SHEET}" xmlns:r="${REL}"><sheetData/><drawing r:id="rIdDraw"/></worksheet>`
      );
    const hostRels = (): Uint8Array =>
      bytes(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rIdDraw" Type="${REL}/drawing" Target="../drawings/drawing1.xml"/></Relationships>`
      );
    const parts: Record<string, Uint8Array> = {
      'xl/worksheets/sheet1.xml': bytes(`<worksheet xmlns="${SHEET}"><sheetData/></worksheet>`),
      'xl/worksheets/sheet2.xml': bytes(
        `<worksheet xmlns="${SHEET}" xmlns:r="${REL}"><sheetData/>${
          options.shapeWithPivot ? '<drawing r:id="rIdDraw"/>' : ''
        }</worksheet>`
      ),
      'xl/worksheets/_rels/sheet2.xml.rels': bytes(
        `<Relationships xmlns="${PACKAGE_REL}">` +
          `<Relationship Id="rIdPivot" Type="${REL}/pivotTable" Target="../pivotTables/pivotTable1.xml"/>` +
          `${
            options.shapeWithPivot
              ? `<Relationship Id="rIdDraw" Type="${REL}/drawing" Target="../drawings/drawing1.xml"/>`
              : ''
          }</Relationships>`
      ),
      'xl/worksheets/sheet5.xml': hostWorksheet(),
      'xl/worksheets/_rels/sheet5.xml.rels': hostRels(),

      'xl/pivotTables/pivotTable1.xml': bytes(
        `<pivotTableDefinition xmlns="${SHEET}" name="PivotTable1" cacheId="1" dataCaption="值" updatedVersion="3" createdVersion="3"><location ref="A1:B3" firstHeaderRow="1" firstDataRow="1" firstDataCol="1"/><pivotFields count="1"><pivotField showAll="0"/></pivotFields><rowItems count="1"><i/></rowItems><colItems count="1"><i/></colItems></pivotTableDefinition>`
      ),
      'xl/pivotTables/_rels/pivotTable1.xml.rels': bytes(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rIdCache" Type="${REL}/pivotCacheDefinition" Target="../pivotCache/pivotCacheDefinition1.xml"/></Relationships>`
      ),
      'xl/pivotCache/pivotCacheDefinition1.xml': bytes(
        `<pivotCacheDefinition xmlns="${SHEET}" xmlns:r="${REL}" r:id="rIdPCR" refreshedVersion="3" recordCount="1" createdVersion="3"><cacheSource type="worksheet"><worksheetSource ref="A1:B3" sheet="Data"/></cacheSource><cacheFields count="1"><cacheField name="项目" numFmtId="0"><sharedItems count="2"><s v="a"/><s v="b"/></sharedItems></cacheField></cacheFields></pivotCacheDefinition>`
      ),
      'xl/pivotCache/_rels/pivotCacheDefinition1.xml.rels': bytes(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rIdPCR" Type="${REL}/pivotCacheRecords" Target="pivotCacheRecords1.xml"/></Relationships>`
      ),
      'xl/pivotCache/pivotCacheRecords1.xml': bytes(
        `<pivotCacheRecords xmlns="${SHEET}" count="2"><r><x v="0"/></r><r><x v="1"/></r></pivotCacheRecords>`
      ),
      [cachePart]: bytes(
        `<${cacheRoot} xmlns="${extension}" name="Filter1" sourceName="项目">` +
          `<${cacheChild} pivotCacheId="1" crossFilter="showItemsWithDataAtTop"/>` +
          `<pivotTables><pivotTable tabId="6" name="PivotTable1"/></pivotTables>` +
          `</${cacheRoot}>`
      ),
      [shapePart]: shape(),
      'xl/drawings/drawing1.xml': shapeContent(),
      'xl/drawings/_rels/drawing1.xml.rels': shapeRels(),
      'xl/workbook.xml': bytes(
        `<workbook xmlns="${SHEET}" xmlns:r="${REL}"><sheets>` +
          `<sheet name="Data" sheetId="5" r:id="rId1"/>` +
          `<sheet name="Pivot" sheetId="6" r:id="rId2"/>` +
          `<sheet name="Host" sheetId="7" r:id="rId3"/>` +
          (options.secondUser ? `<sheet name="Second" sheetId="8" r:id="rId4"/>` : '') +
          `</sheets><calcPr calcId="191029"/><pivotCaches><pivotCache cacheId="1" r:id="rIdCache1"/></pivotCaches></workbook>`
      ),
      'xl/_rels/workbook.xml.rels': bytes(
        `<Relationships xmlns="${PACKAGE_REL}">` +
          `<Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/>` +
          `<Relationship Id="rId2" Type="${REL}/worksheet" Target="worksheets/sheet2.xml"/>` +
          `<Relationship Id="rId3" Type="${REL}/worksheet" Target="worksheets/sheet5.xml"/>` +
          (options.secondUser
            ? `<Relationship Id="rId4" Type="${REL}/worksheet" Target="worksheets/sheet4.xml"/>`
            : '') +
          `<Relationship Id="rIdCache1" Type="${REL}/pivotCacheDefinition" Target="pivotCache/pivotCacheDefinition1.xml"/>` +
          `<Relationship Id="rIdExt" Type="${REL}/${cacheRelType}" Target="${cachePart.replace('xl/', '')}"/>` +
          `</Relationships>`
      ),
      '[Content_Types].xml': bytes(
        `<Types xmlns="${CONTENT_TYPES}"><Default Extension="xml" ContentType="application/xml"/>` +
          [
            'xl/worksheets/sheet1.xml',
            'xl/worksheets/sheet2.xml',
            'xl/worksheets/sheet5.xml',
            'xl/pivotTables/pivotTable1.xml',
            'xl/pivotCache/pivotCacheDefinition1.xml',
            'xl/pivotCache/pivotCacheRecords1.xml',
            cachePart,
            shapePart,
            'xl/drawings/drawing1.xml',
            ...(options.secondUser
              ? [
                  'xl/worksheets/sheet4.xml',
                  'xl/drawings/drawing2.xml',
                  kind === 'slicer' ? 'xl/slicers/slicer2.xml' : 'xl/timelines/timeline2.xml'
                ]
              : [])
          ]
            .map((part) => `<Override PartName="/${part}" ContentType="${override(part)}"/>`)
            .join('') +
          '</Types>'
      )
    };
    if (options.secondUser) {
      parts['xl/worksheets/sheet4.xml'] = bytes(
        `<worksheet xmlns="${SHEET}" xmlns:r="${REL}"><sheetData/><drawing r:id="rIdDraw2"/></worksheet>`
      );
      parts['xl/worksheets/_rels/sheet4.xml.rels'] = bytes(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rIdDraw2" Type="${REL}/drawing" Target="../drawings/drawing2.xml"/></Relationships>`
      );
      parts['xl/drawings/drawing2.xml'] = shapeContent();
      parts['xl/drawings/_rels/drawing2.xml.rels'] = bytes(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rIdShape" Type="${REL}/${shapeRelType}" Target="../${kind === 'slicer' ? 'slicers/slicer2.xml' : 'timelines/timeline2.xml'}"/></Relationships>`
      );
      parts[kind === 'slicer' ? 'xl/slicers/slicer2.xml' : 'xl/timelines/timeline2.xml'] = bytes(
        `<${shapeRoot} xmlns="${extension}"><${shapeElement} name="项目2" cache="Filter1" caption="项目2" rowHeight="234949"/></${shapeRoot}>`
      );
    }
    return zipFromParts(parts);
  }

  test.each(['slicer', 'timeline'] as const)(
    'deletes a worksheet-owned %s with the sheet and recycles its cache',
    (kind) => {
      const engine = new XlsxFormatEngine();
      // Host anchors the only shape; deleting it leaves the cache part with
      // no remaining user, so the whole chain goes: shape, drawing, cache,
      // the workbook relationship and both content-type overrides (#378).
      const source = slicerWorkbook({ kind });
      const inspected = engine.inspect(source).metadata;
      const inspectedSheets = inspected.sheets as Array<Record<string, unknown>>;
      expect(inspectedSheets[2]).not.toHaveProperty('deleteBlocked');
      const result = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's7' }]);
      expect(result.metadata).toMatchObject({
        sheets: [
          { sheetId: 's5', name: 'Data' },
          { sheetId: 's6', name: 'Pivot' }
        ]
      });
      const after = new OoxmlPackage(result.document);
      const before = new OoxmlPackage(source);
      const cachePart =
        kind === 'slicer'
          ? 'xl/slicerCaches/slicerCache1.xml'
          : 'xl/timelineCaches/timelineCache1.xml';
      const shapePart = kind === 'slicer' ? 'xl/slicers/slicer1.xml' : 'xl/timelines/timeline1.xml';
      for (const part of [
        'xl/worksheets/sheet5.xml',
        'xl/worksheets/_rels/sheet5.xml.rels',
        'xl/drawings/drawing1.xml',
        'xl/drawings/_rels/drawing1.xml.rels',
        shapePart,
        cachePart
      ]) {
        expect(after.has(part), `${part} survives the delete`).toBe(false);
      }
      const rels = new TextDecoder().decode(after.part('xl/_rels/workbook.xml.rels'));
      expect(rels).not.toContain(cachePart.replace('xl/', ''));
      const types = new TextDecoder().decode(after.part('[Content_Types].xml'));
      expect(types).not.toContain(shapePart);
      expect(types).not.toContain(cachePart);
      // The pivot chain the cache addressed survives untouched.
      for (const part of [
        'xl/pivotTables/pivotTable1.xml',
        'xl/pivotTables/_rels/pivotTable1.xml.rels',
        'xl/pivotCache/pivotCacheDefinition1.xml',
        'xl/pivotCache/pivotCacheRecords1.xml'
      ]) {
        expect(after.part(part), `${part} must stay byte-identical`).toEqual(before.part(part));
      }
      expectPackageConsistent(after);
    }
  );

  test.each(['slicer', 'timeline'] as const)(
    "keeps a %s cache another sheet's shape still names",
    (kind) => {
      const engine = new XlsxFormatEngine();
      // Two hosts, two shapes, one cache name: deleting one host leaves the
      // other shape as the cache's user, so the cache part, its workbook
      // relationship and its content-type override stay (#378).
      const source = slicerWorkbook({ kind, secondUser: true });
      const result = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's7' }]);
      const after = new OoxmlPackage(result.document);
      const before = new OoxmlPackage(source);
      const cachePart =
        kind === 'slicer'
          ? 'xl/slicerCaches/slicerCache1.xml'
          : 'xl/timelineCaches/timelineCache1.xml';
      const survivor = kind === 'slicer' ? 'xl/slicers/slicer2.xml' : 'xl/timelines/timeline2.xml';
      expect(after.has(survivor)).toBe(true);
      for (const part of [cachePart, survivor, 'xl/drawings/drawing2.xml']) {
        expect(after.part(part), `${part} must stay byte-identical`).toEqual(before.part(part));
      }
      const rels = new TextDecoder().decode(after.part('xl/_rels/workbook.xml.rels'));
      expect(rels).toContain(cachePart.replace('xl/', ''));
      const types = new TextDecoder().decode(after.part('[Content_Types].xml'));
      expect(types).toContain(cachePart);
      expect(types).toContain(survivor);
      expectPackageConsistent(after);
    }
  );

  test.each(['slicer', 'timeline'] as const)(
    'keeps the %s chain untouched through an unrelated sheet delete',
    (kind) => {
      const engine = new XlsxFormatEngine();
      // Data is only the pivot cache's source; its delete must not touch a
      // single byte of the slicer chain - the pivot snapshot semantics of
      // #703 extend to the shape and its cache.
      const source = slicerWorkbook({ kind });
      const result = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's5' }]);
      const after = new OoxmlPackage(result.document);
      const before = new OoxmlPackage(source);
      for (const part of [
        'xl/drawings/drawing1.xml',
        'xl/drawings/_rels/drawing1.xml.rels',
        'xl/worksheets/_rels/sheet5.xml.rels'
      ]) {
        expect(after.part(part), `${part} must stay byte-identical`).toEqual(before.part(part));
      }
      const cachePart =
        kind === 'slicer'
          ? 'xl/slicerCaches/slicerCache1.xml'
          : 'xl/timelineCaches/timelineCache1.xml';
      const shapePart = kind === 'slicer' ? 'xl/slicers/slicer1.xml' : 'xl/timelines/timeline1.xml';
      expect(after.part(shapePart)).toEqual(before.part(shapePart));
      expect(after.part(cachePart)).toEqual(before.part(cachePart));
      // Only Data's worksheet relationship leaves; the cache's stays.
      const rels = new TextDecoder().decode(after.part('xl/_rels/workbook.xml.rels'));
      expect(rels).toContain(
        kind === 'slicer' ? 'slicerCaches/slicerCache1.xml' : 'timelineCaches/timelineCache1.xml'
      );
      expect(rels).not.toContain('worksheets/sheet1.xml');
      const types = new TextDecoder().decode(after.part('[Content_Types].xml'));
      expect(types).toContain(
        kind === 'slicer' ? 'xl/slicers/slicer1.xml' : 'xl/timelines/timeline1.xml'
      );
      expect(types).toContain(
        kind === 'slicer'
          ? 'xl/slicerCaches/slicerCache1.xml'
          : 'xl/timelineCaches/timelineCache1.xml'
      );
      expectPackageConsistent(after);
    }
  );

  test.each(['slicer', 'timeline'] as const)(
    'reports cascaded %s shapes on surviving sheets in the deleteSheet metadata',
    (kind) => {
      const engine = new XlsxFormatEngine();
      // Deleting Pivot recycles the pivot cache and cascades both shapes off
      // Host and Second, which both survive; the UI needs that list (#1482).
      const source = slicerWorkbook({ kind, secondUser: true });
      const result = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's6' }]);
      expect(result.metadata.sheetDeletionCascade).toEqual([
        { sheet: 'Host', kind, name: '项目' },
        { sheet: 'Second', kind, name: '项目2' }
      ]);
      // A delete that cascades nothing keeps the metadata field absent.
      const unrelated = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's5' }]);
      expect(unrelated.metadata).not.toHaveProperty('sheetDeletionCascade');
    }
  );

  test.each(['slicer', 'timeline'] as const)(
    'recycles the slicer or timeline cache with its pivot cache',
    (kind) => {
      const engine = new XlsxFormatEngine();
      // The shape sits on the pivot-owner sheet itself: deleting it also
      // recycles the cache definition, so the slicer or timeline cache that
      // names its cacheId and the shape that names that cache leave with it.
      const source = slicerWorkbook({ kind, shapeWithPivot: true });
      const inspected = engine.inspect(source).metadata;
      const inspectedSheets = inspected.sheets as Array<Record<string, unknown>>;
      const sheet = inspectedSheets.find((entry) => entry.sheetId === 's6')!;
      expect(sheet.deleteBlocked).toBeUndefined();
      const result = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's6' }]);
      const after = new OoxmlPackage(result.document);
      expect(after.has('xl/pivotCache/pivotCacheDefinition1.xml')).toBe(false);
      expect(
        after.has(
          kind === 'slicer'
            ? 'xl/slicerCaches/slicerCache1.xml'
            : 'xl/timelineCaches/timelineCache1.xml'
        )
      ).toBe(false);
      expect(
        after.has(kind === 'slicer' ? 'xl/slicers/slicer1.xml' : 'xl/timelines/timeline1.xml')
      ).toBe(false);
      expectPackageConsistent(after);
    }
  );

  /** A three-sheet workbook whose Pivot tab owns the only pivot table on
   * workbook cache 1 (sourced from Data) and whose Keeper tab hosts a slicer
   * (or timeline) the way Excel anchors one: the shape part is related from
   * Keeper's own drawing, names its workbook-level cache part through
   * `cache="Filter1"` (a NAME, not a relationship), and the cache part is
   * related from the workbook while naming the pivot cache by workbook
   * `cacheId` in XML. The drawing also carries a plain shape that shares
   * nothing with the slicer, so a cascade test can prove the drawing itself
   * survives. `survivingPivot` gives Keeper a second pivot table on the same
   * cache, `withShape` drops the whole shape chain, `cacheWithName` removes
   * the cache part's name attribute, and `shapeWithRels` gives the shape part
   * relationships of its own. */
  function slicerCascadeWorkbook(options: {
    kind: 'slicer' | 'timeline';
    survivingPivot?: boolean;
    withShape?: boolean;
    cacheWithName?: boolean;
    shapeWithRels?: boolean;
  }): Uint8Array {
    const { kind } = options;
    const withShape = options.withShape ?? true;
    const X14 = 'http://schemas.microsoft.com/office/spreadsheetml/2009/9/main';
    const X15 = 'http://schemas.microsoft.com/office/spreadsheetml/2010/11/main';
    const extension = kind === 'slicer' ? X14 : X15;
    const cachePart =
      kind === 'slicer'
        ? 'xl/slicerCaches/slicerCache1.xml'
        : 'xl/timelineCaches/timelineCache1.xml';
    const shapePart = kind === 'slicer' ? 'xl/slicers/slicer1.xml' : 'xl/timelines/timeline1.xml';
    const shapeRoot = kind === 'slicer' ? 'slicers' : 'timelines';
    const shapeElement = kind === 'slicer' ? 'slicer' : 'timeline';
    const cacheRoot = kind === 'slicer' ? 'slicerCacheDefinition' : 'timelineCacheDefinition';
    const cacheChild = kind === 'slicer' ? 'tabular' : 'state';
    const cacheRelType = kind === 'slicer' ? 'slicerCache' : 'timelineCache';
    const shapeRelType = kind === 'slicer' ? 'slicer' : 'timeline';
    const base = new OoxmlPackage(
      pivotWorkbook({
        owners: options.survivingPivot ? ['Pivot', 'Keeper'] : ['Pivot'],
        caches: options.survivingPivot ? [0, 0] : [0],
        sources: ['Data']
      })
    );
    const workbookRoot = parseXml(base.part('xl/workbook.xml'));
    const workbookRelations = parseXml(base.part('xl/_rels/workbook.xml.rels'));
    const relationshipPart = new Map<string, string>();
    for (const relationship of directChildren(workbookRelations, PACKAGE_REL, 'Relationship')) {
      const id = attr(relationship, 'Id');
      const target = attr(relationship, 'Target');
      if (id && target) relationshipPart.set(id, relationTargetPart('xl', target));
    }
    const partOf = (name: string): string => {
      for (const group of directChildren(workbookRoot, SHEET, 'sheets'))
        for (const sheet of directChildren(group, SHEET, 'sheet'))
          if (attr(sheet, 'name') === name) {
            const id = attr(sheet, 'id', REL);
            const part = id ? relationshipPart.get(id) : undefined;
            if (part) return part;
          }
      throw new Error(`worksheet ${name} is missing from the fixture`);
    };
    const keeper = partOf('Keeper');
    const keeperRels = `xl/worksheets/_rels/${keeper.slice('xl/worksheets/'.length)}.rels`;
    const decode = (part: string): string => new TextDecoder().decode(base.part(part));
    const patches: Record<string, Uint8Array> = {
      [cachePart]: bytes(
        `<${cacheRoot} xmlns="${extension}"${options.cacheWithName === false ? '' : ' name="Filter1"'} sourceName="项目">` +
          `<${cacheChild} pivotCacheId="1"/>` +
          `<pivotTables><pivotTable tabId="2" name="PivotTable1"/></pivotTables>` +
          `</${cacheRoot}>`
      ),
      'xl/_rels/workbook.xml.rels': bytes(
        decode('xl/_rels/workbook.xml.rels').replace(
          '</Relationships>',
          `<Relationship Id="rIdExt" Type="${REL}/${cacheRelType}" Target="${cachePart.replace('xl/', '')}"/></Relationships>`
        )
      ),
      '[Content_Types].xml': bytes(
        decode('[Content_Types].xml').replace(
          '</Types>',
          `<Override PartName="/${cachePart}" ContentType="${
            kind === 'slicer'
              ? 'application/vnd.ms-excel.slicerCache+xml'
              : 'application/vnd.ms-excel.timelineCache+xml'
          }"/></Types>`
        )
      )
    };
    if (withShape) {
      patches[keeper] = bytes(
        `<worksheet xmlns="${SHEET}" xmlns:r="${REL}"><sheetData/><drawing r:id="rIdDraw"/></worksheet>`
      );
      const existing = base.has(keeperRels)
        ? decode(keeperRels)
        : `<Relationships xmlns="${PACKAGE_REL}"></Relationships>`;
      patches[keeperRels] = bytes(
        existing.replace(
          '</Relationships>',
          `<Relationship Id="rIdDraw" Type="${REL}/drawing" Target="../drawings/drawing1.xml"/></Relationships>`
        )
      );
      patches['xl/drawings/drawing1.xml'] = bytes(
        `<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">` +
          '<xdr:absoluteAnchor><xdr:from><xdr:col>1</xdr:col><xdr:colOff>0</xdr:colOff>' +
          '<xdr:row>0</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:ext cx="1828800" cy="1828800"/>' +
          `<mc:AlternateContent><mc:Choice Requires="sle15"><sle:${shapeElement} xmlns:sle="${extension}" xmlns:r="${REL}" r:id="rIdShape"/></mc:Choice>` +
          '<mc:Fallback><xdr:sp macro="" textlink=""/></mc:Fallback></mc:AlternateContent>' +
          '<xdr:clientData/></xdr:absoluteAnchor>' +
          '<xdr:absoluteAnchor><xdr:from><xdr:col>3</xdr:col><xdr:colOff>0</xdr:colOff>' +
          '<xdr:row>3</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:ext cx="914400" cy="914400"/>' +
          '<xdr:sp macro="" textlink="Plain"/><xdr:clientData/></xdr:absoluteAnchor>' +
          '</xdr:wsDr>'
      );
      patches['xl/drawings/_rels/drawing1.xml.rels'] = bytes(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rIdShape" Type="${REL}/${shapeRelType}" Target="../${shapePart.replace('xl/', '')}"/></Relationships>`
      );
      patches[shapePart] = bytes(
        `<${shapeRoot} xmlns="${extension}">` +
          `<${shapeElement} name="项目" cache="Filter1" caption="项目" rowHeight="234949"/>` +
          `</${shapeRoot}>`
      );
      if (options.shapeWithRels) {
        const rels = `${shapePart.slice(0, shapePart.lastIndexOf('/'))}/_rels/${shapePart.split('/').pop()}.rels`;
        patches[rels] = bytes(
          `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rIdImage" Type="${REL}/image" Target="../media/image1.png"/></Relationships>`
        );
        patches['xl/media/image1.png'] = bytes('image');
        patches['[Content_Types].xml'] = bytes(
          new TextDecoder()
            .decode(patches['[Content_Types].xml'] ?? bytes(''))
            .replace('</Types>', '<Default Extension="png" ContentType="image/png"/></Types>')
        );
      }
      const types = new TextDecoder().decode(patches['[Content_Types].xml'] ?? bytes(''));
      patches['[Content_Types].xml'] = bytes(
        types.replace(
          '</Types>',
          '<Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>' +
            `<Override PartName="/${shapePart}" ContentType="${
              kind === 'slicer'
                ? 'application/vnd.ms-excel.slicer+xml'
                : 'application/vnd.ms-excel.timeline+xml'
            }"/></Types>`
        )
      );
    }
    return base.replaceParts(patches);
  }

  test.each(['slicer', 'timeline'] as const)(
    "drops a surviving sheet's %s with the pivot table it belongs to",
    (kind) => {
      const engine = new XlsxFormatEngine();
      // The deleted sheet owns the cache's last pivot table while Keeper, a
      // surviving sheet, hosts the slicer anchored on it. Excel removes a
      // slicer with its pivot table, so the delete cascades across sheets:
      // the cache part goes, Keeper's shape goes with its drawing entry and
      // anchor, and Keeper itself stays intact (#378).
      const source = slicerCascadeWorkbook({ kind });
      const sheetId = sheetIdOf(source, 'Pivot');
      const inspected = engine.inspect(source).metadata.sheets as Array<Record<string, unknown>>;
      expect(inspected.find((entry) => entry.sheetId === sheetId)).not.toHaveProperty(
        'deleteBlocked'
      );
      const result = engine.apply(source, [{ type: 'deleteSheet', sheetId }]);
      expect(
        (result.metadata.sheets as Array<Record<string, unknown>>).map((sheet) => sheet.name)
      ).toEqual(['Data', 'Keeper']);
      const after = new OoxmlPackage(result.document);
      const before = new OoxmlPackage(source);
      const cachePart =
        kind === 'slicer'
          ? 'xl/slicerCaches/slicerCache1.xml'
          : 'xl/timelineCaches/timelineCache1.xml';
      const shapePart = kind === 'slicer' ? 'xl/slicers/slicer1.xml' : 'xl/timelines/timeline1.xml';
      for (const part of [
        'xl/pivotTables/pivotTable1.xml',
        'xl/pivotTables/_rels/pivotTable1.xml.rels',
        'xl/pivotCache/pivotCacheDefinition1.xml',
        'xl/pivotCache/_rels/pivotCacheDefinition1.xml.rels',
        'xl/pivotCache/pivotCacheRecords1.xml',
        cachePart,
        shapePart
      ]) {
        expect(after.has(part), `${part} survives the delete`).toBe(false);
      }
      // Keeper keeps its sheet and its relationships byte-for-byte - only the
      // slicer's entry and its anchored block leave the drawing.
      const workbookRoot = parseXml(before.part('xl/workbook.xml'));
      const workbookRelations = parseXml(before.part('xl/_rels/workbook.xml.rels'));
      const relationshipPart = new Map<string, string>();
      for (const relationship of directChildren(workbookRelations, PACKAGE_REL, 'Relationship')) {
        const id = attr(relationship, 'Id');
        const target = attr(relationship, 'Target');
        if (id && target) relationshipPart.set(id, relationTargetPart('xl', target));
      }
      const keeper = (() => {
        for (const group of directChildren(workbookRoot, SHEET, 'sheets'))
          for (const sheet of directChildren(group, SHEET, 'sheet'))
            if (attr(sheet, 'name') === 'Keeper') {
              const id = attr(sheet, 'id', REL);
              const part = id ? relationshipPart.get(id) : undefined;
              if (part) return part;
            }
        throw new Error('Keeper is missing from the fixture');
      })();
      expect(after.part(keeper)).toEqual(before.part(keeper));
      const keeperRels = `xl/worksheets/_rels/${keeper.slice('xl/worksheets/'.length)}.rels`;
      expect(after.part(keeperRels)).toEqual(before.part(keeperRels));
      const drawing = new TextDecoder().decode(after.part('xl/drawings/drawing1.xml'));
      expect(drawing).toContain('textlink="Plain"');
      expect(drawing).not.toContain('rIdShape');
      const drawingRels = new TextDecoder().decode(
        after.part('xl/drawings/_rels/drawing1.xml.rels')
      );
      expect(drawingRels).not.toContain('slicer1.xml');
      expect(drawingRels).not.toContain('timeline1.xml');
      const rels = new TextDecoder().decode(after.part('xl/_rels/workbook.xml.rels'));
      expect(rels).not.toContain(cachePart.replace('xl/', ''));
      expect(rels).not.toContain('pivotCache/pivotCacheDefinition1.xml');
      const types = new TextDecoder().decode(after.part('[Content_Types].xml'));
      expect(types).not.toContain(shapePart);
      expect(types).not.toContain(cachePart);
      expect(types).toContain('/xl/drawings/drawing1.xml');
      const workbook = new TextDecoder().decode(after.part('xl/workbook.xml'));
      expect(workbook).not.toContain('<pivotCaches>');
      expectPackageConsistent(after);
    }
  );

  test.each(['slicer', 'timeline'] as const)(
    'keeps the %s chain when the pivot cache survives',
    (kind) => {
      const engine = new XlsxFormatEngine();
      // Keeper's own pivot table still uses the cache, so deleting Pivot
      // recycles nothing: the slicer cache, the shape and the drawing stay
      // byte-for-byte, and nothing about the delete touches them (#378).
      const source = slicerCascadeWorkbook({ kind, survivingPivot: true });
      const sheetId = sheetIdOf(source, 'Pivot');
      const result = engine.apply(source, [{ type: 'deleteSheet', sheetId }]);
      const after = new OoxmlPackage(result.document);
      const before = new OoxmlPackage(source);
      for (const part of [
        'xl/pivotCache/pivotCacheDefinition1.xml',
        'xl/pivotCache/pivotCacheRecords1.xml',
        'xl/pivotTables/pivotTable2.xml',
        'xl/drawings/drawing1.xml',
        'xl/drawings/_rels/drawing1.xml.rels'
      ]) {
        expect(after.part(part), `${part} must stay byte-identical`).toEqual(before.part(part));
      }
      if (kind === 'slicer') {
        expect(after.part('xl/slicerCaches/slicerCache1.xml')).toEqual(
          before.part('xl/slicerCaches/slicerCache1.xml')
        );
        expect(after.part('xl/slicers/slicer1.xml')).toEqual(before.part('xl/slicers/slicer1.xml'));
      } else {
        expect(after.part('xl/timelineCaches/timelineCache1.xml')).toEqual(
          before.part('xl/timelineCaches/timelineCache1.xml')
        );
        expect(after.part('xl/timelines/timeline1.xml')).toEqual(
          before.part('xl/timelines/timeline1.xml')
        );
      }
      const rels = new TextDecoder().decode(after.part('xl/_rels/workbook.xml.rels'));
      expect(rels).toContain(
        kind === 'slicer' ? 'slicerCaches/slicerCache1.xml' : 'timelineCaches/timelineCache1.xml'
      );
      const types = new TextDecoder().decode(after.part('[Content_Types].xml'));
      expect(types).toContain(
        kind === 'slicer' ? 'xl/slicers/slicer1.xml' : 'xl/timelines/timeline1.xml'
      );
      expectPackageConsistent(after);
    }
  );

  test.each(['slicer', 'timeline'] as const)(
    'still refuses when the recycled %s cache cannot be traced',
    (kind) => {
      const engine = new XlsxFormatEngine();
      // The cache names the recycled workbook cache ID but carries no name, so
      // no shape can be traced to it: recycling it would leave its shapes
      // pointing at nothing. The delete refuses and names the part (#378).
      const source = slicerCascadeWorkbook({ kind, cacheWithName: false });
      const sheetId = sheetIdOf(source, 'Pivot');
      const inspected = engine.inspect(source).metadata.sheets as Array<Record<string, unknown>>;
      const sheet = inspected.find((entry) => entry.sheetId === sheetId)!;
      expect(sheet.deleteBlocked).toBe(true);
      expect(String(sheet.deleteReason)).toContain(
        kind === 'slicer'
          ? 'xl/slicerCaches/slicerCache1.xml'
          : 'xl/timelineCaches/timelineCache1.xml'
      );
      expect(() => engine.apply(source, [{ type: 'deleteSheet', sheetId }])).toThrow(
        /not removable yet/
      );
    }
  );

  test.each(['slicer', 'timeline'] as const)(
    'still refuses a cascaded %s that carries relationships of its own',
    (kind) => {
      const engine = new XlsxFormatEngine();
      // A shape part with relationships of its own - real slicers never carry
      // any - takes unknown targets with it that the engine cannot classify.
      // The delete refuses and names the shape, not the cache it names (#378).
      const source = slicerCascadeWorkbook({ kind, shapeWithRels: true });
      const sheetId = sheetIdOf(source, 'Pivot');
      const inspected = engine.inspect(source).metadata.sheets as Array<Record<string, unknown>>;
      const sheet = inspected.find((entry) => entry.sheetId === sheetId)!;
      expect(sheet.deleteBlocked).toBe(true);
      expect(String(sheet.deleteReason)).toContain(
        kind === 'slicer' ? 'xl/slicers/slicer1.xml' : 'xl/timelines/timeline1.xml'
      );
      expect(() => engine.apply(source, [{ type: 'deleteSheet', sheetId }])).toThrow(
        /not removable yet/
      );
    }
  );

  test('deleting a worksheet keeps the view and name indexes consistent', () => {
    const engine = new XlsxFormatEngine();
    const added = engine.apply(fixture(blank), [
      { type: 'addSheet', name: 'Middle' },
      { type: 'addSheet', name: 'Keeper' }
    ]);
    const archive = new OoxmlPackage(added.document);
    const source = archive.replaceParts({
      'xl/workbook.xml': bytes(
        new TextDecoder()
          .decode(archive.part('xl/workbook.xml'))
          .replace(
            '</sheets>',
            `</sheets><bookViews><workbookView activeTab="1" firstSheet="2"/></bookViews><definedNames><definedName name="GlobalMid">Middle!$A$1</definedName><definedName name="MidOnly" localSheetId="1">Middle!$A$2</definedName><definedName name="KeeperOnly" localSheetId="2">Data!$A$1</definedName></definedNames>`
          )
      )
    });
    const result = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's6' }]);
    expect(result.metadata).toMatchObject({
      sheets: [
        { sheetId: 's5', name: 'Data' },
        { sheetId: 's7', name: 'Keeper' }
      ]
    });
    const workbook = new TextDecoder().decode(
      new OoxmlPackage(result.document).part('xl/workbook.xml')
    );
    // The view follows the sheets: the deleted tab was active, so the view
    // lands on the first survivor and later indexes shift down.
    expect(workbook).toContain('<workbookView activeTab="0" firstSheet="1"/>');
    // Scoped names die with their sheet; later scopes shift down; global
    // values follow the deleted sheet to #REF!.
    expect(workbook).not.toContain('MidOnly');
    expect(workbook).toContain(
      '<definedName name="KeeperOnly" localSheetId="1">Data!$A$1</definedName>'
    );
    expect(workbook).toContain('<definedName name="GlobalMid">#REF!</definedName>');
  });

  test('shows deleted-sheet references as #REF! and propagates the error to dependents', () => {
    const engine = new XlsxFormatEngine();
    // Every broken reference starts with a stale cached number: a delete must
    // not keep presenting it as a valid result. C1 proves a literal string
    // that merely contains "#REF!" is not mistaken for a broken reference.
    const source = new OoxmlPackage(
      engine.apply(fixture(blank), [{ type: 'addSheet', name: 'Keeper' }]).document
    ).replaceParts({
      'xl/worksheets/sheet1.xml': bytes(
        `<worksheet xmlns="${SHEET}"><sheetData>` +
          '<row r="1">' +
          '<c r="A1"><f>SUM(Data!A1:A2)</f><v>30</v></c>' +
          '<c r="B1"><f>Data!A1*2</f><v>20</v></c>' +
          '<c r="C1" t="str"><f>"x #REF! y"</f><v>x #REF! y</v></c>' +
          // An external workbook reference keeps the deleted sheet's name by
          // design: the state must come from the calculation, never from the
          // formula text mentioning the deleted name.
          '<c r="D1"><f>[1]Data!A1</f><v>99</v></c>' +
          '</row>' +
          '<row r="2">' +
          '<c r="A2"><f>A1+1</f><v>31</v></c>' +
          '<c r="B2"><f>SUM(A1:A1)</f><v>30</v></c>' +
          '</row>' +
          '</sheetData></worksheet>'
      )
    });
    const deleted = engine.apply(source, [{ type: 'deleteSheet', sheetId: 's5' }]);
    const keeper = (deleted.metadata.sheets as { cells: Array<Record<string, unknown>> }[])[0]!;
    expect(keeper).toMatchObject({ sheetId: 's6', name: 'Keeper' });
    expect(keeper.cells).toEqual(
      expect.arrayContaining([
        // Direct references to the deleted sheet are definite #REF! errors,
        // never the stale cached numbers.
        expect.objectContaining({
          cell: 'A1',
          value: '#REF!',
          valueType: 'e',
          calculation: 'calculated',
          calculationMismatch: true,
          formula: 'SUM(#REF!)'
        }),
        expect.objectContaining({
          cell: 'B1',
          value: '#REF!',
          valueType: 'e',
          calculation: 'calculated',
          calculationMismatch: true,
          formula: '#REF!*2'
        }),
        // A literal string stays a literal string.
        expect.objectContaining({ cell: 'C1', value: 'x #REF! y', calculation: 'calculated' }),
        // A single-cell dependent inherits the error like Excel.
        expect.objectContaining({
          cell: 'A2',
          value: '#REF!',
          valueType: 'e',
          calculation: 'calculated',
          calculationMismatch: true,
          formula: 'A1+1'
        }),
        // Range and single-cell dependents both inherit the error like Excel;
        // the wrapped aggregates carry a #REF! member instead of skipping it.
        expect.objectContaining({
          cell: 'B2',
          value: '#REF!',
          valueType: 'e',
          calculation: 'calculated',
          calculationMismatch: true,
          formula: 'SUM(A1:A1)'
        }),
        // The external reference keeps mentioning the deleted sheet's name
        // yet stays deferred with its reason: the state is not inferred from
        // the formula text, and the stale cache is flagged, not trusted.
        expect.objectContaining({
          cell: 'D1',
          calculation: 'deferred',
          calculationReason: expect.any(String),
          formula: '[1]Data!A1'
        })
      ])
    );
    // The next save writes the errors down with Excel's t="e" semantics, so a
    // reopened file shows the same #REF! from its cached values.
    const saved = engine.apply(deleted.document, [
      { type: 'setRangeValues', sheetId: 's6', range: 'E1', parseFormulas: false, values: [[7]] }
    ]);
    const xml = new TextDecoder().decode(
      new OoxmlPackage(saved.document).part('xl/worksheets/sheet1.xml')
    );
    expect(xml).toContain('<c r="A1" t="e"><f>SUM(#REF!)</f><v>#REF!</v></c>');
    expect(xml).toContain('<c r="A2" t="e"><f>A1+1</f><v>#REF!</v></c>');
    expect(xml).toContain('<c r="B2" t="e"><f>SUM(A1:A1)</f><v>#REF!</v></c>');
    // A save must not persist the deferred formula's stale cache as a trusted
    // value; the recalculation request takes over from there.
    expect(xml).toContain('<c r="D1"><f>[1]Data!A1</f><v/></c>');
    // Reopened, the file presents the same states through the inspect view:
    // the written #REF! caches stay definite errors, and the external
    // reference stays deferred instead of resurrecting its stale cache.
    const reopened = (
      engine.inspect(saved.document).metadata.sheets as {
        cells: Array<Record<string, unknown>>;
      }[]
    )[0]!;
    expect(reopened.cells).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          cell: 'A1',
          value: '#REF!',
          valueType: 'e',
          calculation: 'calculated',
          formula: 'SUM(#REF!)'
        }),
        expect.objectContaining({
          cell: 'A2',
          value: '#REF!',
          valueType: 'e',
          calculation: 'calculated',
          formula: 'A1+1'
        }),
        expect.objectContaining({
          cell: 'B2',
          value: '#REF!',
          valueType: 'e',
          calculation: 'calculated',
          formula: 'SUM(A1:A1)'
        }),
        expect.objectContaining({
          cell: 'D1',
          calculation: 'deferred',
          calculationReason: expect.any(String),
          formula: '[1]Data!A1'
        }),
        expect.objectContaining({ cell: 'E1', value: '7' })
      ])
    );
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

  test('blocks renaming only the worksheet a legacy VML control references', () => {
    const engine = new XlsxFormatEngine();
    const original = new OoxmlPackage(structuredWorkbook());
    // A control converted from an older workbook keeps its formula inside the
    // VML shape instead of a ctrlProp part. The engine maintains neither that
    // shape nor the query behind it, so the rename refuses the sheet the shape
    // points at and names the part — while every other tab stays renamable.
    const vml = 'xl/drawings/vmlDrawing1.vml';
    const legacy = new TextDecoder()
      .decode(original.part(vml))
      .replace(
        '<x:Checked>Unchecked</x:Checked>',
        '<x:Checked>Unchecked</x:Checked><x:FmlaLink>Data!$A$9</x:FmlaLink>'
      );
    const source = original.replaceParts({ [vml]: bytes(legacy) });

    const inspected = engine.inspect(source).metadata;
    expect(inspected.sheetRenameEditable).toBe(false);
    const inspectedSheets = inspected.sheets as Array<Record<string, unknown>>;
    expect(inspectedSheets[0]!.renameBlocked).toBe(true);
    expect(String(inspectedSheets[0]!.renameReason)).toContain('VML');
    expect(String(inspectedSheets[0]!.renameReason)).toContain(vml);
    // The unrelated tab carries no blocker: the legacy shape does not address
    // it, and the chart, table and pivot objects never lock a rename.
    expect(inspectedSheets[1]!.renameBlocked).toBeUndefined();

    expect(() =>
      engine.apply(source, [{ type: 'renameSheet', sheetId: 's5', name: 'Report' }])
    ).toThrow(/VML/);
    // Nothing is written before the whole plan is built, so a batch whose first
    // command would have succeeded changes nothing either.
    expect(() =>
      engine.apply(source, [
        { type: 'renameSheet', sheetId: 's6', name: 'Overview' },
        { type: 'renameSheet', sheetId: 's5', name: 'Report' }
      ])
    ).toThrow(/VML/);

    const renamed = engine.apply(source, [
      { type: 'renameSheet', sheetId: 's6', name: 'Overview' }
    ]);
    const archive = new OoxmlPackage(renamed.document);
    // The legacy part keeps the stale-looking reference it always had — it
    // addresses `Data`, which still exists under that name.
    expect(archive.part(vml)).toEqual(new OoxmlPackage(source).part(vml));
    expect(new TextDecoder().decode(archive.part(vml))).toContain('Data!$A$9');
    expectPackageIntact(new OoxmlPackage(source), archive);
  });

  test.each([
    ['Q1 & Q2', 'Q1 &amp; Q2'],
    ["O'Brien", 'O&apos;&apos;Brien'],
    ['数据', '&#x6570;&#25454;']
  ])('blocks encoded unsupported references to %s in text and attributes', (name, encoded) => {
    const engine = new XlsxFormatEngine();
    const original = new OoxmlPackage(fixture());
    const workbook = new TextDecoder().decode(original.part('xl/workbook.xml'));
    for (const dependency of [
      `<x:FmlaLink>'${encoded}'!$A$1</x:FmlaLink>`,
      `<x:Properties linkedCell="'${encoded}'!$A$1"/>`
    ]) {
      const source = original.replaceParts({
        'xl/workbook.xml': bytes(
          workbook.replace('name="Data"', `name="${name.replaceAll('&', '&amp;')}"`)
        ),
        'xl/drawings/vmlDrawing1.vml': bytes(
          `<xml xmlns:x="urn:schemas-microsoft-com:office:excel">${dependency}</xml>`
        )
      });
      const sheets = engine.inspect(source).metadata.sheets as Array<Record<string, unknown>>;
      expect(sheets[0]!.renameBlocked).toBe(true);
      expect(String(sheets[0]!.renameReason)).toContain('vmlDrawing1.vml');
      expect(() =>
        engine.apply(source, [{ type: 'renameSheet', sheetId: 's5', name: 'Report' }])
      ).toThrow(/VML/);
    }
  });

  test('blocks renaming a worksheet a data connection still sources', () => {
    const engine = new XlsxFormatEngine();
    const original = new OoxmlPackage(structuredWorkbook());
    // A query table reads its rows from a range of this workbook, named the way
    // SQL names it. Neither the query nor the connection follows a rename, so
    // the dependency is reported with its own reason.
    const decodePart = (part: string): string => new TextDecoder().decode(original.part(part));
    const source = original.replaceParts({
      '[Content_Types].xml': bytes(
        decodePart('[Content_Types].xml').replace(
          '</Types>',
          `<Override PartName="/xl/connections.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.connections+xml"/>\n<Override PartName="/xl/queryTables/queryTable1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.queryTable+xml"/></Types>`
        )
      ),
      'xl/_rels/workbook.xml.rels': bytes(
        decodePart('xl/_rels/workbook.xml.rels').replace(
          '</Relationships>',
          `<Relationship Id="rIdConn" Type="${REL}/connections" Target="connections.xml"/></Relationships>`
        )
      ),
      'xl/connections.xml': bytes(
        `<connections xmlns="${SHEET}"><connection id="1" type="1" keepAlive="1" refreshedVersion="3"><dbPr connection="Provider=Microsoft.ACE.OLEDB.12.0;Data Source=Book.xlsx;" command="SELECT * FROM [Data$A1:B3]"/></connection></connections>`
      ),
      'xl/worksheets/_rels/sheet1.xml.rels': bytes(
        decodePart('xl/worksheets/_rels/sheet1.xml.rels').replace(
          '</Relationships>',
          `<Relationship Id="rIdQuery" Type="${REL}/queryTable" Target="../queryTables/queryTable1.xml"/></Relationships>`
        )
      ),
      'xl/queryTables/queryTable1.xml': bytes(
        `<queryTable xmlns="${SHEET}" name="外部数据" connectionId="1" autoFormatId="16"><queryTableRefresh nextId="2"><queryTableFields count="1"><queryTableField id="1" name="项目"/></queryTableFields></queryTableRefresh></queryTable>`
      )
    });

    const inspected = engine.inspect(source).metadata;
    const inspectedSheets = inspected.sheets as Array<Record<string, unknown>>;
    expect(inspectedSheets[0]!.renameBlocked).toBe(true);
    expect(String(inspectedSheets[0]!.renameReason)).toContain('数据连接');
    expect(String(inspectedSheets[0]!.renameReason)).toContain('xl/connections.xml');
    // The query table part itself names no worksheet, and the connection only
    // sources `Data`: the other tab stays renamable.
    expect(inspectedSheets[1]!.renameBlocked).toBeUndefined();
    expect(() =>
      engine.apply(source, [{ type: 'renameSheet', sheetId: 's5', name: 'Report' }])
    ).toThrow(/数据连接/);

    const renamed = engine.apply(source, [
      { type: 'renameSheet', sheetId: 's6', name: 'Overview' }
    ]);
    const archive = new OoxmlPackage(renamed.document);
    const before = new OoxmlPackage(source);
    for (const part of ['xl/connections.xml', 'xl/queryTables/queryTable1.xml'])
      expect(archive.part(part)).toEqual(before.part(part));
    expectPackageIntact(before, archive);
  });

  test('keeps prose that spells a sheet reference from blocking or changing a rename', () => {
    const engine = new XlsxFormatEngine();
    const original = new OoxmlPackage(structuredWorkbook());
    // Shared strings and cached chart values are prose: they may spell
    // something that looks exactly like a reference without being one. Excel
    // keeps both verbatim, and neither may lock the rename of a sheet it
    // merely mentions.
    const prose = `<sst xmlns="${SHEET}" count="1" uniqueCount="1"><si><t>见 Data!A1 与 'Summary'!B2 的说明</t></si></sst>`;
    const source = original.replaceParts({
      'xl/sharedStrings.xml': bytes(prose),
      'xl/charts/chart1.xml': bytes(
        new TextDecoder()
          .decode(original.part('xl/charts/chart1.xml'))
          .replace(
            '<c:pt idx="0"><c:v>标题</c:v></c:pt>',
            '<c:pt idx="0"><c:v>Data!A1</c:v></c:pt>'
          )
      )
    });

    const inspected = engine.inspect(source).metadata;
    expect(inspected.sheetRenameEditable).toBe(true);
    const inspectedSheets = inspected.sheets as Array<Record<string, unknown>>;
    expect(inspectedSheets[0]!.renameBlocked).toBeUndefined();

    const result = engine.apply(source, [{ type: 'renameSheet', sheetId: 's5', name: 'Report' }]);
    const archive = new OoxmlPackage(result.document);
    const before = new OoxmlPackage(source);
    // The prose stays exactly as it was, while the real references around it
    // follow the rename.
    expect(archive.part('xl/sharedStrings.xml')).toEqual(before.part('xl/sharedStrings.xml'));
    const chart = new TextDecoder().decode(archive.part('xl/charts/chart1.xml'));
    expect(chart).toContain('<c:pt idx="0"><c:v>Data!A1</c:v></c:pt>');
    expect(chart).toContain('<c:f>Report!$A$1</c:f>');
    expectPackageIntact(before, archive);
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
    expect(summary).toContain('#REF!+SUM(#REF!)');
    expect(summary).toContain(`IF(#REF!="Data!",#REF!,#REF!)`);
    // The 3D span loses its start end and shrinks to the surviving sheet.
    expect(summary).toContain('SUM(Summary:Summary!A1)');
    const workbook = decode('xl/workbook.xml');
    expect(workbook).toContain('<definedName name="Total">#REF!</definedName>');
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
    // deleting a chart-bearing sheet is a per-sheet decision: an unrelated
    // orphan chart part blocks nothing, and this single-sheet workbook refuses
    // the delete because the last visible worksheet must remain.
    expect(
      engine.apply(charted, [{ type: 'renameSheet', sheetId: 's5', name: 'Other' }]).metadata
    ).toMatchObject({ sheets: [{ name: 'Other' }] });
    expect(() => engine.apply(charted, [{ type: 'deleteSheet', sheetId: 's5' }])).toThrow(
      /visible worksheet/
    );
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
    // A worksheet whose relationships are only external hyperlinks owns no
    // parts at all: the delete goes through and takes the relationship file
    // with it instead of locking the tab.
    const related = new OoxmlPackage(
      engine.apply(original, [{ type: 'addSheet', name: 'Related' }]).document
    ).replaceParts({
      'xl/worksheets/_rels/sheet1.xml.rels': bytes(
        `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rIdLink" Type="${REL}/hyperlink" Target="https://example.com/" TargetMode="External"/></Relationships>`
      )
    });
    const relatedDeleted = engine.apply(related, [{ type: 'deleteSheet', sheetId: 's6' }]);
    expect(relatedDeleted.metadata).toMatchObject({ sheets: [{ name: 'Data' }] });
    expect(
      new OoxmlPackage(relatedDeleted.document).has('xl/worksheets/_rels/sheet1.xml.rels')
    ).toBe(false);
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

  test.each(['column', 'bar', 'line', 'area', 'pie', 'doughnut'])(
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
      if (chartType !== 'pie' && chartType !== 'doughnut') expect(chart.svg).toContain('苹果');
      expect(chart.svg).toMatch(/<(rect|path|polyline) /);
      expect(preview(engine.inspect(saved.document).metadata)).toEqual(chart);
    }
  );

  test('draws data labels only when insertChart asks for showValues', () => {
    const engine = new XlsxFormatEngine();
    const filled = engine.apply(engine.create('标签', 'briefing').document, [
      {
        type: 'setRangeValues',
        sheetId: 's1',
        range: 'A1:B3',
        values: [
          ['项目', '数量'],
          ['苹果', 10],
          ['香蕉', 20]
        ]
      }
    ]).document;
    const chartXml = (extra: object) => {
      const saved = engine.apply(filled, [
        { type: 'insertChart', sheetId: 's1', range: 'A1:B3', ...extra }
      ]);
      const archive = new OoxmlPackage(saved.document);
      return new TextDecoder().decode(archive.part('xl/charts/chart1.xml'));
    };
    expect(chartXml({ showValues: true })).toContain('<c:dLbls><c:showVal val="1"/>');
    expect(chartXml({})).not.toContain('<c:dLbls>');
    expect(() =>
      engine.apply(filled, [
        // showValues must be a boolean.
        { type: 'insertChart', sheetId: 's1', range: 'A1:B3', showValues: 'yes' }
      ])
    ).toThrow(/Spreadsheet chart is invalid/);
  });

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
      (
        engine.inspect(content).metadata as { sheets: { sheetId: string; cells: unknown[] }[] }
      ).sheets.find((sheet) => sheet.sheetId === 's1')?.cells;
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

  test('hides a mixed range of present and missing rows without overlapping patches', () => {
    const engine = new XlsxFormatEngine();
    const source = fixture(
      `<worksheet xmlns="${SHEET}"><dimension ref="A1:A3"/><sheetData><row r="1"><c r="A1"><v>1</v></c></row><row r="3"><c r="A3"><v>3</v></c></row></sheetData></worksheet>`
    );
    // Rows 1 and 3 exist; 2 and 4 are missing. Row 3 is rewritten and also the
    // anchor row 2 inserts before, so the insert must fold into its replacement.
    const hidden = engine.apply(source, [
      { type: 'setRowHidden', sheetId: 's5', row: '1:4', hidden: true }
    ]);
    expect(
      (hidden.metadata as { sheets: { hiddenRows?: number[] }[] }).sheets[0]!.hiddenRows
    ).toEqual([1, 2, 3, 4]);
    expect(hidden.metadata).toMatchObject({
      sheets: [{ cells: expect.arrayContaining([expect.objectContaining({ cell: 'A3' })]) }]
    });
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
