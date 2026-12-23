/** Project working documents and the default editorial Word design. */
import { W, p, style as baseStyle, noIndent, pack } from './word-templates.mjs';

const keep = '<w:keepNext/><w:keepLines/>';
const zeroIndent = noIndent.replace('w:firstLine="0"', 'w:firstLine="0" w:firstLineChars="0"');
const leading = (line, before = 0, after = 0) =>
  `<w:spacing w:before="${before}" w:after="${after}" w:line="${line}" w:lineRule="exact"/>`;
function style(id, name, font, size, para = '', extra = '') {
  const latin = font === '宋体' ? 'Times New Roman' : 'Arial';
  let xml = baseStyle(id, name, font, size, para, extra)
    .replace(`w:ascii="${font}"`, `w:ascii="${latin}"`)
    .replace(`w:hAnsi="${font}"`, `w:hAnsi="${latin}"`);
  if (id === 'Title' || id.startsWith('Heading'))
    xml = xml.replace('<w:pPr>', '<w:next w:val="Normal"/><w:qFormat/><w:pPr>');
  return xml;
}
function styles(accent, tint, article = false) {
  const heading = (level, size, before, after) =>
    style(
      `Heading${level}`,
      `${level}级标题`,
      '黑体',
      size,
      zeroIndent +
        '<w:jc w:val="left"/>' +
        leading((size + 6) * 20, before, after) +
        keep +
        `<w:outlineLvl w:val="${level - 1}"/>`,
      `<w:b/><w:color w:val="${accent}"/>`
    );
  return (
    `<w:styles xmlns:w="${W}">` +
    style(
      'Normal',
      '正文',
      '宋体',
      12,
      '<w:ind w:left="0" w:right="0" w:firstLine="480" w:firstLineChars="200"/><w:jc w:val="both"/><w:widowControl/>' +
        leading(400),
      '<w:color w:val="000000"/>'
    ) +
    style(
      'Title',
      article ? '文章标题' : '材料标题',
      '黑体',
      article ? 18 : 23,
      zeroIndent +
        (article ? '<w:jc w:val="center"/>' : '') +
        leading(article ? 480 : 620, 0, 90) +
        keep,
      '<w:b/><w:color w:val="000000"/>'
    ) +
    style(
      'Subtitle',
      '署名与版本',
      '宋体',
      10.5,
      zeroIndent + (article ? '<w:jc w:val="center"/>' : '') + leading(300, 0, 220),
      '<w:color w:val="596675"/>'
    ) +
    style('Lead', '导语', '宋体', 12, leading(400, 0, 120)) +
    heading(1, 15, 240, 120) +
    heading(2, 13, 200, 100) +
    heading(3, 12, 160, 80) +
    style(
      'Quote',
      '引用',
      '宋体',
      11,
      '<w:ind w:left="440" w:right="440" w:firstLine="0" w:firstLineChars="0"/>' +
        leading(360, 120, 120),
      '<w:color w:val="4A5560"/>'
    ) +
    style(
      'Caption',
      '题注与来源',
      '宋体',
      10,
      zeroIndent + '<w:jc w:val="left"/>' + leading(300, 100, 120),
      '<w:color w:val="596675"/>'
    ) +
    style(
      'TableText',
      '表格正文',
      '宋体',
      10.5,
      zeroIndent + '<w:jc w:val="left"/><w:widowControl/>' + leading(300)
    ) +
    style(
      'TableHeader',
      '表头',
      '黑体',
      10.5,
      zeroIndent + '<w:jc w:val="left"/>' + leading(300) + keep,
      '<w:b/><w:color w:val="000000"/>'
    ) +
    style(
      'ListNumber',
      '编号列表',
      '宋体',
      12,
      '<w:ind w:left="420" w:hanging="420" w:firstLineChars="0"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>' +
        leading(400)
    ) +
    style('PageNumber', '页码', 'Arial', 10, zeroIndent + leading(300)) +
    '<w:style w:type="table" w:styleId="ThemeTable"><w:name w:val="资料表"/>' +
    '<w:tblPr><w:tblBorders>' +
    ['bottom', 'insideH']
      .map((edge) => `<w:${edge} w:val="single" w:sz="4" w:color="CBD2D9"/>`)
      .join('') +
    '</w:tblBorders><w:tblCellMar><w:top w:w="100" w:type="dxa"/><w:bottom w:w="100" w:type="dxa"/><w:left w:w="120" w:type="dxa"/><w:right w:w="120" w:type="dxa"/></w:tblCellMar></w:tblPr>' +
    `<w:tblStylePr w:type="firstRow"><w:rPr><w:b/><w:color w:val="${accent}"/></w:rPr><w:tcPr><w:shd w:val="clear" w:fill="${tint}"/></w:tcPr></w:tblStylePr></w:style></w:styles>`
  );
}
const numbering = `<w:numbering xmlns:w="${W}"><w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="singleLevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:lvlJc w:val="left"/><w:pPr><w:tabs><w:tab w:val="num" w:pos="420"/></w:tabs><w:ind w:left="420" w:hanging="420"/></w:pPr></w:lvl></w:abstractNum>${[1, 2, 3, 4].map((id) => `<w:num w:numId="${id}"><w:abstractNumId w:val="0"/></w:num>`).join('')}</w:numbering>`;
const section = (heading, text) => p('Heading1', heading) + p('Normal', text);
const grid = (rows, widths) => {
  widths ??= Array.from(
    { length: rows[0].length },
    (_, i) => Math.floor(9298 / rows[0].length) + (i === 0 ? 9298 % rows[0].length : 0)
  );
  return (
    '<w:tbl><w:tblPr><w:tblStyle w:val="ThemeTable"/><w:tblW w:w="9298" w:type="dxa"/><w:tblLayout w:type="fixed"/><w:tblLook w:firstRow="1" w:lastRow="0" w:firstColumn="0" w:lastColumn="0" w:noHBand="1" w:noVBand="1"/></w:tblPr><w:tblGrid>' +
    widths.map((width) => `<w:gridCol w:w="${width}"/>`).join('') +
    '</w:tblGrid>' +
    rows
      .map(
        (row, i) =>
          '<w:tr><w:trPr><w:cantSplit/>' +
          (i === 0 ? '<w:tblHeader/>' : '') +
          '</w:trPr>' +
          row
            .map(
              (text, j) =>
                `<w:tc><w:tcPr><w:tcW w:w="${widths[j]}" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>${p(i === 0 ? 'TableHeader' : 'TableText', text)}</w:tc>`
            )
            .join('') +
          '</w:tr>'
      )
      .join('') +
    '</w:tbl>'
  );
};
const projectInfo = (fields) => p('Subtitle', fields.join('　·　'));
const digits = '一二三四五六七八九十';
const heading = (index, text) => p('Heading1', `${digits[index]}、${text}`);
const note = (text) => p('Caption', text);
/** Word numbers each list instance on its own, so every section starts again at 1. */
const item = (text, list) =>
  p('ListNumber', text, `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${list}"/></w:numPr>`);
