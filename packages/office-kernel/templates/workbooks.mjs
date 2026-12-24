/** Shipped workbooks. Each builder takes the content to show: without it, the blank that ships;
 * with it, the filled example the gallery shows. Formulas stay within one sheet and use only
 * the functions the product calculates itself (service/src/xlsx-calculation.ts). */
import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import {
  escapeXmlText as esc,
  paintThemeXml,
  parseZip,
  readPartBytes,
  zipFromParts
} from '../dist/index.js';
import { createNodeHost } from '../dist/node-host.js';

const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const FONT = '微软雅黑';

/** White to fill in, grey for headings and calculated cells, one accent for bars and charts. */
const c = {
  ink: '1F2937',
  muted: '6B7280',
  line: 'E1E5EA',
  head: 'EEF1F5',
  auto: 'F6F8FA',
  accent: '3B7DD8',
  second: '9DBFEE'
};
const MONEY = '#,##0;-#,##0;0';
const RATE = '0.0%';
const CHANGE = '+0.0%;-0.0%;0.0%';
const POINTS = '+0.0"个百分点";-0.0"个百分点";0.0"个百分点"';
const DATE = 'yyyy/m/d';

const letter = (index) => {
  let name = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26))
    name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
};
/** The serial number Excel stores for a date written as 2026-11-30. */
const serial = (day) => Math.round(Date.parse(`${day}T00:00:00Z`) / 86400000) + 25569;

