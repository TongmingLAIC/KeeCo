/** Real writing briefs for every shipped content template and structural theme. */
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import { OFFICE_THEME_VARIANTS } from '../../packages/plugins/src/modules/office/kernel/src/theme-variants.js';

export interface CatalogCase {
  skill: string;
  format: 'docx' | 'pptx' | 'xlsx';
  minutes: number;
  prompt: string;
  sourceFile?: string;
  theme?: string;
  requiredText?: string[] | undefined;
  pages?: number;
  seed?: 'formula-errors';
  scenario?: 'document' | 'research' | 'analysis' | 'meeting' | 'project' | 'presentation';
}
const projectFacts = `以下均为验收用虚构材料，不是公司实际数据。项目名称“知识库试点”，负责人林青，实施人为陈明，接收方王宁。材料为“试点需求记录”，版本1，日期2026年11月12日。范围为整理20篇使用说明，排除系统迁移；预算5000元；周期11月12日至11月30日。截至2026年11月12日已整理12篇，尚有8篇待整理；11月20日开放试用，11月27日完成整改，11月30日验收。验收标准为20篇全部可检索且链接可打开。风险是资料延迟，陈明在11月15日前核对清单。会上王宁同意先试用已完成的12篇，陈明负责补齐其余8篇；新增多语言支持只是建议，尚未批准。变更申请为增加5篇英文说明，增加预算1000元和2天工期，待王宁评估，原基准不变。验收当前待核验，不能写已通过。未提供的细节填“待确认”并说明需要谁确认。`;
const wordTemplates: [string, string, string][] = [
  ['article.docx', '经验分享文章', 'word-report'],
  ['notice.docx', '材料报送通知', 'official-doc'],
  ['request.docx', '经费使用请示', 'official-doc'],
  ['report.docx', '工作进展情况报告', 'official-doc'],
  ['special-report.docx', '专项工作进展报告', 'word-report'],
  ['project-brief.docx', '项目立项书', 'word-report'],
  ['project-plan.docx', '项目实施计划', 'word-report'],
  ['project-minutes.docx', '项目会议纪要', 'word-report'],
  ['project-status.docx', '项目进度周报', 'word-report'],
  ['project-change.docx', '项目变更申请单', 'word-report'],
  ['project-acceptance.docx', '项目验收交接单', 'word-report']
];
export const officeCatalogCases: Record<string, CatalogCase> = {};
for (const [file, name, skill] of wordTemplates) {
  const format = 'docx';
  const official = skill === 'official-doc';
  const subject = official ? '试点工作' : '知识库试点';
  officeCatalogCases[`catalog-${file.replace('.', '-')}`] = {
    skill: `builtin.office.${skill}`,
    format,
    minutes: 30,
    sourceFile: file,
    requiredText: [subject],
    prompt: `不要提问。请用内容模板“${name}”（key=builtin.office.template.${file}，format=${format}）完成一份可交付的${name}。先 listtemplates 选择准确模板，create 后 inspect，沿用现有对象逐处填写。保留所有原有段落、章节、表格及页序，不追加第二套正文，不删除原有结构。所有方括号填空提示必须替换成有意义的内容，表格要逐格填完；未知事实明确写待确认。模板的样式、页眉页脚、母版及版式不修改。\n${projectFacts}\n${official ? '公文材料：发文机关办公室，文号办字〔2026〕12号，签发人林青，主送各部门，署名办公室，成文日期2026年11月12日，抄送项目组，印发机关办公室，印发日期同日。事项“试点工作”：通知各部门在11月15日前提交资料；请示只请求批准试点预算5000元；报告汇报已整理12篇、余8篇和下一步安排，不夹带请示。按当前文种选择对应内容。' : file === 'article.docx' ? '文章只围绕已提供的项目范围、进展与下一步安排展开，不假设背景问题，标题可用“知识库试点的资料整理”。' : '标题沿用当前材料文种；只填写模板既有字段，不追加文章正文；不要把未批准变更写成正式决定。'}\n逐页 render 检查实际分页和可读性，inspect 核对全部填写内容与数字，最后 export。`
  };
}
const presentationCases = [
  {
    file: 'pitch.pptx',
    name: '方案提案',
    pages: 8,
    requiredText: ['海岸挂耳咖啡', '潮线', '灯塔', '600'],
    facts:
      '海岸挂耳咖啡准备首批 400 套六包挂耳礼盒，客户将在门店柜台选稿。A 款「潮线」和 B 款「灯塔」均使用折叠纸盒。按盒体内托、印刷装饰、装配三项看，A 每套分别 6、2、1.5 元，B 分别 7、2.5、1.5 元。总费用不含运费和打样费。设计师周三带两套白样，采购核对隔片、取袋空间和封口，过检后由店长选一款。客户要求先打 A 样，一个工作日内回样。实际签样与量产均待确认。'
  },
  {
    file: 'special-report.pptx',
    name: '季度经营复盘',
    pages: 14,
    requiredText: ['纸间工作室', '春桥图录', '780'],
    facts:
      '纸间工作室上季签收 40 单、本季 44 单。按合同只计入一个报价类型。单页、骑马订、精装三类收入（万元）由 50/30/20 变成 50/35/25，毛利由 16/9/5 变成 15/8/4。金额均不含税。春桥图录精装合同签收 9,000 元。纸料印装、打样、外协插单、运费原估 5,300/500/0/200 元，实记 5,300/800/320/360 元，追加成本共 780 元。没有补收。建议未来四周仅在新精装合同中，将本例的多一轮样、外协插单、增送一批分别另报 400、400、200 元；备选为基础价统一上调 5%。建议销售每周核对流失原因，同期至少 8 份报价后七天签约率比上月低 10 个百分点即暂停。四周后经理核对至少 5 笔签收单、毛利率是否达到 20%，再决定是否延续。试行尚待批准。单笔原因可核对，整季原因仍待抽查。'
  }
];
for (const { file, name, pages, requiredText, facts } of presentationCases) {
  officeCatalogCases[`catalog-${file.replace('.', '-')}`] = {
    skill: 'builtin.office.template-pptx',
    format: 'pptx',
    minutes: 30,
    pages,
    sourceFile: file,
    requiredText,
    prompt: `不要提问。请用内容模板「${name}」（key=builtin.office.template.${file}）完成恰好 ${pages} 页的演示稿。先 listtemplates、create、inspect，保留模板页序和已有版式。以下为此次虚构验收材料。
${facts}
用这些材料填写封面、正文、图注、原生表格和图表，替换全部方括号提示和占位数值。缺少的材料写待确认。按页 render，核对数据与结论，再 export 交付可下载演示稿。`
  };
}

