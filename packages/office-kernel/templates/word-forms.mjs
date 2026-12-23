/** Word forms and reports. Each builder takes the content to show: without it, the shipped
 * blank with bracketed prompts; with it, the filled example the gallery shows. */
import { formRows } from './deck-kit.mjs';
import { W, border, p, packDocument, style as baseStyle } from './word-templates.mjs';

const WIDTH = 9298;
const FONT = '微软雅黑';
const RULE = 'A6A6A6';
const keep = '<w:keepNext/><w:keepLines/>';
const flat = '<w:ind w:left="0" w:right="0" w:firstLine="0" w:firstLineChars="0"/>';
const at = (line, before = 0, after = 0) =>
  `<w:spacing w:before="${before}" w:after="${after}" w:line="${line}" w:lineRule="exact"/>`;
const atLeast = (line) =>
  `<w:spacing w:before="0" w:after="0" w:line="${line}" w:lineRule="atLeast"/>`;

/** Word reads the properties of a style in schema order only. */
const PROPERTIES = {
  pPr: 'keepNext keepLines widowControl numPr pBdr tabs spacing ind jc outlineLvl'.split(' '),
  rPr: 'rFonts b color sz szCs'.split(' ')
};
const ordered = (xml) =>
  xml.replace(/<w:(pPr|rPr)>(.*?)<\/w:\1>/gs, (_, tag, body) => {
    const rank = (part) => PROPERTIES[tag].indexOf(/^<w:(\w+)/.exec(part)[1]);
    const parts = body.match(/<w:(\w+)[^>]*?(?:\/>|>.*?<\/w:\1>)/gs) ?? [];
    return `<w:${tag}>${parts.sort((a, b) => rank(a) - rank(b)).join('')}</w:${tag}>`;
  });

function style(id, name, size, para = '', extra = '') {
  const xml = ordered(baseStyle(id, name, FONT, size, para, `${extra}<w:color w:val="000000"/>`));
  return id === 'Title' || id.startsWith('Heading')
    ? xml.replace('<w:pPr>', '<w:next w:val="Normal"/><w:qFormat/><w:pPr>')
    : xml;
}

const heading = (level, size, before, after) =>
  style(
    `Heading${level}`,
    `${level}级标题`,
    size,
    flat +
      '<w:jc w:val="left"/>' +
      at((size + 8) * 20, before, after) +
      keep +
      `<w:outlineLvl w:val="${level - 1}"/>`,
    '<w:b/>'
  );

/** One ordinary font in black, told apart by size and weight; tables are ruled, never filled. */
const styles = ({ body, line, indent }) =>
  `<w:styles xmlns:w="${W}">` +
  style(
    'Normal',
    '正文',
    body,
    (indent
      ? `<w:ind w:left="0" w:right="0" w:firstLine="${body * 40}" w:firstLineChars="200"/>`
      : flat) +
      '<w:jc w:val="both"/><w:widowControl/>' +
      at(line, 0, indent ? 60 : 0)
  ) +
  style('Title', '标题', 20, flat + '<w:jc w:val="center"/>' + at(600, 0, 160) + keep, '<w:b/>') +
  style('Subtitle', '署名', 10.5, flat + '<w:jc w:val="center"/>' + at(360, 0, 280)) +
  style('FormLine', '编号与日期', 10, flat + '<w:jc w:val="center"/>' + at(340, 0, 100) + keep) +
  style('Lead', '导语', body, flat + '<w:jc w:val="both"/>' + at(line, 0, 160)) +
  heading(1, 13, 260, 100) +
  heading(2, 11.5, 160, 60) +
  heading(3, 11, 120, 40) +
  style(
    'Quote',
    '引用',
    body,
    '<w:ind w:left="480" w:right="480" w:firstLine="0" w:firstLineChars="0"/>' + at(line, 120, 120)
  ) +
  style('Caption', '题注与来源', 9.5, flat + '<w:jc w:val="left"/>' + at(320, 120, 80)) +
  style('Note', '填写说明', 9, flat + '<w:jc w:val="left"/>' + at(300, 80, 0)) +
  style(
    'ListNumber',
    '编号列表',
    body,
    '<w:ind w:left="420" w:hanging="420" w:firstLineChars="0"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>' +
      at(line)
  ) +
  style('TableText', '表格正文', 10, flat + '<w:jc w:val="left"/>' + atLeast(320)) +
  style('TableCenter', '表格居中', 10, flat + '<w:jc w:val="center"/>' + atLeast(320)) +
  style('TableFigure', '表格数字', 10, flat + '<w:jc w:val="right"/>' + atLeast(320)) +
  style('TableHeader', '表头', 10, flat + '<w:jc w:val="center"/>' + atLeast(320), '<w:b/>') +
  style('PageNumber', '页码', 9, flat + at(280)) +
  '<w:style w:type="table" w:styleId="ThemeTable"><w:name w:val="表单"/><w:tblPr><w:tblBorders>' +
  ['top', 'left', 'bottom', 'right', 'insideH', 'insideV']
    .map((edge) => border(edge, RULE, 4))
    .join('') +
  '</w:tblBorders><w:tblCellMar><w:top w:w="60" w:type="dxa"/><w:left w:w="110" w:type="dxa"/><w:bottom w:w="60" w:type="dxa"/><w:right w:w="110" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>' +
  '</w:styles>';