/** Cell formats, numbered in the order they are first used. */
class Styles {
  fonts = [];
  fills = [
    '<fill><patternFill patternType="none"/></fill>',
    '<fill><patternFill patternType="gray125"/></fill>'
  ];
  borders = ['<border><left/><right/><top/><bottom/><diagonal/></border>'];
  formats = new Map();
  xfs = [];
  constructor() {
    this.of({});
  }
  index(list, xml) {
    const found = list.indexOf(xml);
    return found >= 0 ? found : list.push(xml) - 1;
  }
  of({
    size = 10.5,
    bold,
    color = c.ink,
    fill,
    box,
    num,
    align = 'left',
    indent = 0,
    wrap,
    valign = 'center'
  }) {
    const font = this.index(
      this.fonts,
      `<font>${bold ? '<b/>' : ''}<sz val="${size}"/><color rgb="FF${color}"/><name val="${FONT}"/><family val="2"/><charset val="134"/></font>`
    );
    const paint = fill
      ? this.index(
          this.fills,
          `<fill><patternFill patternType="solid"><fgColor rgb="FF${fill}"/><bgColor indexed="64"/></patternFill></fill>`
        )
      : 0;
    const edge = (name) =>
      box?.includes(name[0])
        ? `<${name} style="thin"><color rgb="FF${c.line}"/></${name}>`
        : `<${name}/>`;
    const border = box
      ? this.index(
          this.borders,
          `<border>${['left', 'right', 'top', 'bottom'].map(edge).join('')}<diagonal/></border>`
        )
      : 0;
    if (num && !this.formats.has(num)) this.formats.set(num, 164 + this.formats.size);
    return this.index(
      this.xfs,
      `<xf numFmtId="${num ? this.formats.get(num) : 0}" fontId="${font}" fillId="${paint}" borderId="${border}" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="${align}" vertical="${valign}"${indent ? ` indent="${indent}"` : ''}${wrap ? ' wrapText="1"' : ''}/></xf>`
    );
  }
  xml() {
    const formats = [...this.formats].map(
      ([code, id]) =>
        `<numFmt numFmtId="${id}" formatCode="${esc(code).replaceAll('"', '&quot;')}"/>`
    );
    const list = (name, items) => `<${name} count="${items.length}">${items.join('')}</${name}>`;
    return `<styleSheet xmlns="${MAIN}">${formats.length ? list('numFmts', formats) : ''}${list('fonts', this.fonts)}${list('fills', this.fills)}${list('borders', this.borders)}<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>${list('cellXfs', this.xfs)}<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
  }
}

/** One worksheet: `put` writes cells, `merge` spans them, and the rest is page setup. */
class Sheet {
  rows = new Map();
  heights = new Map();
  merges = [];
  validations = [];
  constructor(styles, name, widths, options = {}) {
    Object.assign(this, { styles, name, widths, options });
  }
  height(row, points) {
    this.heights.set(row, points);
  }
  /** A value starting with "=" is a formula; the workbook calculates it on load. */
  put(column, row, value, style = {}) {
    const attributes = `r="${letter(column)}${row}" s="${this.styles.of(style)}"`;
    const cells = this.rows.get(row) ?? this.rows.set(row, new Map()).get(row);
    cells.set(
      column,
      value === undefined || value === ''
        ? `<c ${attributes}/>`
        : typeof value === 'number'
          ? `<c ${attributes}><v>${value}</v></c>`
          : value.startsWith('=')
            ? `<c ${attributes}><f>${esc(value.slice(1))}</f></c>`
            : `<c ${attributes} t="inlineStr"><is><t xml:space="preserve">${esc(value)}</t></is></c>`
    );
  }
  merge(first, last, row, value, style, lastRow = row) {
    for (let line = row; line <= lastRow; line++)
      for (let column = first; column <= last; column++)
        this.put(column, line, column === first && line === row ? value : '', style);
    this.merges.push(`${letter(first)}${row}:${letter(last)}${lastRow}`);
  }
  /** A drop-down with the allowed values. */
  choose(range, values) {
    this.validations.push(
      `<dataValidation type="list" allowBlank="1" showErrorMessage="1" sqref="${range}"><formula1>"${values.join(',')}"</formula1></dataValidation>`
    );
  }
  xml(drawing) {
    const { freeze, landscape = true, repeat, filter } = this.options;
    const last = letter(this.widths.length - 1);
    const rows = [...this.rows]
      .sort(([a], [b]) => a - b)
      .map(
        ([row, cells]) =>
          `<row r="${row}" ht="${this.heights.get(row) ?? 26}" customHeight="1">${[...cells]
            .sort(([a], [b]) => a - b)
            .map(([, xml]) => xml)
            .join('')}</row>`
      );
    const pane = freeze
      ? `<pane${freeze.columns ? ` xSplit="${freeze.columns}"` : ''} ySplit="${freeze.rows}" topLeftCell="${letter(freeze.columns ?? 0)}${freeze.rows + 1}" activePane="${freeze.columns ? 'bottomRight' : 'bottomLeft'}" state="frozen"/>`
      : '';
    const { validations } = this;
    return `<worksheet xmlns="${MAIN}" xmlns:r="${REL}"><sheetPr><pageSetUpPr fitToPage="1"/></sheetPr><dimension ref="A1:${last}${Math.max(...this.rows.keys())}"/><sheetViews><sheetView showGridLines="0" workbookViewId="0">${pane}</sheetView></sheetViews><sheetFormatPr defaultRowHeight="20"/><cols>${this.widths
      .map(
        (width, index) =>
          `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`
      )
      .join(
        ''
      )}</cols><sheetData>${rows.join('')}</sheetData>${filter ? `<autoFilter ref="${filter}"/>` : ''}${
      this.merges.length
        ? `<mergeCells count="${this.merges.length}">${this.merges.map((ref) => `<mergeCell ref="${ref}"/>`).join('')}</mergeCells>`
        : ''
    }${
      validations.length
        ? `<dataValidations count="${validations.length}">${validations.join('')}</dataValidations>`
        : ''
    }<printOptions horizontalCentered="1"/><pageMargins left="0.5" right="0.5" top="0.6" bottom="0.6" header="0.3" footer="0.3"/><pageSetup paperSize="9" orientation="${landscape ? 'landscape' : 'portrait'}" fitToWidth="1" fitToHeight="${repeat ? 0 : 1}"/><headerFooter><oddFooter>&amp;C第 &amp;P 页\u3000共 &amp;N 页</oddFooter></headerFooter>${drawing ? '<drawing r:id="rId1"/>' : ''}</worksheet>`;
  }
  title(text, columns) {
    this.height(1, 40);
    this.merge(0, columns - 1, 1, text, { size: 16, bold: true });
  }
  /** Column headings, aligned like the cells below them: l, c, r, or i for an indented column. */
  header(row, labels, aligned) {
    this.height(row, 28);
    labels.forEach((label, index) =>
      this.put(index, row, label, {
        bold: true,
        fill: c.head,
        box: 'tb',
        align: { c: 'center', r: 'right' }[aligned[index] ?? aligned.at(-1)] ?? 'left',
        indent: aligned[index] === 'i' ? 1 : 0,
        wrap: true
      })
    );
  }
  note(row, columns, text) {
    this.merge(0, columns - 1, row, text, { size: 9, color: c.muted });
  }
}

/** A native column chart over cells of its own sheet. */
function chartParts({ sheet, categories, series, from, to }) {
  const quoted = `'${sheet}'!`;
  const run = (size) =>
    `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="${size}"><a:solidFill><a:srgbClr val="${c.muted}"/></a:solidFill><a:latin typeface="${FONT}"/><a:ea typeface="${FONT}"/></a:defRPr></a:pPr><a:endParaRPr lang="zh-CN"/></a:p></c:txPr>`;
  const line = (color) =>
    `<c:spPr><a:ln w="9525"><a:solidFill><a:srgbClr val="${color}"/></a:solidFill></a:ln></c:spPr>`;
  const chart = `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${REL}"><c:roundedCorners val="0"/><c:chart><c:autoTitleDeleted val="1"/><c:plotArea><c:layout/><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="0"/>${series
    .map(
      ({ name, values, color }, index) =>
        `<c:ser><c:idx val="${index}"/><c:order val="${index}"/><c:tx><c:strRef><c:f>${quoted}${name.ref}</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>${name.text}</c:v></c:pt></c:strCache></c:strRef></c:tx><c:spPr><a:solidFill><a:srgbClr val="${color}"/></a:solidFill></c:spPr><c:invertIfNegative val="0"/><c:cat><c:strRef><c:f>${quoted}${categories.ref}</c:f><c:strCache><c:ptCount val="${categories.values.length}"/>${categories.values.map((value, at) => `<c:pt idx="${at}"><c:v>${value}</c:v></c:pt>`).join('')}</c:strCache></c:strRef></c:cat><c:val><c:numRef><c:f>${quoted}${values.ref}</c:f><c:numCache><c:formatCode>#,##0</c:formatCode><c:ptCount val="${categories.values.length}"/>${values.values.map((value, at) => (value === undefined ? '' : `<c:pt idx="${at}"><c:v>${value}</c:v></c:pt>`)).join('')}</c:numCache></c:numRef></c:val></c:ser>`
    )
    .join(
      ''
    )}<c:gapWidth val="70"/><c:overlap val="-5"/><c:axId val="111"/><c:axId val="112"/></c:barChart><c:catAx><c:axId val="111"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:numFmt formatCode="General" sourceLinked="0"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="low"/>${line(c.line)}${run(900)}<c:crossAx val="112"/><c:crosses val="autoZero"/></c:catAx><c:valAx><c:axId val="112"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorGridlines>${line(c.line)}</c:majorGridlines><c:numFmt formatCode="#,##0" sourceLinked="0"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:spPr><a:ln><a:noFill/></a:ln></c:spPr>${run(900)}<c:crossAx val="111"/><c:crosses val="autoZero"/></c:valAx></c:plotArea><c:legend><c:legendPos val="t"/><c:overlay val="0"/>${run(1000)}</c:legend><c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/></c:chart></c:chartSpace>`;
  const marker = (name, [column, row]) =>
    `<xdr:${name}><xdr:col>${column}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${row}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:${name}>`;
  const drawing = `<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><xdr:twoCellAnchor>${marker('from', from)}${marker('to', to)}<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="2" name="趋势图"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="${REL}" r:id="rId1"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor></xdr:wsDr>`;
  return { chart, drawing };
}

function workbook(styles, sheets, { charts = {} } = {}) {
  const host = createNodeHost();
  const base = parseZip(readFileSync(new URL('../themes/plain.xlsx', import.meta.url)));
  const theme = base.entries.find((entry) => entry.name === 'xl/theme/theme1.xml');
  const types = [
    ['xl/workbook.xml', 'spreadsheetml.sheet.main'],
    ['xl/styles.xml', 'spreadsheetml.styles'],
    ['xl/theme/theme1.xml', 'theme']
  ];
  const parts = {};
  sheets.forEach((sheet, index) => {
    const name = `sheet${index + 1}.xml`;
    const chart = charts[sheet.name];
    types.push([`xl/worksheets/${name}`, 'spreadsheetml.worksheet']);
    parts[`xl/worksheets/${name}`] = sheet.xml(chart);
    if (!chart) return;
    const { chart: chartXml, drawing } = chartParts({ sheet: sheet.name, ...chart });
    types.push(
      ['xl/charts/chart1.xml', 'drawingml.chart'],
      ['xl/drawings/drawing1.xml', 'drawing']
    );
    parts['xl/charts/chart1.xml'] = chartXml;
    parts['xl/drawings/drawing1.xml'] = drawing;
    const link = (type, target) =>
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/${type}" Target="${target}"/></Relationships>`;
    parts[`xl/worksheets/_rels/${name}.rels`] = link('drawing', '../drawings/drawing1.xml');
    parts['xl/drawings/_rels/drawing1.xml.rels'] = link('chart', '../charts/chart1.xml');
  });
  const defined = [
    ...sheets.flatMap((sheet, index) => [
      ...(sheet.options.filter
        ? [
            `<definedName name="_xlnm._FilterDatabase" localSheetId="${index}" hidden="1">'${sheet.name}'!${sheet.options.filter.replace(/([A-Z]+)(\d+)/g, '$$$1$$$2')}</definedName>`
          ]
        : []),
      ...(sheet.options.repeat
        ? [
            `<definedName name="_xlnm.Print_Titles" localSheetId="${index}">'${sheet.name}'!${sheet.options.repeat.replace(/(\d+)/g, '$$$1')}</definedName>`
          ]
        : [])
    ])
  ];
  parts['xl/workbook.xml'] =
    `<workbook xmlns="${MAIN}" xmlns:r="${REL}"><sheets>${sheets.map((sheet, index) => `<sheet name="${sheet.name}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join('')}</sheets>${defined.length ? `<definedNames>${defined.join('')}</definedNames>` : ''}<calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>`;
  parts['xl/styles.xml'] = styles.xml();
  parts['xl/theme/theme1.xml'] = paintThemeXml(
    Buffer.from(readPartBytes(theme, host)).toString('utf8'),
    { ink: c.ink, paper: 'FFFFFF', accent: c.accent }
  ).replace(/^<\?xml[^>]*\?>/, '');
  parts['xl/_rels/workbook.xml.rels'] =
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${[
      ...sheets.map((_sheet, index) => ['worksheet', `worksheets/sheet${index + 1}.xml`]),
      ['styles', 'styles.xml'],
      ['theme', 'theme/theme1.xml']
    ]
      .map(
        ([type, target], index) =>
          `<Relationship Id="rId${index + 1}" Type="${REL}/${type}" Target="${target}"/>`
      )
      .join('')}</Relationships>`;
  parts['_rels/.rels'] =
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
  parts['[Content_Types].xml'] =
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${types
      .map(
        ([name, type]) =>
          `<Override PartName="/${name}" ContentType="application/vnd.openxmlformats-officedocument.${type}+xml"/>`
      )
      .join('')}</Types>`;
  return zipFromParts(
    Object.fromEntries(
      Object.entries(parts).map(([name, xml]) => [name, new Uint8Array(Buffer.from(XML + xml))])
    )
  );
}