for (const theme of ['briefing', 'launch', 'defense', 'civic', 'studio', 'plain']) {
  for (const format of ['docx', 'pptx', 'xlsx'] as const) {
    officeCatalogCases[`theme-${theme}-${format}`] = {
      skill: `builtin.office.${format === 'pptx' ? 'report-pptx' : format === 'docx' ? 'word-report' : 'excel-table'}`,
      format,
      theme,
      minutes: 20,
      ...(format === 'pptx' ? { pages: 3 } : {}),
      requiredText: format === 'xlsx' ? undefined : ['试点进展', '12', '20'],
      prompt: `不要提问。使用明确指定的主题 ${theme}（默认配色），创建${format}文件“试点进展”。${format === 'xlsx' ? '仅填写以下财务数据，不填其他项目材料。' : '这是虚构验收材料：计划整理20篇文档，已完成12篇，负责人林青，剩余8篇，下一步11月20日前试用。'}${format === 'pptx' ? '恰好三页：试点进展、完成情况、下一步。用 startgeneration 和 generatepage 逐页生成，数字图表可用计划20和完成12。' : format === 'docx' ? '标题为试点进展，写背景、进展、下一步三个小节，每节一个简短完整段落。使用指定主题创建，不选择内容模板。' : '创建财务汇总表：A1=项目、B1=金额；A2=收入、B2=120；A3=成本、B3=45；A4=利润、B4公式=B2-B3；A5=税率、B5=0.1；A6=税后、B6公式=B4*(1-B5)。核对利润75和税后67.5。'} inspect 核对实际内容与主题，render 检查全部页面或工作表，再 export。`
    };
  }
}