const formStyles = () => styles({ body: 10.5, line: 380, indent: true });
const reportStyles = () => styles({ body: 11, line: 440, indent: true });

const numbering = `<w:numbering xmlns:w="${W}"><w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="singleLevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:lvlJc w:val="left"/><w:pPr><w:tabs><w:tab w:val="num" w:pos="420"/></w:tabs><w:ind w:left="420" w:hanging="420"/></w:pPr></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`;
const spacer = (height) => p('Note', '', at(height));

/** A cell is a string or `{ text, label, header, figure, center, span, top, sign }`.
 * Lines in `text` are paragraphs; `sign` adds the line people sign on at the foot. */
function cell(value, width, together) {
  const spec = typeof value === 'object' && value ? value : { text: value };
  const kind =
    spec.label || spec.header
      ? 'TableHeader'
      : spec.figure
        ? 'TableFigure'
        : spec.center
          ? 'TableCenter'
          : 'TableText';
  return `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/>${
    spec.span > 1 ? `<w:gridSpan w:val="${spec.span}"/>` : ''
  }<w:vAlign w:val="${spec.top ? 'top' : 'center'}"/></w:tcPr>${String(spec.text ?? '')
    .split('\n')
    .map((line) => p(kind, line, together ? keep : ''))
    .join('')}${
    spec.sign
      ? p(
          'TableText',
          spec.sign,
          `${together ? keep : ''}<w:spacing w:before="240"/><w:jc w:val="right"/>`
        )
      : ''
  }</w:tc>`;
}

/** `together` keeps every row on one page. */
function table(rows, widths, { head = false, height = 440, heights = [], together = false } = {}) {
  return `<w:tbl><w:tblPr><w:tblStyle w:val="ThemeTable"/><w:tblW w:w="${WIDTH}" w:type="dxa"/><w:jc w:val="center"/><w:tblLayout w:type="fixed"/></w:tblPr><w:tblGrid>${widths
    .map((width) => `<w:gridCol w:w="${width}"/>`)
    .join('')}</w:tblGrid>${rows
    .map((row, index) => {
      let column = 0;
      const cells = row.map((value) => {
        const span = value?.span ?? 1;
        const width = widths.slice(column, column + span).reduce((sum, item) => sum + item, 0);
        column += span;
        return cell(value, width, together && index < rows.length - 1);
      });
      return `<w:tr><w:trPr><w:cantSplit/><w:trHeight w:val="${heights[index] ?? (head && index === 0 ? 440 : height)}" w:hRule="atLeast"/>${
        head && index === 0 ? '<w:tblHeader/>' : ''
      }</w:trPr>${cells.join('')}</w:tr>`;
    })
    .join('')}</w:tbl>`;
}

const label = (text, rest = {}) => ({ text, label: true, ...rest });
const DIGITS = '一二三四五六七八九十';