const OPERATING = [
  ['营业收入', 'sum', 3],
  ['产品销售收入'],
  ['服务收入'],
  ['其他收入'],
  ['营业成本', 'sum', 3],
  ['材料及商品成本'],
  ['直接人工'],
  ['其他成本'],
  ['毛利', 'less', 4, 8],
  ['毛利率', 'rate', 12],
  ['期间费用', 'sum', 7],
  ['人员工资'],
  ['房租及物业'],
  ['市场推广'],
  ['差旅及交通'],
  ['办公及通信'],
  ['折旧摊销'],
  ['其他费用'],
  ['经营利润', 'less', 12, 14],
  ['经营利润率', 'rate', 22]
];

/** 月度经营分析表: this month against budget, last month and last year, then the year by month. */
function monthlyOperating(sample = {}) {
  const styles = new Styles();
  const month = new Sheet(styles, '月度经营', [22, 14, 14, 15.5, 14, 14, 13, 14, 15.5, 38], {
    freeze: { columns: 1, rows: 3 }
  });
  month.title('月度经营分析表', 10);
  month.merge(0, 9, 2, sample.info ?? '编制单位：[单位名称]　　统计月份：[年月]　　金额单位：元', {
    color: c.muted
  });
  month.header(
    3,
    [
      '项目',
      '本月实际',
      '本月预算',
      '预算完成率',
      '上月实际',
      '环比增减额',
      '环比',
      '上年同期',
      '同比',
      '差异说明'
    ],
    'lrrrrrrrri'
  );
  const filled = (column, row, against) => `COUNT(${column}${row},${against}${row})=2`;
  OPERATING.forEach(([label, kind, a, b], index) => {
    const row = index + 4;
    const total = Boolean(kind);
    const base = { box: 'b', bold: total, ...(total ? { fill: c.head } : {}) };
    const auto = { ...base, fill: total ? c.head : c.auto, align: 'right' };
    month.put(0, row, label, { ...base, indent: total ? 0 : 1 });
    const values = sample.rows?.[label] ?? [];
    ['B', 'C', 'E', 'H'].forEach((column, at) => {
      const formula =
        kind === 'sum'
          ? `=IF(COUNT(${column}${row + 1}:${column}${row + a})=0,"",SUM(${column}${row + 1}:${column}${row + a}))`
          : kind === 'less'
            ? `=IF(COUNT(${column}${a},${column}${b})=2,${column}${a}-${column}${b},"")`
            : kind === 'rate'
              ? `=IF(COUNT(${column}4,${column}${a})<2,"",IF(${column}4=0,"",${column}${a}/${column}4))`
              : values[at];
      month.put('ABCDEFGHIJ'.indexOf(column), row, formula, {
        ...(kind ? auto : { ...base, align: 'right' }),
        num: kind === 'rate' ? RATE : MONEY
      });
    });
    if (kind === 'rate') {
      const points = (against) =>
        `=IF(${filled('B', row, against)},ROUND((B${row}-${against}${row})*100,1),"")`;
      month.put(3, row, points('C'), { ...auto, num: POINTS });
      month.merge(5, 6, row, points('E'), { ...auto, num: POINTS });
      month.put(8, row, points('H'), { ...auto, num: POINTS });
    } else {
      const share = (against, minus = '') =>
        `=IF(${filled('B', row, against)},IF(${against}${row}=0,"",B${row}/${against}${row}${minus}),"")`;
      month.put(3, row, share('C'), { ...auto, num: RATE });
      month.put(5, row, `=IF(${filled('B', row, 'E')},B${row}-E${row},"")`, {
        ...auto,
        num: MONEY
      });
      month.put(6, row, share('E', '-1'), { ...auto, num: CHANGE });
      month.put(8, row, share('H', '-1'), { ...auto, num: CHANGE });
    }
    month.put(9, row, sample.notes?.[label], { ...base, bold: false, indent: 1, wrap: true });
    month.height(row, 23);
  });
  month.note(24, 10, '白色单元格由人工填写，灰色单元格由公式计算；各项支出填写正数。');

  const year = new Sheet(styles, '全年趋势', [18, ...Array.from({ length: 12 }, () => 12.5), 15], {
    freeze: { columns: 1, rows: 3 }
  });
  year.title('全年经营趋势', 14);
  year.merge(0, 13, 2, sample.yearInfo ?? '统计年度：[年份]　　金额单位：元', { color: c.muted });
  const months = Array.from({ length: 12 }, (_, index) => `${index + 1}月`);
  year.header(3, ['项目', ...months, '全年累计'], 'lr');
  const given = { box: 'b', align: 'right', num: MONEY };
  const auto = { ...given, fill: c.auto };
  ['营业收入', '营业成本', '期间费用'].forEach((label, index) => {
    const row = index + 4;
    year.put(0, row, label, { box: 'b' });
    months.forEach((_month, at) => year.put(at + 1, row, sample.year?.[label]?.[at], given));
    year.put(13, row, `=IF(COUNT(B${row}:M${row})=0,"",SUM(B${row}:M${row}))`, auto);
  });
  [
    ['毛利', (x) => `=IF(COUNT(${x}4:${x}5)=2,${x}4-${x}5,"")`, MONEY],
    ['经营利润', (x) => `=IF(COUNT(${x}4:${x}6)=3,${x}4-${x}5-${x}6,"")`, MONEY],
    ['经营利润率', (x) => `=IF(COUNT(${x}4,${x}8)<2,"",IF(${x}4=0,"",${x}8/${x}4))`, RATE]
  ].forEach(([label, formula, num], index) => {
    const row = index + 7;
    const strong = { bold: true, fill: c.head };
    year.put(0, row, label, { box: 'b', ...strong });
    for (let at = 1; at <= 13; at++)
      year.put(at, row, formula(letter(at)), { ...auto, ...strong, num });
  });
  year.note(10, 14, '营业收入、营业成本和期间费用按月填写，其余各行及图表自动更新。');
  const profit = months.map((_month, at) => {
    const [income, cost, expense] = ['营业收入', '营业成本', '期间费用'].map(
      (label) => sample.year?.[label]?.[at]
    );
    return income === undefined ? undefined : income - cost - expense;
  });
  return workbook(styles, [month, year], {
    charts: {
      全年趋势: {
        categories: { ref: '$B$3:$M$3', values: months },
        series: [
          {
            name: { ref: '$A$4', text: '营业收入' },
            values: {
              ref: '$B$4:$M$4',
              values: months.map((_m, at) => sample.year?.营业收入?.[at])
            },
            color: c.accent
          },
          {
            name: { ref: '$A$8', text: '经营利润' },
            values: { ref: '$B$8:$M$8', values: profit },
            color: c.second
          }
        ],
        from: [0, 11],
        to: [14, 26]
      }
    }
  });
}

