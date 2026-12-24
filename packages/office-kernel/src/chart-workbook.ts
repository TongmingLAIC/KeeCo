import { utf8Encode } from './bytes.js';
import { OfficeError, type OfficeChartSeries } from './protocol.js';
import { escapeXmlText, NS } from './xml.js';
import { zipFromParts } from './zip.js';

const sheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const contentType = 'application/vnd.openxmlformats-officedocument.spreadsheetml';

export function chartColumnName(column: number): string {
  let letters = '';
  for (let n = column + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
  }
  return letters;
}

export function fitsChartWorkbook(categoryCount: number, seriesCount: number): boolean {
  // One header row and one category column are part of the sheet.
  return categoryCount + 1 <= 1_048_576 && seriesCount + 1 <= 16_384;
}

/** PowerPoint's Edit Data command opens this workbook. Its Sheet1 cell ranges
 * match the formulas in the native chart's category, series and value caches. */
export function chartWorkbook(categories: string[], series: OfficeChartSeries[]): Uint8Array {
  if (!fitsChartWorkbook(categories.length, series.length))
    throw new OfficeError('operationInvalid', '图表数据超出 Excel 工作表的行列范围。');
  const matrix = [
    ['', ...series.map((item) => item.name)],
    ...categories.map((category, index) => [category, ...series.map((item) => item.values[index]!)])
  ];
  const rows = matrix.map((row, index) => {
    const number = index + 1;
    const cells = row.map((value, column) => {
      const ref = chartColumnName(column) + number;
      if (typeof value === 'number') return `<c r="${ref}"><v>${value}</v></c>`;
      return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escapeXmlText(value)}</t></is></c>`;
    });
    return `<row r="${number}">${cells.join('')}</row>`;
  });
  return zipFromParts({
    '[Content_Types].xml': utf8Encode(
      `<Types xmlns="${NS.contentTypes}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${contentType}.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="${contentType}.worksheet+xml"/></Types>`
    ),
    '_rels/.rels': utf8Encode(
      `<Relationships xmlns="${NS.packageRelationships}"><Relationship Id="rId1" Type="${NS.relationships}/officeDocument" Target="xl/workbook.xml"/></Relationships>`
    ),
    'xl/workbook.xml': utf8Encode(
      `<workbook xmlns="${sheet}" xmlns:r="${NS.relationships}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`
    ),
    'xl/_rels/workbook.xml.rels': utf8Encode(
      `<Relationships xmlns="${NS.packageRelationships}"><Relationship Id="rId1" Type="${NS.relationships}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`
    ),
    'xl/worksheets/sheet1.xml': utf8Encode(
      `<worksheet xmlns="${sheet}"><sheetData>${rows.join('')}</sheetData></worksheet>`
    )
  });
}
