/** Shipped Word assets. Uses the same OPC writer as the Office kernel. */
import { zipFromParts } from '../dist/index.js';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const enc = new TextEncoder();
const esc = (s) =>
  String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
const mm = (n) => Math.round((n * 1440) / 25.4);
const fonts = (name) =>
  `<w:rFonts w:ascii="${name}" w:hAnsi="${name}" w:eastAsia="${name}" w:cs="${name}" w:hint="eastAsia"/>`;
const run = (text, props = '') =>
  `<w:r>${props ? `<w:rPr>${props}</w:rPr>` : ''}${String(text)
    .split('\n')
    .map((line) => `<w:t xml:space="preserve">${esc(line)}</w:t>`)
    .join('<w:br/>')}</w:r>`;
const p = (style, text, props = '') =>
  `<w:p><w:pPr><w:pStyle w:val="${style}"/>${props}</w:pPr>${run(text)}</w:p>`;
const blank = (height) =>
  p('Spacer', '', `<w:spacing w:before="0" w:after="0" w:line="${height}" w:lineRule="exact"/>`);
const style = (id, name, font, size, para = '', extra = '') =>
  `<w:style w:type="paragraph" w:styleId="${id}"${id === 'Normal' ? ' w:default="1"' : ''}><w:name w:val="${name}"/>${id === 'Normal' ? '' : '<w:basedOn w:val="Normal"/>'}<w:pPr>${para}</w:pPr><w:rPr>${fonts(font)}<w:sz w:val="${size * 2}"/><w:szCs w:val="${size * 2}"/>${extra}</w:rPr></w:style>`;
const noIndent = '<w:ind w:left="0" w:right="0" w:firstLine="0"/>';
const spacing = (line, before = 0, after = 0) =>
  `<w:spacing w:before="${before}" w:after="${after}" w:line="${line}" w:lineRule="exact"/>`;
const border = (edge, color, size = 8, space = 0) =>
  `<w:${edge} w:val="single" w:sz="${size}" w:space="${space}" w:color="${color}"/>`;

function numbering() {
  return `<w:numbering xmlns:w="${W}"><w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="multilevel"/>${['%1、', '（%2）', '%3.', '（%4）'].map((text, level) => `<w:lvl w:ilvl="${level}"><w:start w:val="1"/><w:numFmt w:val="${level < 2 ? 'chineseCounting' : 'decimal'}"/><w:lvlText w:val="${text}"/><w:suff w:val="nothing"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="0" w:firstLine="640"/></w:pPr><w:rPr>${fonts(['黑体', '楷体', '仿宋', '仿宋'][level])}<w:sz w:val="32"/></w:rPr></w:lvl>`).join('')}</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`;
}