/** 项目进度计划表: the dates draw the bars, one column a week. */
function projectSchedule(sample = {}) {
  const WEEKS = 16;
  const TASKS = 24;
  const styles = new Styles();
  const sheet = new Sheet(
    styles,
    '进度计划',
    [7, 34, 11, 12.5, 12.5, 9, 10, 11, ...Array.from({ length: WEEKS }, () => 5.6)],
    { freeze: { columns: 2, rows: 4 }, repeat: '3:4' }
  );
  // The editor shows a merge only when it has loaded all its columns, so the title stops short.
  sheet.title('项目进度计划表', 8);
  const label = { color: c.muted };
  sheet.merge(0, 3, 2, `项目名称：${sample.project ?? '[项目名称]'}`, label);
  sheet.merge(4, 5, 2, `负责人：${sample.owner ?? '[姓名]'}`, label);
  sheet.merge(6, 7, 2, '计划开始日期：', { ...label, align: 'right' });
  sheet.merge(8, 10, 2, sample.start ? serial(sample.start) : '', { num: DATE, box: 'b' });
  const heads = [
    '编号',
    '任务名称',
    '负责人',
    '开始日期',
    '完成日期',
    '工期（天）',
    '完成比例',
    '状态'
  ];
  sheet.header(
    3,
    [...heads, ...Array.from({ length: WEEKS }, (_, week) => `${week + 1}周`)],
    'clc'
  );
  sheet.header(
    4,
    heads.map(() => ''),
    'c'
  );
  heads.forEach((_head, column) => sheet.merges.push(`${letter(column)}3:${letter(column)}4`));
  sheet.height(3, 22);
  sheet.height(4, 20);
  for (let week = 0; week < WEEKS; week++)
    sheet.put(8 + week, 4, `=IF(COUNT($I$2)=0,"",$I$2+${week * 7})`, {
      size: 8,
      color: c.muted,
      fill: c.head,
      box: 'b',
      align: 'center',
      num: 'm/d'
    });
  const tasks =
    sample.tasks ??
    ['项目启动', '方案设计', '组织实施', '测试与试运行', '验收移交'].flatMap((name, index) => [
      [`${index + 1}`, name],
      [`${index + 1}.1`, '[工作任务]'],
      [`${index + 1}.2`, '[工作任务]']
    ]);
  for (let index = 0; index < TASKS; index++) {
    const row = index + 5;
    const task = tasks[index] ?? [];
    const stage = task[0] !== undefined && !String(task[0]).includes('.');
    const base = { box: 'b', bold: stage };
    const [code, name, owner, start, end, done, state] = task;
    sheet.height(row, 23);
    sheet.put(0, row, code === undefined ? '' : String(code), { ...base, align: 'center' });
    sheet.put(1, row, name, { ...base, indent: stage || !code ? 0 : 1 });
    sheet.put(2, row, owner, { ...base, align: 'center' });
    sheet.put(3, row, start && serial(start), { ...base, align: 'center', num: DATE });
    sheet.put(4, row, end && serial(end), { ...base, align: 'center', num: DATE });
    sheet.put(5, row, `=IF(COUNT(D${row}:E${row})=2,E${row}-D${row}+1,"")`, {
      ...base,
      fill: c.auto,
      align: 'center'
    });
    sheet.put(6, row, done, { ...base, align: 'center', num: '0%' });
    sheet.put(7, row, state, { ...base, align: 'center' });
    for (let week = 0; week < WEEKS; week++) {
      const at = letter(8 + week);
      sheet.put(
        8 + week,
        row,
        `=IF(COUNT($D${row}:$E${row},${at}$4)<3,"",IF(AND($D${row}<=${at}$4+6,$E${row}>=${at}$4),"███",""))`,
        { color: stage ? c.accent : c.second, box: 'b', align: 'center' }
      );
    }
  }
  const end = TASKS + 4;
  sheet.choose(`H5:H${end}`, ['未开始', '进行中', '已完成', '已延期']);
  sheet.note(
    end + 1,
    8,
    '填写计划开始日期、各任务的开始和完成日期后，工期与右侧进度条自动生成；每格代表一周。'
  );
  return workbook(styles, [sheet]);
}