/** The pieces a form is made of, bound to the content that fills it. */
function kit(sample = {}) {
  let section = 0;
  const value = (key, prompt) => sample[key] ?? (prompt === '' ? '' : `[${prompt}]`);
  return {
    value,
    /** Boxes to tick, printed as they are on a blank form. */
    choice: (key, options) => sample[key] ?? options,
    title: (text) => p('Title', text),
    line: (left, right) => p('FormLine', `${left}\u3000\u3000${right}`),
    heading: (text) => p('Heading1', `${DIGITS[section++]}、${text}`),
    paragraphs: (key, prompt) =>
      [value(key, prompt)]
        .flat()
        .map((text) => p('Normal', text))
        .join(''),
    note: (text) => p('Note', text),
    /** Label and value pairs, two to a row; a pair given as [label, value, true] takes a row. */
    info: (pairs, first = 1500) => {
      const widths = [first, WIDTH / 2 - first, first, WIDTH / 2 - first];
      const rows = [];
      for (const [name, text, wide] of pairs) {
        if (wide) rows.push([label(name), { text, span: 3 }]);
        else if (rows.at(-1)?.length === 2 && !rows.at(-1)[1].span)
          rows.at(-1).push(label(name), { text });
        else rows.push([label(name), { text }]);
      }
      return table(rows, widths);
    },
    /** Labelled boxes for running text. */
    boxes: (items, first = 1500) =>
      table(
        items.map(([name, text]) => [label(name), { text: [text].flat().join('\n') }]),
        [first, WIDTH - first],
        { heights: items.map(([, , height]) => height ?? 900) }
      ),
    /** A list under a header row. `align` marks columns c(entre), r(ight) or l(eft). */
    list: (key, header, widths, prompts, count, { given, align = '', total, height } = {}) => {
      const rows = sample[key]
        ? [header, ...sample[key]]
        : [...formRows(header, prompts, count, given), ...(total ? [total] : [])];
      const as = (text, column) => ({
        text,
        center: align[column] === 'c',
        figure: align[column] === 'r'
      });
      return table(
        rows.map((row, index) =>
          index === 0 ? row.map((text) => ({ text, header: true })) : row.map(as)
        ),
        widths,
        { head: true, height }
      );
    },
    /** Opinion boxes people sign and date. */
    approvals: (roles, height = 1250) =>
      table(
        roles.map(([role, prompt]) => [
          label(role),
          {
            text: sample[role]?.[0] ?? `[${prompt}]`,
            sign: sample[role]?.[1] ?? '签字：　　　　　　　　　年　　月　　日'
          }
        ]),
        [1900, WIDTH - 1900],
        { height, together: true }
      )
  };
}

