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

/**
 * Shipped templates carry structure and bracketed prompts only; no sample facts.
 * Tags are search terms, so a renamed template keeps its former names.
 */
export const BUILTIN_CONTENT: Record<string, ContentTemplate> = {
  'weekly.pptx': {
    name: '周例会汇报',
    tags: ['周报', '团队周报', '团队周会简报', '周例会', '产品发布评审'],
    description:
      '周例会用的商务演示稿，共八页：封面、目录、本周结论、已完成事项、进展对比、下周分工、待定事项和结束页。',
    format: 'pptx',
    palette: { ink: '1D2129', paper: 'FFFFFF', accent: '165DFF' },
    pagePurposes: [
      '封面',
      '目录',
      '本周结论',
      '已完成事项',
      '进展对比',
      '下周分工',
      '待定事项',
      '结束'
    ]
  },
  'pitch.pptx': {
    name: '方案提案',
    tags: ['路演', '客户提案', '客户试点提案', '售前方案', '品牌包装提案', '方案提案'],
    description:
      '向客户或决策人提交的方案演示稿，共八页：封面、目录、背景与需求、方案对比、费用估算、实施计划、结论与下一步和结束页。',
    format: 'pptx',
    palette: { ink: '1F2033', paper: 'FFFFFF', accent: '5A4BDA' },
    pagePurposes: [
      '封面',
      '目录',
      '背景与需求',
      '方案对比',
      '费用估算',
      '实施计划',
      '结论与下一步',
      '结束'
    ]
  },
  'special-report.pptx': {
    name: '季度经营复盘',
    tags: ['专项汇报', '专项进展汇报', '工作汇报', '进度汇报', '经营分析', '季度汇报'],
    description:
      '经营复盘用的演示稿，共十四页，分经营概况、分析与举措两章：总体情况、收入与毛利、毛利率变化、重点项目分析、问题与原因、改进措施、下一步计划和会议决定。',
    format: 'pptx',
    palette: { ink: '14213D', paper: 'FFFFFF', accent: '1F4E9C' },
    pagePurposes: [
      '封面',
      '目录',
      '经营概况',
      '总体情况',
      '收入与毛利',
      '毛利率变化',
      '分析与举措',
      '重点项目分析',
      '问题与原因',
      '改进措施',
      '下一步计划',
      '需协调与决策事项',
      '会议决定',
      '结束'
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
    tags: ['专项汇报', '专项报告'],
    description:
      '专项工作的书面进展报告，含总体进展、主要工作及成效、存在问题、下一步安排和需协调事项。',
    format: 'docx',
    palette: { ink: '193C48', paper: 'FFFFFF', accent: '855032' }
  },
  'article.docx': {
    name: '经验分享文章',
    tags: ['通用文章', '经验总结', '案例分享'],
    description:
      '经验分享类文章的结构稿，含导语、背景、做法、效果和反思，并留有署名和参考资料的位置。',
    format: 'docx',
    palette: paper('754B35')
  },
  'project-brief.docx': {
    name: '项目立项书',
    tags: ['项目立项与需求', '需求分析', '立项申请'],
    description: '立项评审用表，含立项背景、项目目标、交付范围、验收标准、风险与假设和启动条件。',
    format: 'docx',
    palette: paper('285568')
  },
  'project-plan.docx': {
    name: '项目实施计划',
    tags: ['项目实施计划', '项目排期', '试点实施计划'],
    description:
      '项目实施计划表，含计划目标、阶段与里程碑、任务分解、资源安排、风险与应对和计划变更。',
    format: 'docx',
    palette: paper('25594F')
  },
  'project-minutes.docx': {
    name: '项目会议纪要',
    tags: ['项目会议纪要', '会议记录', '会议纪要', '项目决议与行动清单'],
    description: '项目会议纪要，记录会议议题、讨论情况、会议决定、待办事项和待定事项。',
    format: 'docx',
    palette: paper('654A70')
  },
  'project-status.docx': {
    name: '项目进度周报',
    tags: ['项目进展报告', '项目周报'],
    description: '项目周报，含总体进度、本期完成、计划完成情况、存在问题和下期计划。',
    format: 'docx',
    palette: paper('345B78')
  },
  'project-change.docx': {
    name: '项目变更申请单',
    tags: ['项目变更申请', '需求变更'],
    description: '项目变更申请表，含变更内容、变更原因、前后对比、影响分析和审批记录。',
    format: 'docx',
    palette: paper('814A27')
  },
  'project-acceptance.docx': {
    name: '项目验收交接单',
    tags: ['项目验收与交接', '项目移交'],
    description: '项目验收与交接用表，含验收范围、验收结果、遗留问题、交接内容和验收结论。',
    format: 'docx',
    palette: paper('355B49')
  },
  'summary.xlsx': {
    name: '月度经营对比表',
    tags: ['汇总表', '经营月报', '收支对比', '门店月度经营对照表'],
    description:
      '按月对比收入、成本和各项费用，自动算出毛利、经营费用合计和经营结余，并留有差异说明栏。',
    format: 'xlsx',
    palette: { ink: '203F40', paper: 'F3F8F6', accent: '28635B' }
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