/** 工作任务台账: a filterable register with its totals on top. */
function taskLedger(sample = {}) {
  const ROWS = 60;
  const first = 5;
  const end = first + ROWS - 1;
  const styles = new Styles();
  const heads = [
    '序号',
    '工作任务',
    '任务来源',
    '责任部门',
    '责任人',
    '优先级',
    '下达日期',
    '要求完成',
    '实际完成',
    '状态',
    '进展说明'
  ];
  const sheet = new Sheet(styles, '任务台账', [7, 36, 16, 14, 11, 9, 12, 12, 12, 11, 42], {
    freeze: { columns: 2, rows: 4 },
    repeat: '4:4',
    filter: `A4:${letter(heads.length - 1)}${end}`
  });
  sheet.title('工作任务台账', 4);
  sheet.merge(0, 3, 2, sample.info ?? '管理部门：[部门名称]　　更新日期：[日期]', {
    color: c.muted
  });
  const states = `J${first}:J${end}`;
  const count = (state) => `=COUNTIF(${states},"${state}")`;
  [
    ['任务总数', `=COUNTA(B${first}:B${end})`],
    ['已完成', count('已完成')],
    ['进行中', count('进行中')],
    ['未开始', count('未开始')],
    ['已延期', count('已延期')],
    ['完成率', '=IF(E2=0,"",F2/E2)', '0%']
  ].forEach(([label, formula, num], index) => {
    sheet.put(4 + index, 1, label, { size: 9, color: c.muted, align: 'center', valign: 'bottom' });
    sheet.put(4 + index, 2, formula, { size: 14, bold: true, align: 'center', num });
  });
  sheet.height(2, 30);
  sheet.height(3, 8);
  sheet.put(0, 3, '');
  sheet.header(4, heads, 'cllcccccccl');
  for (let index = 0; index < ROWS; index++) {
    const row = first + index;
    const task = sample.tasks?.[index] ?? [];
    sheet.put(0, row, index + 1, { box: 'b', align: 'center', color: c.muted });
    heads.slice(1).forEach((head, at) => {
      const date = ['下达日期', '要求完成', '实际完成'].includes(head);
      const text = ['工作任务', '任务来源', '进展说明'].includes(head);
      sheet.put(at + 1, row, date && task[at] ? serial(task[at]) : task[at], {
        box: 'b',
        align: text ? 'left' : 'center',
        ...(date ? { num: DATE } : {}),
        ...(text ? { wrap: true } : {})
      });
    });
  }
  sheet.choose(`F${first}:F${end}`, ['高', '中', '低']);
  sheet.choose(states, ['未开始', '进行中', '已完成', '已延期']);
  return workbook(styles, [sheet]);
}