/** A row whose every cell says what belongs there. */
const cueRow = (cells) => cells.map((cell) => `[${cell}]`);
const numberedRow = (number, cells) => [String(number), ...cueRow(cells)];

export function articleWord() {
  const body =
    p('Title', '[文章标题]') +
    p('Subtitle', '[作者]　·　[日期]') +
    p('Lead', '[用两三句话交代事情背景，以及读者能从中借鉴什么]') +
    section('一、背景', '[原来的做法是什么，遇到了什么问题，影响到谁]') +
    section('二、做法', '[按先后顺序写采取了哪些措施，每一步为什么这样做]') +
    p('Quote', '[一条可以单独引用的做法要点或数据]') +
    section('三、效果', '[用数据或事实说明改变后的结果，并与之前对比]') +
    section('四、反思', '[哪些做法值得推广，哪些仍有不足，下一步如何改进]') +
    note('参考资料　[材料名称及位置]');
  return pack(body, styles('754B35', 'F3ECE5', true), false, numbering, true);
}

const projects = {
  'project-brief': {
    colors: ['285568', 'E6F0F2'],
    body: () =>
      p('Title', '项目立项书') +
      projectInfo(['项目名称　[项目名称]', '编制人　[姓名]', '编制日期　[日期]']) +
      heading(0, '立项背景') +
      p('Normal', '[说明现状、存在的问题，以及这些问题对业务或客户的影响]') +
      heading(1, '项目目标') +
      p('Normal', '[写明项目完成后要达到的可衡量的结果，以及受益对象]') +
      heading(2, '交付范围') +
      grid(
        [
          ['交付物', '接收方', '交付时间'],
          cueRow(['交付物名称', '接收方', '时间']),
          cueRow(['交付物名称', '接收方', '时间']),
          cueRow(['交付物名称', '接收方', '时间'])
        ],
        [3898, 2700, 2700]
      ) +
      p('Normal', '不在本期范围：[列出本次明确不包含的工作]', leading(400, 120, 0)) +
      heading(3, '验收标准') +
      grid(
        [
          ['验收项', '验收方法', '负责人'],
          cueRow(['验收项', '验收方法', '姓名']),
          cueRow(['验收项', '验收方法', '姓名']),
          cueRow(['验收项', '验收方法', '姓名'])
        ],
        [3498, 3700, 2100]
      ) +
      heading(4, '风险与假设') +
      grid(
        [
          ['风险或假设', '影响', '应对措施'],
          cueRow(['风险或假设', '影响', '应对措施']),
          cueRow(['风险或假设', '影响', '应对措施'])
        ],
        [3298, 2600, 3400]
      ) +
      heading(5, '启动条件') +
      p('Normal', '[列出开工前必须落实的事项及确认人]') +
      note('发起人　[姓名]　　项目负责人　[姓名]　　批准意见　[意见及日期]')
  },
  'project-plan': {
    colors: ['25594F', 'E6F1EC'],
    body: () =>
      p('Title', '项目实施计划') +
      projectInfo(['项目名称　[项目名称]', '计划版本　[版本]', '编制日期　[日期]']) +
      heading(0, '计划目标') +
      p('Normal', '[写明本计划要交付的最终结果和完成时间]') +
      heading(1, '阶段与里程碑') +
      grid(
        [
          ['阶段', '起止时间', '主要工作', '负责人', '里程碑'],
          cueRow(['阶段名称', '起止时间', '主要工作', '姓名', '交付物或标志']),
          cueRow(['阶段名称', '起止时间', '主要工作', '姓名', '交付物或标志']),
          cueRow(['阶段名称', '起止时间', '主要工作', '姓名', '交付物或标志'])
        ],
        [1500, 1600, 3098, 1400, 1700]
      ) +
      heading(2, '任务分解') +
      grid(
        [
          ['序号', '工作任务', '负责人', '完成时间'],
          numberedRow(1, ['工作任务', '姓名', '时间']),
          numberedRow(2, ['工作任务', '姓名', '时间']),
          numberedRow(3, ['工作任务', '姓名', '时间'])
        ],
        [900, 4698, 1800, 1900]
      ) +
      heading(3, '资源安排') +
      grid(
        [
          ['资源类型', '需求说明', '提供方', '到位时间'],
          cueRow(['人力、预算或设备', '需求说明', '提供方', '时间']),
          cueRow(['人力、预算或设备', '需求说明', '提供方', '时间'])
        ],
        [2400, 3698, 1700, 1500]
      ) +
      heading(4, '风险与应对') +
      grid(
        [
          ['风险', '应对措施', '责任人'],
          cueRow(['风险', '应对措施', '姓名']),
          cueRow(['风险', '应对措施', '姓名'])
        ],
        [3498, 3900, 1900]
      ) +
      heading(5, '计划变更') +
      p('Normal', '[说明计划变更的提出方式、审批人和计划更新规则]') +
      note('批准人　[姓名]　　批准日期　[日期]　　计划存放位置　[链接或位置]')
  },
  'project-minutes': {
    colors: ['654A70', 'F1EBF3'],
    body: () =>
      p('Title', '项目会议纪要') +
      projectInfo(['项目名称　[项目名称]', '会议时间　[时间]', '地点　[地点]']) +
      note('主持　[主持人]　　记录　[记录人]　　参会　[参会人员]') +
      heading(0, '会议议题') +
      p('Normal', '[列出本次会议讨论的议题]') +
      heading(1, '讨论情况') +
      p('Normal', '[按议题记录主要意见和分歧；没有分歧的写明结论]') +
      heading(2, '会议决定') +
      item('[决定事项]　　决定人：[姓名]　　生效时间：[时间]', 1) +
      item('[决定事项]　　决定人：[姓名]　　生效时间：[时间]', 1) +
      item('[决定事项]　　决定人：[姓名]　　生效时间：[时间]', 1) +
      heading(3, '待办事项') +
      item('[待办事项]　　责任人：[姓名]　　截止：[日期]', 2) +
      item('[待办事项]　　责任人：[姓名]　　截止：[日期]', 2) +
      item('[待办事项]　　责任人：[姓名]　　截止：[日期]', 2) +
      heading(4, '待定事项') +
      p('Normal', '[记录未形成结论的事项、待补充的信息和下次讨论时间]') +
      note('散会时间　[时间]　　纪要发送范围　[范围]　　原始记录　[位置]')
  },
  'project-status': {
    colors: ['345B78', 'E9EFF5'],
    body: () =>
      p('Title', '项目进度周报') +
      projectInfo(['项目名称　[项目名称]', '报告周期　[起止日期]', '编制人　[姓名]']) +
      heading(0, '总体进度') +
      p('Normal', '[说明当前阶段、整体完成情况，以及与计划相比的偏差]') +
      heading(1, '本期完成') +
      item('[完成的工作及结果]', 1) +
      item('[完成的工作及结果]', 1) +
      item('[完成的工作及结果]', 1) +
      heading(2, '计划完成情况') +
      grid(
        [
          ['工作项', '本期计划', '实际完成', '说明'],
          cueRow(['工作项', '计划目标', '实际结果', '偏差原因']),
          cueRow(['工作项', '计划目标', '实际结果', '偏差原因']),
          cueRow(['工作项', '计划目标', '实际结果', '偏差原因'])
        ],
        [2498, 2000, 2200, 2600]
      ) +
      heading(3, '存在问题') +
      p('Normal', '[说明影响进度或质量的问题、原因，以及需要谁提供什么支持]') +
      heading(4, '下期计划') +
      grid(
        [
          ['工作项', '负责人', '计划完成时间'],
          cueRow(['工作项', '姓名', '时间']),
          cueRow(['工作项', '姓名', '时间']),
          cueRow(['工作项', '姓名', '时间'])
        ],
        [4698, 2000, 2600]
      ) +
      note('数据截至　[时间]　　编制　[姓名]　　审核　[姓名]')
  },
  'project-change': {
    colors: ['814A27', 'F6EEE4'],
    body: () =>
      p('Title', '项目变更申请单') +
      projectInfo(['项目名称　[项目名称]', '变更编号　[编号]', '申请日期　[日期]']) +
      note('申请人　[姓名]　　所属单位或部门　[名称]') +
      heading(0, '变更内容') +
      p('Normal', '[写明申请变更的事项]') +
      heading(1, '变更原因') +
      p('Normal', '[说明变更的起因和必要性]') +
      heading(2, '变更前后对比') +
      grid(
        [
          ['项目', '变更前', '变更后'],
          ['范围', '[原定范围]', '[拟变更为]'],
          ['进度', '[原定计划]', '[拟变更为]'],
          ['费用', '[原预算]', '[拟变更为]'],
          ['其他', '[说明]', '[说明]']
        ],
        [1898, 3700, 3700]
      ) +
      heading(3, '影响分析') +
      p('Normal', '[说明变更对工作质量、相关方和已完成工作的影响]') +
      heading(4, '其他考虑过的方案') +
      p('Normal', '[列出其他做法及不采用的原因；没有则填“无”]') +
      heading(5, '审批记录') +
      grid(
        [
          ['审批角色', '姓名', '意见', '日期'],
          ['项目负责人', '[姓名]', '[意见]', '[日期]'],
          ['相关方', '[姓名]', '[意见]', '[日期]'],
          ['批准人', '[姓名]', '[意见]', '[日期]']
        ],
        [2298, 1900, 3298, 1800]
      ) +
      note('执行负责人　[姓名]　　批准后需更新　[计划、预算或其他文档]')
  },
  'project-acceptance': {
    colors: ['355B49', 'E9F0E8'],
    body: () =>
      p('Title', '项目验收交接单') +
      projectInfo(['项目名称　[项目名称]', '验收日期　[日期]', '交付版本　[版本]']) +
      heading(0, '验收范围') +
      p('Normal', '[写明本次验收包含的交付物，以及验收依据的文档和版本]') +
      heading(1, '验收结果') +
      grid(
        [
          ['交付物', '验收标准', '结果', '说明'],
          cueRow(['交付物', '验收标准', '通过或不通过', '说明']),
          cueRow(['交付物', '验收标准', '通过或不通过', '说明']),
          cueRow(['交付物', '验收标准', '通过或不通过', '说明'])
        ],
        [2298, 3698, 1700, 1600]
      ) +
      heading(2, '遗留问题') +
      grid(
        [
          ['序号', '问题', '责任人', '解决期限'],
          numberedRow(1, ['问题', '姓名', '日期']),
          numberedRow(2, ['问题', '姓名', '日期'])
        ],
        [900, 5098, 1700, 1600]
      ) +
      heading(3, '交接内容') +
      grid(
        [
          ['交接资料或权限', '交出人', '接收人', '备注'],
          cueRow(['资料或权限', '姓名', '姓名', '位置或授权记录']),
          cueRow(['资料或权限', '姓名', '姓名', '位置或授权记录'])
        ],
        [3098, 1800, 1800, 2600]
      ) +
      heading(4, '验收结论') +
      p('Normal', '[填写验收结论；有条件的写明附加条件和完成时间]') +
      note('交付方　[签名及日期]　　接收方　[签名及日期]　　见证人　[签名及日期]')
  }
};

export const PROJECT_TEMPLATE_NAMES = Object.keys(projects);
export function projectWord(kind) {
  const project = projects[kind];
  if (!project) throw new Error(`Unknown project template: ${kind}`);
  return pack(project.body(), styles(...project.colors), false, numbering);
}