function officialStyles() {
  const heading = '<w:keepNext/><w:keepLines/>';
  return (
    `<w:styles xmlns:w="${W}"><w:docDefaults><w:rPrDefault><w:rPr>${fonts('仿宋')}<w:sz w:val="32"/><w:color w:val="000000"/></w:rPr></w:rPrDefault></w:docDefaults>` +
    style(
      'Normal',
      '正文',
      '仿宋',
      16,
      spacing(580) + '<w:ind w:firstLine="640"/><w:jc w:val="both"/><w:widowControl w:val="0"/>'
    ) +
    style('Spacer', '留白', '仿宋', 1, noIndent) +
    style(
      'Letterhead',
      '发文机关标志',
      '方正小标宋简体',
      32,
      noIndent + spacing(760) + '<w:jc w:val="center"/>' + heading,
      '<w:color w:val="FF0000"/>'
    ) +
    style(
      'DocumentNumber',
      '发文字号',
      '仿宋',
      16,
      noIndent +
        spacing(580, 1160) +
        '<w:jc w:val="center"/><w:pBdr>' +
        border('bottom', 'FF0000', 8, 11) +
        '</w:pBdr>' +
        heading
    ) +
    style(
      'Title',
      '公文标题',
      '方正小标宋简体',
      22,
      noIndent + spacing(640, 1160) + '<w:jc w:val="center"/>' + heading
    ) +
    style('Recipient', '主送机关', '仿宋', 16, noIndent + spacing(580, 580) + heading) +
    style('Heading1', '一级标题', '黑体', 16, heading) +
    style('Heading2', '二级标题', '楷体', 16, heading) +
    style('Heading3', '三级标题', '仿宋', 16, heading) +
    [0, 1, 2, 3]
      .map((level) =>
        style(
          `List${level + 1}`,
          `${level + 1}级序号`,
          ['黑体', '楷体', '仿宋', '仿宋'][level],
          16,
          heading + `<w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="1"/></w:numPr>`
        )
      )
      .join('') +
    style(
      'Signature',
      '发文机关署名',
      '仿宋',
      16,
      noIndent + '<w:ind w:right="1280"/><w:jc w:val="right"/>' + spacing(580, 580) + heading
    ) +
    style(
      'Date',
      '成文日期',
      '仿宋',
      16,
      noIndent + '<w:ind w:right="1280"/><w:jc w:val="right"/>'
    ) +
    style(
      'Attachment',
      '附件说明',
      '仿宋',
      16,
      spacing(580, 580) + '<w:ind w:left="1600" w:hanging="960"/>'
    ) +
    style(
      'Imprint',
      '版记',
      '仿宋',
      14,
      noIndent + spacing(440) + '<w:ind w:left="280" w:right="280"/>'
    ) +
    style('PageNumber', '页码', '宋体', 14, noIndent + spacing(280)) +
    '</w:styles>'
  );
}

function footer(even, official) {
  const rp = fonts(official ? '宋体' : 'Arial') + `<w:sz w:val="${official ? 28 : 20}"/>`;
  return `<w:ftr xmlns:w="${W}"><w:p><w:pPr><w:pStyle w:val="PageNumber"/><w:jc w:val="${even ? 'left' : 'right'}"/><w:ind w:left="280" w:right="280"/>${spacing(280)}</w:pPr>${run(official ? '— ' : '', rp)}<w:r><w:rPr>${rp}</w:rPr><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${run(even ? '2' : '1', rp)}<w:r><w:fldChar w:fldCharType="end"/></w:r>${run(official ? ' —' : '', rp)}</w:p></w:ftr>`;
}