/** 费用报销单: prints on one portrait page with the signatures at the foot. */
function expenseClaim(sample = {}) {
  const ROWS = 12;
  const styles = new Styles();
  // Each cell rules its right and bottom only, so neighbours share one line.
  const box = 'rb';
  const edge = { box: 'lrb' };
  const sheet = new Sheet(styles, '费用报销单', [7, 13, 14, 38, 13, 15, 20], {
    landscape: false
  });
  sheet.height(1, 44);
  sheet.merge(0, 6, 1, '费用报销单', {
    size: 18,
    bold: true,
    align: 'center',
    box: 'b'
  });
  const name = { box, fill: c.head, align: 'center' };
  const value = { box };
  [
    ['报销部门', sample.department ?? '[部门名称]', '报销人', sample.person ?? '[姓名]'],
    [
      '报销日期',
      sample.date ? serial(sample.date) : '[日期]',
      '收款账户',
      sample.account ?? '[开户行、账号]'
    ],
    ['报销事由', sample.reason ?? '[出差、采购或业务事项]']
  ].forEach(([a, b, x, y], index) => {
    const row = index + 2;
    sheet.merge(0, 1, row, a, { ...name, ...edge });
    if (x === undefined) return sheet.merge(2, 6, row, b, value);
    sheet.merge(2, 3, row, b, { ...value, ...(typeof b === 'number' ? { num: DATE } : {}) });
    sheet.put(4, row, x, name);
    sheet.merge(5, 6, row, y, value);
  });
  ['序号', '发生日期', '费用类别', '费用说明', '单据张数', '金额（元）', '备注'].forEach(
    (head, column) => sheet.put(column, 5, head, { ...name, ...(column ? {} : edge), bold: true })
  );
  const end = 5 + ROWS;
  for (let index = 0; index < ROWS; index++) {
    const row = 6 + index;
    const item = sample.items?.[index] ?? [];
    sheet.put(0, row, index + 1, { ...edge, align: 'center', color: c.muted });
    sheet.put(1, row, item[0] && serial(item[0]), { box, align: 'center', num: DATE });
    sheet.put(2, row, item[1], { box, align: 'center' });
    sheet.put(3, row, item[2], { box, wrap: true });
    sheet.put(4, row, item[3], { box, align: 'center' });
    sheet.put(5, row, item[4], { box, align: 'right', num: '#,##0.00' });
    sheet.put(6, row, item[5], { box, wrap: true });
  }
  const sum = (column) =>
    `=IF(COUNT(${column}6:${column}${end})=0,"",SUM(${column}6:${column}${end}))`;
  const total = { box, bold: true, fill: c.head };
  sheet.merge(0, 3, end + 1, '合计', { ...total, ...edge, align: 'center' });
  sheet.put(4, end + 1, sum('E'), { ...total, align: 'center' });
  sheet.put(5, end + 1, sum('F'), { ...total, align: 'right', num: '#,##0.00' });
  sheet.put(6, end + 1, '', total);
  sheet.merge(0, 1, end + 2, '金额大写', { ...name, ...edge });
  sheet.merge(2, 6, end + 2, sample.words ?? '[人民币大写金额]', value);
  sheet.merge(0, 1, end + 3, '已借款金额', { ...name, ...edge });
  sheet.merge(2, 3, end + 3, sample.advance, { box, num: '#,##0.00', align: 'left' });
  sheet.put(4, end + 3, '应付金额', name);
  sheet.merge(
    5,
    6,
    end + 3,
    `=IF(COUNT(F${end + 1})=0,"",F${end + 1}-IF(COUNT(C${end + 3})=0,0,C${end + 3}))`,
    {
      box,
      bold: true,
      fill: c.auto,
      align: 'right',
      num: '#,##0.00'
    }
  );
  ['报销人', '部门负责人', '财务审核', '批准人'].forEach((role, index) => {
    const row = end + 4 + Math.floor(index / 2);
    const signed = sample.signs?.[index];
    sheet.height(row, 40);
    if (index % 2) {
      sheet.put(4, row, role, name);
      sheet.merge(5, 6, row, signed, value);
    } else {
      sheet.merge(0, 1, row, role, { ...name, ...edge });
      sheet.merge(2, 3, row, signed, value);
    }
  });
  for (let row = 2; row < end + 4; row++) sheet.height(row, 29);
  sheet.note(end + 6, 7, '应付金额为合计金额减去已借款金额；结果为负数时，由报销人退回差额。');
  sheet.choose(`C6:C${end}`, [
    '交通费',
    '住宿费',
    '伙食补助',
    '业务招待',
    '办公用品',
    '通信费',
    '其他'
  ]);
  return workbook(styles, [sheet]);
}

export const WORKBOOKS = {
  summary: monthlyOperating,
  'project-schedule': projectSchedule,
  'task-ledger': taskLedger,
  'expense-claim': expenseClaim
};
