import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import {
  escapeXmlText,
  paintThemeXml,
  parseZip,
  readPartBytes,
  replaceZipParts,
  writeZip
} from '../dist/index.js';

const spreadsheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const colors = { ink: '203F40', paper: 'F3F8F6', accent: '28635B' };
const entries = ['营业收入', '商品成本', '人员工资', '房租及物业', '推广费', '其他经营支出'];
// Results stay blank until the cells they read are filled in.
const difference = (n) => `IF(COUNT(B${n}:C${n})=2,B${n}-C${n},"")`;

function cell(address, value, style, formula) {
  const attributes = `r="${address}" s="${style}"`;
  // A formula cell carries no cached value; the workbook recalculates on load.
  if (formula) return `<c ${attributes}><f>${escapeXmlText(formula)}</f></c>`;
  if (typeof value === 'number') return `<c ${attributes}><v>${value}</v></c>`;
  return `<c ${attributes} t="inlineStr"><is><t>${escapeXmlText(value)}</t></is></c>`;
}

function row(number, height, cells) {
  return `<row r="${number}" ht="${height}" customHeight="1">${cells.join('')}</row>`;
}

function styles() {
  const font = (size, color, bold = false) =>
    `<font>${bold ? '<b/>' : ''}<sz val="${size}"/><color rgb="FF${color}"/><name val="PingFang SC"/></font>`;
  const solid = (color) =>
    `<fill><patternFill patternType="solid"><fgColor rgb="FF${color}"/><bgColor indexed="64"/></patternFill></fill>`;
  const xf = (fontId, fillId, numFmtId = 0) =>
    `<xf numFmtId="${numFmtId}" fontId="${fontId}" fillId="${fillId}" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center" indent="1" horizontal="${numFmtId ? 'right' : 'left'}"/></xf>`;
  const formats = [
    xf(0, 0), // Labels
    xf(1, 0), // Title
    xf(2, 0), // Instructions
    xf(3, 2), // Header and closing balance
    xf(4, 3), // Editable text
    xf(4, 3, 4), // Editable amounts
    xf(0, 0, 4), // Month-to-month differences
    xf(5, 4), // Subtotal labels
    xf(5, 4, 4), // Subtotals
    xf(3, 2, 4) // Closing balance amounts
  ];
  return `<styleSheet xmlns="${spreadsheet}"><fonts count="6">${[
    font(11, colors.ink),
    font(19, colors.ink, true),
    font(10, '435D5A'),
    font(11, 'FFFFFF', true),
    font(11, '245A70'),
    font(11, colors.ink, true)
  ].join(
    ''
  )}</fonts><fills count="5"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>${solid(colors.accent)}${solid('EAF3F7')}${solid('E0EDE6')}</fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="${formats.length}">${formats.join('')}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
}

function worksheet() {
  const rows = [
    row(1, 43, [cell('A1', '月度经营对比表', 1)]),
    row(2, 29, [
      cell('A2', '浅蓝色格为填写区：填入月份、金额和差异说明。金额单位为元，各项支出填正数。', 2)
    ]),
    row(
      3,
      31,
      ['经营项目', '[本月]', '[上月]', '差异说明', '本期减上期'].map((text, column) =>
        cell('ABCDE'[column] + '3', text, column === 1 || column === 2 ? 4 : 3)
      )
    )
  ];
  entries.forEach((label, index) => {
    const n = index + 4;
    rows.push(
      row(n, 30, [
        cell('A' + n, label, 0),
        cell('B' + n, '', 5),
        cell('C' + n, '', 5),
        cell('D' + n, '', 4),
        cell('E' + n, '', 6, difference(n))
      ])
    );
  });
  const results = [
    ['毛利', '营业收入扣除商品成本。', (col) => `IF(COUNT(${col}4:${col}5)=2,${col}4-${col}5,"")`],
    [
      '经营费用合计',
      '工资、房租、推广及其他支出。',
      (col) => `IF(COUNT(${col}6:${col}9)=0,"",SUM(${col}6:${col}9))`
    ],
    [
      '经营结余',
      '毛利扣除经营费用，未计税费及利息。',
      (col) => `IF(COUNT(${col}10:${col}11)=2,${col}10-${col}11,"")`
    ]
  ];
  results.forEach(([label, note, formula], index) => {
    const n = index + 10;
    const textStyle = n === 12 ? 3 : 7;
    const numberStyle = n === 12 ? 9 : 8;
    rows.push(
      row(n, 32, [
        cell('A' + n, label, textStyle),
        cell('B' + n, '', numberStyle, formula('B')),
        cell('C' + n, '', numberStyle, formula('C')),
        cell('D' + n, note, textStyle),
        cell('E' + n, '', numberStyle, difference(n))
      ])
    );
  });
  return `<worksheet xmlns="${spreadsheet}"><sheetPr><pageSetUpPr fitToPage="1"/></sheetPr><dimension ref="A1:E12"/>
    <sheetViews><sheetView showGridLines="0" workbookViewId="0"><pane ySplit="3" topLeftCell="A4" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
    <sheetFormatPr defaultRowHeight="20"/><cols><col min="1" max="1" width="22" customWidth="1"/><col min="2" max="3" width="18" customWidth="1"/><col min="4" max="4" width="51" customWidth="1"/><col min="5" max="5" width="18" customWidth="1"/></cols>
    <sheetData>${rows.join('')}</sheetData><mergeCells count="2"><mergeCell ref="A1:E1"/><mergeCell ref="A2:E2"/></mergeCells>
    <pageMargins left="0.45" right="0.45" top="0.6" bottom="0.6" header="0.25" footer="0.25"/><pageSetup paperSize="9" orientation="landscape" fitToWidth="1" fitToHeight="1"/></worksheet>`;
}

export function storeOperatingWorkbook(host) {
  const base = parseZip(readFileSync(new URL('../themes/plain.xlsx', import.meta.url)));
  const theme = base.entries.find((entry) => entry.name === 'xl/theme/theme1.xml');
  const workbook = `<workbook xmlns="${spreadsheet}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="月度经营" sheetId="1" r:id="rId1"/></sheets><definedNames><definedName name="输入">月度经营!$B$3:$D$9</definedName></definedNames><calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>`;
  const replacements = {
    'xl/workbook.xml': workbook,
    'xl/worksheets/sheet1.xml': worksheet(),
    'xl/styles.xml': styles(),
    'xl/theme/theme1.xml': paintThemeXml(
      Buffer.from(readPartBytes(theme, host)).toString('utf8'),
      colors
    )
  };
  return writeZip(
    replaceZipParts(
      base,
      Object.fromEntries(
        Object.entries(replacements).map(([name, xml]) => [name, Buffer.from(xml)])
      )
    ).zip
  );
}