function parts(bytes: Uint8Array) {
  return unzipSync(bytes);
}
function text(xml: string): string {
  return [...xml.matchAll(/<(?:w|a):t(?:\s[^>]*)?>([^<]*)<\/(?:w|a):t>/g)]
    .map((m) => m[1])
    .join('\n');
}
/** Content checks complement protected-part hashes and independent rendered review. */
export function checkCatalogFile(task: CatalogCase, bytes: Uint8Array): string[] {
  const entries = parts(bytes);
  const bodies = Object.entries(entries).filter(
    ([n]) => n === 'word/document.xml' || /^ppt\/slides\/slide\d+\.xml$/.test(n)
  );
  // Native chart values live in the chart cache, not in slide text runs.
  // Only include charts actually referenced by a slide, not orphan package parts.
  const chartText = bodies.flatMap(([name, bytes]) => {
    if (!name.startsWith('ppt/slides/')) return [];
    const rels = entries[posix.join(posix.dirname(name), '_rels', `${posix.basename(name)}.rels`)];
    if (!rels) return [];
    const used = new Set(
      [...strFromU8(bytes).matchAll(/<c:chart\b[^>]*\br:id="([^"]+)"/g)].map((m) => m[1])
    );
    return [...strFromU8(rels).matchAll(/<Relationship\s[^>]*\/>/g)].flatMap(([rel]) => {
      const id = rel.match(/\bId="([^"]+)"/)?.[1];
      const target = rel.match(/\bTarget="([^"]+)"/)?.[1];
      if (!id || !used.has(id) || !target || /TargetMode="External"/.test(rel)) return [];
      const chart = entries[posix.normalize(posix.join(posix.dirname(name), target))];
      return chart ? [...strFromU8(chart).matchAll(/<c:v>([^<]*)<\/c:v>/g)].map((m) => m[1]) : [];
    });
  });
  const allText = [...bodies.map(([, b]) => text(strFromU8(b))), ...chartText].join('\n');
  const failures: string[] = [];
  for (const expected of task.requiredText ?? [])
    if (!allText.includes(expected)) failures.push(`缺少任务内容：${expected}`);
  if (task.pages && bodies.length !== task.pages)
    failures.push(`页面数应为 ${task.pages}，实际 ${bodies.length}`);
  if (task.theme) {
    const palette = OFFICE_THEME_VARIANTS[task.theme as keyof typeof OFFICE_THEME_VARIANTS]?.[0];
    const themeXml = Object.entries(entries)
      .filter(
        ([name]) =>
          /(?:^|\/)theme\/theme\d+\.xml$/.test(name) ||
          (task.format === 'xlsx' && name === 'xl/styles.xml')
      )
      .map(([, data]) => strFromU8(data))
      .join('');
    if (
      !palette ||
      ![palette.ink, ...(task.format === 'xlsx' ? [] : [palette.paper]), palette.accent].every(
        (color) => themeXml.includes(color)
      )
    )
      failures.push(`未应用指定主题默认配色：${task.theme}`);
  }
  if (task.sourceFile) {
    const source = parts(
      readFileSync(
        new URL(
          `../../packages/plugins/src/modules/office/kernel/templates/${task.sourceFile}`,
          import.meta.url
        )
      )
    );
    for (const [name, body] of bodies) {
      if (!source[name]) {
        failures.push(`模板新增正文部件：${name}`);
        continue;
      }
      const original = strFromU8(source[name]);
      const current = strFromU8(body);
      const remaining = text(current).match(/\[[^\]\n]+\]/g);
      if (remaining?.length)
        failures.push(
          `${name} 尚有 ${remaining.length} 处模板填空：${remaining.slice(0, 3).join('、')}`
        );
      if (task.format === 'docx') {
        for (const tag of ['tbl', 'tr', 'tc', 'p']) {
          const count = (xml: string) =>
            [...xml.matchAll(new RegExp(`<w:${tag}(?=[\\s>])`, 'g'))].length;
          if (count(original) !== count(current))
            failures.push(`${name} ${tag} 结构改变 ${count(original)}→${count(current)}`);
        }
        const layout = (xml: string) =>
          xml.match(/<w:sectPr\b[\s\S]*?<\/w:sectPr>/g)?.join('') ?? '';
        if (layout(original) !== layout(current)) failures.push('模板页面设置被改动');
      }
    }
    for (const [name, data] of Object.entries(source)) {
      if (
        /^word\/(header|footer)\d+\.xml$/.test(name) &&
        (!entries[name] || strFromU8(data) !== strFromU8(entries[name]!))
      )
        failures.push(`模板页眉页脚被改动：${name}`);
    }
  }
  return failures;
}

