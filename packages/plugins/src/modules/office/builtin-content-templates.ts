import type { OfficeTemplateFormat, OfficeTemplateSummary } from '@keeco/office';

interface ContentTemplate {
  name: string;
  description: string;
  tags: string[];
  format: OfficeTemplateFormat;
  palette: NonNullable<OfficeTemplateSummary['palette']>;
  pagePurposes?: string[];
  /** New documents may not add or remove paragraphs and table rows. Word only; off by default. */
  fixedStructure?: boolean;
}

const paper = (accent: string) => ({ ink: '000000', paper: 'FFFFFF', accent });
const letterhead = paper('FF0000');
const plain = paper('000000');
const workbook = { ink: '1F2937', paper: 'FFFFFF', accent: '3B7DD8' };

/**
 * Shipped templates carry structure, usual row labels and bracketed prompts; no sample facts.
 * Tags are search terms, so a renamed template keeps its former names.
 */
export const BUILTIN_CONTENT: Record<string, ContentTemplate> = {
  'weekly.pptx': {
    name: '周例会汇报',
    tags: ['周报', '部门周报', '团队周报', '团队周会简报', '周例会', '项目周报', '产品发布评审'],
    description:
      '部门周例会使用，共八页：上周待办完成情况、项目进展总表、重点项目进展、关键指标、人力投入、下周计划、风险与协调事项。',
    format: 'pptx',
    palette: { ink: '1F2A3D', paper: 'FFFFFF', accent: '2F6FDE' },
    pagePurposes: [
      '封面',
      '上周待办完成情况',
      '项目进展总表',
      '重点项目进展',
      '关键指标',
      '人力投入情况',
      '下周工作计划',
      '风险与协调事项'
    ]
  },
  'pitch.pptx': {
    name: '方案提案',
    tags: ['合作方案', '客户提案', '售前方案', '投标方案', '路演', '客户试点提案', '品牌包装提案'],
    description:
      '向客户提交合作方案使用，共十二页：方案摘要、现状与需求、总体架构、流程变化、方案比选、实施计划、团队、报价、风险与下一步。',
    format: 'pptx',
    palette: { ink: '1D2B36', paper: 'FFFFFF', accent: '0E86B4' },
    pagePurposes: [
      '封面',
      '方案摘要',
      '现状与问题',
      '需求与应答',
      '总体架构',
      '流程变化',
      '方案比选',
      '实施计划',
      '项目团队',
      '报价明细',
      '风险与保障',
      '下一步'
    ]
  },
  'special-report.pptx': {
    name: '季度经营分析报告',
    tags: [
      '季度经营复盘',
      '经营分析',
      '季度汇报',
      '月度经营分析',
      '专项汇报',
      '专项进展汇报',
      '工作汇报',
      '进度汇报'
    ],
    description:
      '季度或月度经营分析会使用，共十二页：经营结论、主要指标、收入与毛利、利润变动、费用执行、现金流与应收、上季决议、问题、目标与决策事项。',
    format: 'pptx',
    palette: { ink: '1F2B2A', paper: 'FFFFFF', accent: '17916B' },
    pagePurposes: [
      '封面',
      '经营结论',
      '主要指标完成情况',
      '收入完成情况',
      '分业务收入与毛利',
      '利润变动因素',
      '费用执行情况',
      '现金流与应收账款',
      '上季度决议执行情况',
      '主要问题及原因',
      '下季度目标与措施',
      '提请决策事项'
    ]
  },
  'notice.docx': {
    name: '材料报送通知',
    tags: ['公文通知', '征集材料'],
    description: '用于向各单位布置材料报送工作，按公文格式排版，含报送内容、报送方式和核对安排。',
    format: 'docx',
    palette: letterhead
  },
  'request.docx': {
    name: '经费使用请示',
    tags: ['公文请示', '经费申请', '预算申请'],
    description: '用于申请经费，按公文格式排版，写明支出缘由、费用测算和请示事项。',
    format: 'docx',
    palette: letterhead
  },
  'report.docx': {
    name: '工作进展情况报告',
    tags: ['公文报告', '情况报告'],
    description: '用于向上级报告工作进展，按公文格式排版，含办理情况、未结事项和后续安排。',
    format: 'docx',
    palette: letterhead
  },
  'special-report.docx': {
    name: '专项工作进展报告',
    tags: ['专项汇报', '专项报告', '工作报告'],
    description:
      '专项工作的书面进展报告，含总体进展、主要工作及成效、存在的问题、下一步工作安排、需协调解决的事项和附件。',
    format: 'docx',
    palette: plain
  },
  'article.docx': {
    name: '经验分享文章',
    tags: ['通用文章', '经验总结', '案例分享'],
    description: '用于总结和推广工作经验，含背景与问题、主要做法、实施成效对比表、不足与建议。',
    format: 'docx',
    palette: plain
  },
  'project-brief.docx': {
    name: '项目立项申请书',
    tags: ['项目立项书', '项目立项与需求', '需求分析', '立项申请'],
    description:
      '用于申请立项，含立项理由、交付成果与验收标准、费用预算、项目组成员、主要风险和审批意见。',
    format: 'docx',
    palette: plain
  },
  'project-plan.docx': {
    name: '项目实施计划',
    tags: ['项目排期', '试点实施计划', '横道图', '甘特图'],
    description:
      '用于安排项目实施，含阶段与里程碑、任务分解、按周横道图、人员与职责、沟通与变更、风险与应对。',
    format: 'docx',
    palette: plain
  },
  'project-minutes.docx': {
    name: '项目会议纪要',
    tags: ['会议记录', '会议纪要', '项目决议与行动清单'],
    description: '用于记录项目会议，含上次会议事项落实情况、议题与结论、待办事项和待定事项。',
    format: 'docx',
    palette: plain
  },
  'project-status.docx': {
    name: '项目进度周报',
    tags: ['项目进展报告', '项目周报'],
    description: '用于每周报告项目进度，含总体进度、里程碑、本周完成情况、问题与风险和下周计划。',
    format: 'docx',
    palette: plain
  },
  'project-change.docx': {
    name: '项目变更申请单',
    tags: ['项目变更申请', '需求变更'],
    description:
      '用于申请变更范围、进度或费用，含变更说明、变更前后对比、影响、审批意见和执行确认。',
    format: 'docx',
    palette: plain
  },
  'project-acceptance.docx': {
    name: '项目验收报告',
    tags: ['项目验收交接单', '项目验收与交接', '项目移交'],
    description:
      '用于项目验收和移交，含交付成果验收、目标达成情况、遗留问题、资料与权限移交和验收结论。',
    format: 'docx',
    palette: plain
  },
  'summary.xlsx': {
    name: '月度经营分析表',
    tags: ['月度经营对比表', '经营月报', '收支对比', '汇总表', '预算执行', '门店月度经营对照表'],
    description:
      '填写收入、成本和费用后，自动计算毛利、经营利润、预算完成率、环比和同比；另附全年趋势表及图表。',
    format: 'xlsx',
    palette: workbook
  },
  'project-schedule.xlsx': {
    name: '项目进度计划表',
    tags: ['甘特图', '横道图', '项目排期', '进度表'],
    description: '填写任务的开始和完成日期后，自动计算工期并生成按周显示的进度条，可覆盖十六周。',
    format: 'xlsx',
    palette: workbook
  },
  'task-ledger.xlsx': {
    name: '工作任务台账',
    tags: ['任务清单', '督办台账', '待办清单', '工作台账'],
    description: '用于登记和督办工作任务，可按部门、责任人和状态筛选，自动统计各状态数量及完成率。',
    format: 'xlsx',
    palette: workbook
  },
  'expense-claim.xlsx': {
    name: '费用报销单',
    tags: ['差旅报销', '报销单', '费用报销'],
    description:
      '用于填报差旅和日常费用，自动合计单据张数、金额及应付金额，A4 单页打印并附签字栏。',
    format: 'xlsx',
    palette: workbook
  }
};

const legacyReportPurposes = [
  '封面',
  '总体情况',
  '工作目标与范围',
  '目标完成情况',
  '重点任务进展',
  '主要做法与成效',
  '问题与风险',
  '下一步安排',
  '需协调与决策事项',
  '数据与材料来源'
];
const firstCatalogPurposes: Record<string, readonly string[]> = {
  'weekly.pptx': ['封面', '本周结论', '已交付事项', '指标对比', '下周分工', '待定事项'],
  'pitch.pptx': ['封面', '客户现状', '试点方案', '样本结果', '实施与验收', '待确认条件']
};

/** Older manifests stored a single purpose per page, without its source. */
export function isLegacyShippedPurpose(
  filename: string,
  hasCatalogCopy: boolean,
  index: number,
  purpose: string
): boolean {
  if (filename === 'special-report.pptx') {
    // A catalog upgrade could retain the original report topics along with its new name.
    return (
      legacyReportPurposes[index] === purpose ||
      (hasCatalogCopy && index === 5 && purpose === '验收方法')
    );
  }
  // The original weekly and pitch manifests had no shipped topics until catalog copy was added.
  return hasCatalogCopy && firstCatalogPurposes[filename]?.[index] === purpose;
}