const forms = {
  'project-brief': (k) =>
    k.title('项目立项申请书') +
    k.line(`申请编号：${k.value('编号', '编号')}`, `申请日期：${k.value('申请日期', '日期')}`) +
    k.heading('基本信息') +
    k.info([
      ['项目名称', k.value('项目名称', '项目全称'), true],
      ['申请部门', k.value('申请部门', '部门名称')],
      ['项目负责人', k.value('项目负责人', '姓名、电话')],
      ['项目类别', k.choice('项目类别', '□新建　□改造升级　□采购　□其他'), true],
      ['起止时间', k.value('起止时间', '开始日期至结束日期')],
      ['预算总额', k.value('预算总额', '金额，注明是否含税')]
    ]) +
    k.heading('立项理由') +
    k.boxes([
      ['现状与问题', k.value('现状与问题', '现行做法、存在的问题及影响，附数据和来源'), 1500],
      ['项目目标', k.value('项目目标', '项目完成后应达到的可检验指标，注明现状值和目标值'), 1500],
      ['建设内容', k.value('建设内容', '本项目的主要工作内容'), 1200],
      ['不包含内容', k.value('不包含内容', '明确不纳入本项目范围的工作'), 800]
    ]) +
    k.heading('交付成果与验收标准') +
    k.list(
      '交付成果',
      ['序号', '交付成果', '验收标准', '完成时间'],
      [700, 2700, 4198, 1700],
      ['', '名称和数量', '合格标准及检验方法', '日期'],
      5,
      { align: 'c  c' }
    ) +
    k.heading('费用预算') +
    k.list(
      '费用预算',
      ['序号', '费用项目', '测算依据', '金额（元）'],
      [700, 2700, 4198, 1700],
      ['', '费用项目', '单价、数量或报价来源', '金额'],
      6,
      { align: 'c  r', total: ['', '合计', '', ''] }
    ) +
    k.heading('项目组成员') +
    k.list(
      '项目组成员',
      ['姓名', '部门', '承担工作', '投入时间'],
      [1500, 2200, 3898, 1700],
      ['姓名', '部门', '承担的工作', '全职或每周天数'],
      5,
      { align: 'cc c' }
    ) +
    k.heading('主要风险') +
    k.list(
      '主要风险',
      ['风险', '发生后的影响', '应对措施', '负责人'],
      [2300, 2500, 3098, 1400],
      ['风险', '影响', '措施', '姓名'],
      3,
      { align: '   c' }
    ) +
    k.heading('审批意见') +
    k.approvals([
      ['申请部门意见', '意见'],
      ['技术部门意见', '意见'],
      ['财务部门意见', '资金来源和意见'],
      ['分管领导审批', '意见']
    ]),

  'project-plan': (k) =>
    k.title('项目实施计划') +
    k.line(`项目编号：${k.value('编号', '编号')}`, `版本：${k.value('版本', '版本号、日期')}`) +
    k.info([
      ['项目名称', k.value('项目名称', '项目全称'), true],
      ['项目负责人', k.value('项目负责人', '姓名')],
      ['计划工期', k.value('计划工期', '开始日期至结束日期，共几周')],
      ['计划目标', k.value('计划目标', '计划完成时的交付成果及应达到的标准'), true],
      ['编制', k.value('编制', '姓名、日期')],
      ['批准', k.value('批准', '姓名、日期')]
    ]) +
    k.heading('阶段与里程碑') +
    k.list(
      '里程碑',
      ['序号', '阶段', '起止时间', '里程碑', '完成标志'],
      [700, 1500, 2200, 1900, 2998],
      ['', '阶段名称', '起止日期', '关键节点', '完成的判定依据'],
      6,
      { align: 'ccc  ' }
    ) +
    k.heading('任务分解') +
    k.list(
      '任务分解',
      ['编号', '任务', '前置任务', '开始', '完成', '负责人'],
      [800, 3798, 1100, 1200, 1200, 1200],
      ['编号', '任务和交付物', '编号', '日期', '日期', '姓名'],
      12,
      { align: 'c cccc' }
    ) +
    k.heading('进度横道图（按周）') +
    k.list(
      '横道图',
      ['阶段', ...Array.from({ length: 14 }, (_, week) => String(week + 1))],
      [1738, ...Array.from({ length: 14 }, () => 540)],
      ['阶段名称', '■', ...Array.from({ length: 13 }, () => '')],
      6,
      { align: ' cccccccccccccc' }
    ) +
    k.note('有工作安排的周次填写“■”，第 1 周为计划开始日期所在周。') +
    k.heading('人员与职责') +
    k.list(
      '人员与职责',
      ['角色', '姓名', '职责', '投入时间'],
      [1700, 1700, 4198, 1700],
      ['角色', '姓名', '职责范围', '全职或每周天数'],
      5,
      { align: 'cc c' }
    ) +
    k.heading('沟通与变更') +
    k.list(
      '沟通与变更',
      ['事项', '参加人', '时间', '形成的材料'],
      [2000, 3098, 2100, 2100],
      ['会议或报告', '参加人', '频次和时间', '纪要、周报等'],
      4,
      { align: '  c ', given: [['项目例会'], ['进度周报'], ['阶段评审'], ['计划变更']] }
    ) +
    k.heading('风险与应对') +
    k.list(
      '风险与应对',
      ['风险', '预警信号', '应对措施', '负责人'],
      [2300, 2500, 3098, 1400],
      ['风险', '预警信号', '措施', '姓名'],
      4,
      { align: '   c' }
    ),

  'project-minutes': (k) =>
    k.title('项目会议纪要') +
    k.line(`纪要编号：${k.value('编号', '编号')}`, `印发日期：${k.value('印发日期', '日期')}`) +
    k.info([
      ['会议名称', k.value('会议名称', '项目名称和会议名称'), true],
      ['会议时间', k.value('会议时间', '日期、起止时间')],
      ['会议地点', k.value('会议地点', '地点或会议号')],
      ['主持人', k.value('主持人', '姓名')],
      ['记录人', k.value('记录人', '姓名')],
      ['参会人员', k.value('参会人员', '按部门列出姓名'), true],
      ['缺席人员', k.value('缺席人员', '姓名及原因；无缺席的填写“无”'), true]
    ]) +
    k.heading('上次会议事项落实情况') +
    k.list(
      '上次事项',
      ['序号', '事项', '责任人', '完成情况'],
      [700, 4098, 1300, 3200],
      ['', '上次会议议定事项', '姓名', '完成情况；未完成的注明原因'],
      3,
      { align: 'c c ' }
    ) +
    k.heading('议题与结论') +
    k.list(
      '议题与结论',
      ['序号', '议题', '讨论要点', '会议结论'],
      [700, 1900, 3698, 3000],
      ['', '议题', '主要意见及不同意见，注明提出人', '议定事项；未议定的注明原因'],
      4,
      { align: 'c   ', height: 900 }
    ) +
    k.heading('待办事项') +
    k.list(
      '待办事项',
      ['序号', '事项', '责任人', '完成时间', '交付内容'],
      [700, 3698, 1300, 1400, 2200],
      ['', '具体工作', '姓名', '日期', '交付成果'],
      6,
      { align: 'c cc ' }
    ) +
    k.heading('待定事项') +
    k.paragraphs(
      '待定事项',
      '未形成结论的事项、待补充信息、责任人及完成时间；无此类事项的填写“无”'
    ) +
    spacer(160) +
    k.info([
      ['下次会议', k.value('下次会议', '时间、地点和议题'), true],
      ['分发范围', k.value('分发范围', '参会人员及需要知悉的部门'), true],
      ['审核', k.value('审核', '主持人签字、日期'), true]
    ]),

  'project-status': (k) =>
    k.title('项目进度周报') +
    k.line(`第 ${k.value('期数', '期数')} 期`, `填报日期：${k.value('填报日期', '日期')}`) +
    k.info([
      ['项目名称', k.value('项目名称', '项目全称'), true],
      ['报告周期', k.value('报告周期', '起止日期')],
      ['项目负责人', k.value('项目负责人', '姓名')],
      ['当前阶段', k.value('当前阶段', '阶段名称')],
      ['总体状态', k.choice('总体状态', '□正常　□有风险　□滞后')]
    ]) +
    k.heading('总体进度') +
    k.list(
      '总体进度',
      ['项目', '计划', '实际', '偏差', '说明'],
      [1500, 1500, 1500, 1600, 3198],
      ['', '数值', '数值', '数值', '偏差原因'],
      3,
      { given: [['完成比例'], ['预算支出'], ['投入人天']], align: 'cccc ' }
    ) +
    k.heading('里程碑') +
    k.list(
      '里程碑',
      ['里程碑', '计划日期', '预计或实际日期', '状态'],
      [3998, 1700, 2100, 1500],
      ['里程碑', '日期', '日期', '完成、正常或滞后'],
      5,
      { align: ' ccc' }
    ) +
    k.heading('本周完成情况') +
    k.list(
      '本周完成',
      ['序号', '工作内容', '计划结果', '实际结果', '责任人'],
      [700, 2700, 2198, 2500, 1200],
      ['', '工作内容', '计划达到的成果', '实际成果；未完成的注明原因', '姓名'],
      5,
      { align: 'c   c' }
    ) +
    k.heading('问题与风险') +
    k.list(
      '问题与风险',
      ['问题或风险', '影响', '处理措施', '责任人', '解决时间'],
      [2300, 2000, 2598, 1100, 1300],
      ['问题或风险', '影响', '处理措施及当前进展', '姓名', '日期'],
      3,
      { align: '   cc' }
    ) +
    k.heading('下周计划') +
    k.list(
      '下周计划',
      ['序号', '工作内容', '计划结果', '责任人', '完成时间'],
      [700, 3700, 2398, 1200, 1300],
      ['', '工作内容', '计划达到的成果', '姓名', '日期'],
      5,
      { align: 'c  cc' }
    ) +
    k.heading('需要协调的事项') +
    k.paragraphs('需要协调', '提请支持的事项、支持单位及期望完成时间；无此类事项的填写“无”'),

  'project-change': (k) =>
    k.title('项目变更申请单') +
    k.line(`变更编号：${k.value('编号', '编号')}`, `申请日期：${k.value('申请日期', '日期')}`) +
    k.info([
      ['项目名称', k.value('项目名称', '项目全称'), true],
      ['申请人', k.value('申请人', '姓名、部门')],
      ['期望答复时间', k.value('期望答复时间', '日期')],
      ['变更类别', k.choice('变更类别', '□范围　□进度　□费用　□质量要求　□人员'), true],
      ['紧急程度', k.choice('紧急程度', '□一般　□紧急（写明原因）'), true]
    ]) +
    k.heading('变更说明') +
    k.boxes([
      ['变更内容', k.value('变更内容', '变更事项及变更前后的内容'), 1100],
      ['变更原因', k.value('变更原因', '提出单位及变更的必要性'), 1000],
      ['不变更的后果', k.value('不变更的后果', '维持原计划可能产生的影响'), 800]
    ]) +
    k.heading('变更前后对比') +
    k.list(
      '前后对比',
      ['项目', '变更前', '变更后', '差异'],
      [1500, 2900, 2900, 1998],
      ['', '原计划', '变更后', '增减数量'],
      5,
      { given: [['范围'], ['进度'], ['费用'], ['质量'], ['人员']], align: 'c   ' }
    ) +
    k.heading('对其他工作的影响') +
    k.paragraphs('其他影响', '需返工的已完成工作，以及需相应更新的文件和合同') +
    k.heading('审批意见') +
    k.approvals(
      [
        ['项目负责人', '意见'],
        ['使用部门', '意见'],
        ['批准人', '同意、不同意或附条件同意']
      ],
      1100
    ) +
    k.heading('执行确认') +
    k.info([
      ['执行负责人', k.value('执行负责人', '姓名')],
      ['完成日期', k.value('完成日期', '日期')],
      ['已更新文件', k.value('已更新文件', '计划、预算、合同等'), true]
    ]),

  'project-acceptance': (k) =>
    k.title('项目验收报告') +
    k.line(`验收编号：${k.value('编号', '编号')}`, `验收日期：${k.value('验收日期', '日期')}`) +
    k.info([
      ['项目名称', k.value('项目名称', '项目全称'), true],
      ['建设部门', k.value('建设部门', '部门名称')],
      ['使用部门', k.value('使用部门', '部门名称')],
      ['计划完成', k.value('计划完成', '日期')],
      ['实际完成', k.value('实际完成', '日期')],
      ['批准预算', k.value('批准预算', '金额')],
      ['实际支出', k.value('实际支出', '金额')],
      ['验收依据', k.value('验收依据', '立项书、合同、变更单等文件的名称和编号'), true]
    ]) +
    k.heading('交付成果验收') +
    k.list(
      '交付成果验收',
      ['序号', '交付成果', '验收标准', '检验情况', '结果'],
      [700, 2100, 2500, 2798, 1200],
      ['', '名称和数量', '约定的标准', '检验方法及结果', '合格或不合格'],
      6,
      { align: 'c   c' }
    ) +
    k.heading('目标达成情况') +
    k.list(
      '目标达成',
      ['立项目标', '目标值', '实际值', '是否达成'],
      [3398, 1800, 2700, 1400],
      ['目标', '数值', '数值及统计时间', '是或否'],
      4,
      { align: ' ccc' }
    ) +
    k.heading('遗留问题') +
    k.list(
      '遗留问题',
      ['序号', '问题', '处理措施', '责任人', '完成时间'],
      [700, 2900, 2798, 1200, 1700],
      ['', '问题；无遗留问题的填写“无”', '措施', '姓名', '日期'],
      3,
      { align: 'c  cc' }
    ) +
    k.heading('资料与权限移交') +
    k.list(
      '移交清单',
      ['序号', '移交内容', '数量或位置', '移交人', '接收人'],
      [700, 3400, 2598, 1300, 1300],
      ['', '文件、设备、账号或权限', '份数、存放位置', '姓名', '姓名'],
      6,
      { align: 'c  cc' }
    ) +
    k.heading('验收结论') +
    k.boxes(
      [
        [
          '验收结论',
          k.choice('验收结论', '□通过　　□有条件通过（写明条件和期限）　　□不通过（写明原因）'),
          1000
        ]
      ],
      1500
    ) +
    spacer(200) +
    table(
      [
        [label('移交方'), label('接收方'), label('验收组')],
        ['移交方签字', '接收方签字', '验收组签字'].map((key) => ({
          text: `${k.value(key, '单位或部门')}\n`,
          sign: '签字：　　　　　　　　',
          top: true
        })),
        ['移交方日期', '接收方日期', '验收组日期'].map((key) => ({
          text: k.value(key, '日期'),
          center: true
        }))
      ],
      [3099, 3100, 3099],
      { heights: [440, 1500, 440] }
    )
};