// A human-created draft with two wrong formulas is repaired by the actual model.
officeCatalogCases['finished-check-xlsx'] = {
  skill: 'builtin.office.finished-check',
  format: 'xlsx',
  minutes: 20,
  seed: 'formula-errors',
  prompt:
    '请检查并直接修正附带的财务汇总表，已有数字为收入120、成本45、税率0.1，利润应为收入减成本，税后应为利润乘以一减税率。表格里有错误公式。不要新建文档，保留原有输入、标签和样式。找出错误，使用公式修正，不要用常数冒充计算。inspect 和 render 核对修正结果，再导出。'
};

// Each scenario selects its actual recommended skill pins through the public API.
// Artifact checks prove the combined workflow; adoption is recorded separately.
const scenarioBriefs = {
  document: '将下面材料写成给项目组的简洁工作说明，并审校事实、日期和行动要求。',
  research:
    '仅使用下面两份虚构材料，交付带来源对照的调研结论，明确冲突与证据边界：资料A《试点需求记录》2026-11-12，20篇计划、12篇完成；资料B《评审意见》同日，要求先核验可检索性，不能仅凭篇数认定验收通过。不要外部搜索。',
  meeting:
    '将材料整理成会议纪要和后续行动表，分清已决定、建议、待确认。会议日期2026年11月12日；只记录已提供的事实。',
  project:
    '交付一份项目实施安排与进展说明，列出交付物、工作包、责任、日期、风险、待决变更和验收条件。',
  presentation:
    '交付恰好三页PPT：试点进展、完成情况、下一步。使用briefing主题，以事实组织叙事，页内只写短句，检查实际页数和可读性。',
  analysis:
    '交付Excel财务汇总及计算说明：A1=项目、B1=金额；A2=收入、B2=120；A3=成本、B3=45；A4=利润、B4公式=B2-B3；A5=税率、B5=0.1；A6=税后、B6公式=B4*(1-B5)。先核对数据类型、计算口径和缺失值，再写结果；不能以常数替代公式。'
} as const;
for (const scenario of Object.keys(scenarioBriefs) as (keyof typeof scenarioBriefs)[]) {
  const format = scenario === 'analysis' ? 'xlsx' : scenario === 'presentation' ? 'pptx' : 'docx';
  officeCatalogCases[`scenario-${scenario}`] = {
    scenario,
    format,
    minutes: 25,
    skill: `builtin.office.${format === 'xlsx' ? 'excel-table' : format === 'pptx' ? 'report-pptx' : 'word-report'}`,
    ...(format === 'pptx' ? { pages: 3, theme: 'briefing' } : {}),
    requiredText:
      format === 'xlsx'
        ? undefined
        : [scenario === 'presentation' ? '试点进展' : '知识库试点', '12', '20'],
    prompt: `不要提问。${scenarioBriefs[scenario]}\n${projectFacts}\n使用Office文档工具交付可编辑${format}文件，独立inspect核对已保存内容，render检查，再export。不要用项目文件或脚本代替Office文档。`
  };
}