function pack(body, styles, official, listNumbering = numbering(), brandHeaders = false) {
  const parts = {
    'word/document.xml': `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>${body}<w:sectPr>${brandHeaders ? '<w:headerReference w:type="default" r:id="rIdHeader"/><w:headerReference w:type="even" r:id="rIdEvenHeader"/>' : ''}<w:footerReference w:type="default" r:id="rIdFooter"/><w:footerReference w:type="even" r:id="rIdEven"/><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="${mm(official ? 37 : 24)}" w:right="${mm(official ? 26 : 23)}" w:bottom="${mm(official ? 35 : 22)}" w:left="${mm(official ? 28 : 23)}" w:header="${brandHeaders ? mm(6) : 0}" w:footer="${mm(official ? 25.5 : 12)}" w:gutter="0"/>${official ? '<w:docGrid w:type="linesAndChars" w:linePitch="580" w:charSpace="0"/>' : ''}</w:sectPr></w:body></w:document>`,
    'word/styles.xml': styles,
    'word/numbering.xml': listNumbering,
    'word/settings.xml': `<w:settings xmlns:w="${W}"><w:evenAndOddHeaders/><w:defaultTabStop w:val="640"/><w:updateFields w:val="true"/></w:settings>`,
    'word/footer1.xml': footer(false, official),
    'word/footer2.xml': footer(true, official)
  };
  const types = {
    document: 'document.main',
    styles: 'styles',
    numbering: 'numbering',
    settings: 'settings',
    footer1: 'footer',
    footer2: 'footer'
  };
  if (brandHeaders) {
    for (const name of ['header1', 'header3']) {
      parts[`word/${name}.xml`] =
        `<w:hdr xmlns:w="${W}"><w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/></w:pPr></w:p></w:hdr>`;
      types[name] = 'header';
    }
  }
  parts['[Content_Types].xml'] =
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${Object.entries(
      types
    )
      .map(
        ([name, type]) =>
          `<Override PartName="/word/${name}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${type}+xml"/>`
      )
      .join('')}</Types>`;
  parts['_rels/.rels'] =
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`;
  parts['word/_rels/document.xml.rels'] =
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${[
      ['Styles', 'styles', 'styles'],
      ['Numbering', 'numbering', 'numbering'],
      ['Settings', 'settings', 'settings'],
      ['Footer', 'footer', 'footer1'],
      ['Even', 'footer', 'footer2'],
      ...(brandHeaders
        ? [
            ['Header', 'header', 'header1'],
            ['EvenHeader', 'header', 'header3']
          ]
        : [])
    ]
      .map(
        ([id, type, target]) =>
          `<Relationship Id="rId${id}" Type="${R}/${type}" Target="${target}.xml"/>`
      )
      .join('')}</Relationships>`;
  return zipFromParts(
    Object.fromEntries(
      Object.entries(parts).map(([name, value]) => [name, enc.encode(XML + value)])
    )
  );
}

/** Floating last-page imprint; its bottom is anchored to the text area's bottom. */
function imprint() {
  return `<w:tbl><w:tblPr><w:tblpPr w:leftFromText="0" w:rightFromText="0" w:topFromText="160" w:bottomFromText="0" w:vertAnchor="margin" w:horzAnchor="margin" w:tblpX="0" w:tblpYSpec="bottom"/><w:tblW w:w="8844" w:type="dxa"/><w:tblBorders>${border('top', '000000', 8)}${border('bottom', '000000', 8)}</w:tblBorders><w:tblCellMar><w:left w:w="0" w:type="dxa"/><w:right w:w="0" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid><w:gridCol w:w="4422"/><w:gridCol w:w="4422"/></w:tblGrid><w:tr><w:tc><w:tcPr><w:tcW w:w="8844" w:type="dxa"/><w:gridSpan w:val="2"/></w:tcPr>${p('Imprint', '抄送：[抄送机关]。')}</w:tc></w:tr><w:tr><w:tc><w:tcPr><w:tcW w:w="4422" w:type="dxa"/><w:tcBorders>${border('top', '000000', 6)}</w:tcBorders></w:tcPr>${p('Imprint', '[印发机关]')}</w:tc><w:tc><w:tcPr><w:tcW w:w="4422" w:type="dxa"/><w:tcBorders>${border('top', '000000', 6)}</w:tcBorders></w:tcPr>${p('Imprint', '[年]年[月]月[日]日印发', '<w:jc w:val="right"/>')}</w:tc></w:tr></w:tbl>${blank(20)}`;
}

export function officialDocument(kind) {
  const specs = {
    notice: {
      title: '关于报送[材料名称]的通知',
      intro: '为做好[工作名称]，请各单位报送[统计时段]的有关材料。具体安排如下。',
      sections: [
        [
          '报送内容',
          '请逐项核对[清单名称]，列明已完成事项、尚未办结事项及责任人。数据统计截至[日期]。'
        ],
        [
          '报送时间和方式',
          '请于[日期、时间]前将[材料及文件格式]交至[接收部门或系统入口]，并注明单位名称和联系人。'
        ],
        [
          '材料核对',
          '[牵头部门]负责汇总。需补正材料的，请联系[联系人及电话]，并在原清单中标记修订处。'
        ]
      ],
      close: ''
    },
    request: {
      title: '关于申请[项目名称]经费的请示',
      intro: '为完成[任务名称]，我单位拟安排[具体工作]。现就所需经费请示如下。',
      sections: [
        ['支出缘由', '[触发事项]已影响[服务对象或工作进度]。按[工作安排]，最迟须于[日期]前完成。'],
        ['费用测算', '依据[测算记录]，按[单价]元、[数量]计，预计支出[总金额]元。'],
        ['请示事项', '请批准从[经费来源]列支上述费用，支出上限为[申请金额]元，限用于[用途]。']
      ],
      close: '妥否，请批示。'
    },
    report: {
      title: '关于[工作名称]办理进展的报告',
      intro: '按照[工作安排]，我单位对[事项范围]逐一核对。现将截至[统计日期]的办理情况报告如下。',
      sections: [
        [
          '办理情况',
          '本期登记[总数]件，其中已办结[办结数]件、办理中[在办数]件。数据取自[台账名称及版本]。'
        ],
        [
          '未结事项',
          '尚未办结的[事项名称]主要涉及[单位或对象]。目前已完成[进展]，仍待[所缺材料或条件]。'
        ],
        [
          '后续安排',
          '[责任单位]将于[期限]前完成[具体处理]，由[复核单位]核验结果，并于[日期]报送更新后的台账。'
        ]
      ],
      close: '特此报告。'
    }
  };
  const spec = specs[kind];
  let number = p('DocumentNumber', '[机关代字]〔[年份]〕[序号]号');
  if (kind !== 'notice')
    number = `<w:p><w:pPr><w:pStyle w:val="DocumentNumber"/><w:jc w:val="left"/><w:ind w:left="320" w:right="320"/><w:tabs><w:tab w:val="right" w:pos="8204"/></w:tabs></w:pPr>${run('[机关代字]〔[年份]〕[序号]号')}<w:r><w:tab/></w:r>${run('签发人：')}${run('[姓名]', fonts('楷体'))}</w:p>`;
  const body =
    blank(mm(35)) +
    p('Letterhead', '[发文机关]文件') +
    number +
    p('Title', spec.title) +
    p('Recipient', '[主送机关]：') +
    p('Normal', spec.intro) +
    spec.sections
      .map(
        ([title, text], index) =>
          p('List1', title) +
          p('Normal', text, index === spec.sections.length - 1 ? '<w:keepNext/><w:keepLines/>' : '')
      )
      .join('') +
    (spec.close ? p('Normal', spec.close, '<w:keepNext/>') : '') +
    p('Signature', '[发文机关署名]') +
    p('Date', '[成文日期]') +
    imprint();
  return pack(body, officialStyles(), true);
}

function reportStyles() {
  return (
    `<w:styles xmlns:w="${W}">` +
    style(
      'Normal',
      '正文',
      '宋体',
      12,
      spacing(440, 0, 160) + '<w:jc w:val="both"/>',
      '<w:color w:val="243449"/>'
    ) +
    style('Spacer', '留白', '宋体', 1) +
    style(
      'Title',
      '报告标题',
      '黑体',
      30,
      spacing(900, 0, 360) + '<w:jc w:val="left"/><w:keepNext/>',
      '<w:color w:val="193C48"/>'
    ) +
    style('Subtitle', '报告信息', '宋体', 13, spacing(480, 0, 220)) +
    style(
      'Heading1',
      '章节标题',
      '黑体',
      21,
      spacing(620, 0, 300) + '<w:keepNext/>',
      '<w:color w:val="193C48"/>'
    ) +
    style(
      'Heading2',
      '小节标题',
      '黑体',
      14,
      spacing(460, 220, 160) + '<w:keepNext/>',
      '<w:color w:val="855032"/>'
    ) +
    style(
      'Caption',
      '来源与口径',
      '宋体',
      10,
      spacing(320, 120, 160),
      '<w:color w:val="52677C"/>'
    ) +
    style('TableText', '表格正文', '宋体', 11, spacing(340, 100, 100)) +
    style('PageNumber', '页码', 'Arial', 10, spacing(280)) +
    '</w:styles>'
  );
}

function table(rows, widths, header = true) {
  return `<w:tbl><w:tblPr><w:tblW w:w="9298" w:type="dxa"/><w:tblLayout w:type="fixed"/><w:tblBorders>${border('bottom', 'CED5DC', 4)}${border('insideH', 'CED5DC', 4)}</w:tblBorders><w:tblCellMar><w:top w:w="100" w:type="dxa"/><w:bottom w:w="100" w:type="dxa"/><w:left w:w="120" w:type="dxa"/><w:right w:w="120" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid>${widths.map((w) => `<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>${rows.map((row, i) => `<w:tr><w:trPr><w:cantSplit/>${header && i === 0 ? '<w:tblHeader/>' : ''}</w:trPr>${row.map((text, j) => `<w:tc><w:tcPr><w:tcW w:w="${widths[j]}" w:type="dxa"/><w:shd w:fill="${header && i === 0 ? '193C48' : i % 2 ? 'EAF1F0' : 'FFFFFF'}"/></w:tcPr><w:p><w:pPr><w:pStyle w:val="TableText"/></w:pPr>${run(text, header && i === 0 ? '<w:color w:val="FFFFFF"/><w:b/>' : '')}</w:p></w:tc>`).join('')}</w:tr>`).join('')}</w:tbl>`;
}

export function specialReportWord() {
  const cue = (text) => p('Normal', text);
  const sub = (index, text) => p('Heading2', `${['（一）', '（二）', '（三）'][index]}${text}`);
  const cueRow = (cells) => cells.map((cell) => `[${cell}]`);
  const body =
    p('Subtitle', '报告单位　[单位名称]　·　报告日期　[日期]') +
    p('Title', '[专项工作名称]\n专项工作进展报告') +
    cue('[概述本期总体进展、未完成事项和需要协调的问题]') +
    table(
      [
        ['报告周期', '[起止日期]'],
        ['报送对象', '[单位或会议名称]'],
        ['编制与复核', '[编制人]　／　[复核人]'],
        ['数据截止', '[日期及时间]']
      ],
      [2350, 6948],
      false
    ) +
    p('Heading1', '一、总体进展') +
    cue('[说明计划总量、已完成数量和完成比例，并与上期比较]') +
    table(
      [
        ['工作类别', '计划数量', '已完成', '未完成', '完成比例'],
        cueRow(['工作类别', '数量', '数量', '数量', '比例']),
        cueRow(['工作类别', '数量', '数量', '数量', '比例']),
        cueRow(['工作类别', '数量', '数量', '数量', '比例']),
        ['合计', ...cueRow(['数量', '数量', '数量', '比例'])]
      ],
      [2498, 1700, 1700, 1700, 1700]
    ) +
    p('Caption', '[数据来源：台账名称、版本和统计时点]') +
    p('Heading1', '二、主要工作及成效') +
    sub(0, '[工作事项]') +
    cue('[说明开展的工作、完成情况和效果]') +
    sub(1, '[工作事项]') +
    cue('[说明开展的工作、完成情况和效果]') +
    p('Heading1', '三、存在问题') +
    cue('[说明未按计划完成的事项、原因和影响]') +
    table(
      [
        ['问题', '原因', '处理措施', '责任方'],
        cueRow(['问题', '原因', '处理措施', '责任方']),
        cueRow(['问题', '原因', '处理措施', '责任方'])
      ],
      [2600, 2400, 2698, 1600]
    ) +
    p('Heading1', '四、下一步安排') +
    table(
      [
        ['完成时间', '工作内容', '负责方', '交付物'],
        cueRow(['时间', '工作内容', '负责方', '交付物']),
        cueRow(['时间', '工作内容', '负责方', '交付物']),
        cueRow(['时间', '工作内容', '负责方', '交付物'])
      ],
      [2000, 4298, 1500, 1500]
    ) +
    p('Heading1', '五、需协调事项') +
    table(
      [
        ['事项', '需要的支持', '提请协调方', '期望完成时间'],
        cueRow(['事项', '需要的支持', '协调方', '时间']),
        cueRow(['事项', '需要的支持', '协调方', '时间'])
      ],
      [2400, 3298, 1800, 1800]
    ) +
    p('Heading1', '六、附件及数据来源') +
    cue('[附件或台账名称、版本及存放位置]') +
    cue('[附件或台账名称、版本及存放位置]') +
    p('Caption', '编制人　[姓名]　　审核人　[姓名]　　报告日期　[日期]');
  return pack(body, reportStyles(), false);
}

// Shared OPC and typography primitives for shipped Word assets.
export { W, p, style, noIndent, spacing, pack, table };
