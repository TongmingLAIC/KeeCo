import { expect, test } from 'vitest';
import { XlsxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/xlsx-format.js';
import { OoxmlPackage } from '../../packages/plugins/src/modules/office/service/src/ooxml-package.js';

const engine = new XlsxFormatEngine();
const tables = (content: Uint8Array) =>
  (
    engine.inspect(content).metadata as {
      sheets: {
        tables: {
          style: string;
          styleRules: { type: string; format: Record<string, unknown> }[];
        }[];
      }[];
    }
  ).sheets[0]!.tables;

test('resolves toolbar table styles from workbook theme without changing direct cell formats', () => {
  const tabled = engine.apply(engine.create('Table styles', 'briefing').document, [
    {
      type: 'setTable',
      sheetId: 's1',
      range: 'A1:B3',
      name: 'Sales',
      styleName: 'TableStyleMedium2'
    }
  ]).document;
  const before = new OoxmlPackage(tabled);
  const colors = new Set();
  for (const styleName of [
    'TableStyleMedium2',
    'TableStyleMedium4',
    'TableStyleMedium9',
    'TableStyleMedium11',
    'TableStyleLight1',
    'TableStyleDark1'
  ]) {
    const result = engine.apply(tabled, [
      { type: 'setTableStyle', sheetId: 's1', tableName: 'Sales', styleName }
    ]);
    const header = tables(result.document)[0]!.styleRules.find((rule) => rule.type === 'headerRow');
    expect(header?.format['fillColor']).toMatch(/^#[0-9A-F]{6}$/);
    expect(header?.format['bold']).toBe(true);
    colors.add(header?.format['fillColor']);
    const after = new OoxmlPackage(result.document);
    expect(after.part('xl/styles.xml')).toEqual(before.part('xl/styles.xml'));
    expect(after.part('xl/worksheets/sheet1.xml')).toEqual(before.part('xl/worksheets/sheet1.xml'));
  }
  expect(colors.size).toBeGreaterThan(3);
});

test('resolves workbook-declared differential table formats and stripe sizes', () => {
  const tabled = engine.apply(engine.create('Custom table', 'briefing').document, [
    { type: 'setTable', sheetId: 's1', range: 'A1:B3', name: 'Sales' }
  ]).document;
  const archive = new OoxmlPackage(tabled);
  const xml = new TextDecoder().decode(archive.part('xl/styles.xml'));
  const styles = xml
    .replace(/<dxfs\b[^>]*(?:\/>|>[\s\S]*?<\/dxfs>)/g, '')
    .replace(/<tableStyles\b[^>]*(?:\/>|>[\s\S]*?<\/tableStyles>)/g, '')
    .replace(
      '</styleSheet>',
      '<dxfs count="1"><dxf><font><b/></font><fill><patternFill patternType="solid"><fgColor rgb="FF123456"/></patternFill></fill></dxf></dxfs><tableStyles count="1"><tableStyle name="Custom"><tableStyleElement type="headerRow" dxfId="0"/><tableStyleElement type="firstRowStripe" dxfId="0" size="2"/></tableStyle></tableStyles></styleSheet>'
    );
  const source = archive.replace('xl/styles.xml', new TextEncoder().encode(styles));
  const result = engine.apply(source, [
    { type: 'setTableStyle', sheetId: 's1', tableName: 'Sales', styleName: 'Custom' }
  ]);
  expect(tables(result.document)[0]!.styleRules).toEqual([
    { type: 'headerRow', size: 1, format: { bold: true, fillColor: '#123456' } },
    { type: 'firstRowStripe', size: 2, format: { bold: true, fillColor: '#123456' } }
  ]);
});