export const FORM_NAMES = Object.keys(forms);
export function wordForm(kind, sample) {
  return packDocument(forms[kind](kit(sample)), formStyles(), numbering);
}

/** 专项工作进展报告. */
export function specialReportWord(sample = {}) {
  const k = kit(sample);
  const entries = (key, blank) =>
    (sample[key] ?? blank)
      .map(
        ([title, text], index) => p('Heading2', `（${DIGITS[index]}）${title}`) + p('Normal', text)
      )
      .join('');
  const caption = (text) => p('Caption', text, '<w:keepNext/>');
  const body =
    p('Title', k.value('标题', '专项工作名称') + (sample['标题'] ? '' : '进展报告')) +
    p(
      'Subtitle',
      `${k.value('报告单位', '报告单位')}\u3000\u3000${k.value('报告日期', '报告日期')}`
    ) +
    k.info([
      ['报送对象', k.value('报送对象', '单位或会议名称')],
      ['报告周期', k.value('报告周期', '起止日期')],
      ['编制人', k.value('编制人', '姓名')],
      ['审核人', k.value('审核人', '姓名')]
    ]) +
    k.heading('总体进展') +
    k.paragraphs('总体进展', '工作部署依据、计划总量、已完成数量、完成比例及与上期相比的变化') +
    caption('表 1　分类完成情况') +
    k.list(
      '分类完成情况',
      ['工作类别', '计划数量', '已完成', '未完成', '完成比例'],
      [2998, 1575, 1575, 1575, 1575],
      ['工作类别', '数量', '数量', '数量', '%'],
      5,
      { align: ' cccc', total: ['合计', '', '', '', ''] }
    ) +
    k.note(`数据来源：${k.value('数据来源', '台账名称、统计口径及截止日期')}`) +
    k.heading('主要工作及成效') +
    entries('主要工作', [
      ['[工作事项]', '[开展的工作、完成数量及取得的成效]'],
      ['[工作事项]', '[开展的工作、完成数量及取得的成效]'],
      ['[工作事项]', '[开展的工作、完成数量及取得的成效]']
    ]) +
    k.heading('存在的问题') +
    entries('存在问题', [
      ['[问题]', '[具体表现、涉及范围及原因]'],
      ['[问题]', '[具体表现、涉及范围及原因]']
    ]) +
    k.heading('下一步工作安排') +
    k.paragraphs('下一步', '总体完成时限及重点工作') +
    caption('表 2　下一步工作安排') +
    k.list(
      '下一步安排',
      ['序号', '工作内容', '责任单位', '完成时间'],
      [800, 4698, 2100, 1700],
      ['', '工作内容及完成标准', '单位、负责人', '日期'],
      5,
      { align: 'c cc' }
    ) +
    k.heading('需协调解决的事项') +
    k.paragraphs('协调事项', '提请协调的事项、协调单位及期望完成时间；无此类事项的填写“无”') +
    k.heading('附件') +
    k.paragraphs('附件', '附件名称及存放位置');
  return packDocument(body, reportStyles(), numbering);
}

/** 经验材料. A new blank document also takes its styles from this file. */
export function articleWord(sample = {}) {
  const k = kit(sample);
  const section = (title, key, prompt) => k.heading(title) + k.paragraphs(key, prompt);
  const body =
    p('Title', k.value('标题', '标题')) +
    p('Subtitle', `${k.value('作者', '单位、作者')}\u3000\u3000${k.value('日期', '日期')}`) +
    p('Lead', k.value('导语', '概括工作背景、主要做法和成效')) +
    section('背景与问题', '背景与问题', '原有做法、存在的问题及影响，附相关数据') +
    section('主要做法', '主要做法', '按实施顺序说明各项措施、采取该措施的原因及过程中的调整') +
    k.heading('实施成效') +
    k.list(
      '实施成效',
      ['对比项目', '实施前', '实施后', '数据来源'],
      [2600, 2100, 2100, 2498],
      ['项目', '数值', '数值', '来源及统计时间'],
      4,
      { align: ' cc ' }
    ) +
    section('不足与建议', '不足与建议', '成效不明显的环节、推广所需条件及建议的实施步骤') +
    k.note(`参考材料：${k.value('参考材料', '材料名称及存放位置')}`);
  return packDocument(body, reportStyles(), numbering, true);
}
