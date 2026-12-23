import type { TemplateRow } from './TemplatesSection';

export type TemplateScene = 'report' | 'project' | 'business' | 'admin';

interface TemplateInfo {
  scenes: readonly TemplateScene[];
  subtitle: string;
  prompt: string;
  colors: [start: string, end: string, ink?: string];
  slides?: readonly number[];
  portrait?: boolean;
}

const designs: Record<string, TemplateInfo> = {
  'weekly.pptx': {
    scenes: ['report'],
    subtitle: '进展汇总与下周计划',
    prompt: '请根据本周的工作记录，整理项目进展、关键指标和下周计划。',
    colors: ['2558D6', '689CF6'],
    slides: [2, 4, 5]
  },
  'project-minutes.docx': {
    scenes: ['project'],
    subtitle: '会议决议与行动清单',
    prompt: '请从会议记录中提取各议题的结论、负责人和截止时间。',
    colors: ['E6DEFA', 'F3EAFE', '7153BD']
  },
  'summary.xlsx': {
    scenes: ['business'],
    subtitle: '收支对比与预算执行',
    prompt: '请汇总本月收入、成本和费用，计算预算完成率及同比、环比变化。',
    colors: ['047965', '47AE93']
  },
  'pitch.pptx': {
    scenes: ['project'],
    subtitle: '需求分析与方案比选',
    prompt: '请根据客户需求整理方案、实施计划和报价，标明需要确认的事项。',
    colors: ['EA5723', 'FDA255'],
    slides: [4, 5, 7]
  },
  'project-schedule.xlsx': {
    scenes: ['project'],
    subtitle: '阶段排期与进度跟踪',
    prompt: '请根据项目计划拆分任务，列出负责人、起止日期和工期。',
    colors: ['E0F3FB', 'B8E1ED', '117F9C']
  },
  'special-report.pptx': {
    scenes: ['report', 'business'],
    subtitle: '关键指标与季度复盘',
    prompt: '请对比本季度经营数据与目标，分析偏差并列出下季度改进措施。',
    colors: ['0C6854', '539D75'],
    slides: [2, 3, 5]
  },
  'project-brief.docx': {
    scenes: ['project'],
    subtitle: '立项依据与费用预算',
    prompt: '请整理立项理由、交付成果、验收标准和费用预算。',
    colors: ['D1E0F8', 'ECF4FF', '365AA0']
  },
  'project-status.docx': {
    scenes: ['report', 'project'],
    subtitle: '里程碑与风险跟踪',
    prompt: '请整理里程碑完成情况、本周进展、风险与下周计划。',
    colors: ['F6D6BD', 'FFF0DA', '9D5941']
  },
  'task-ledger.xlsx': {
    scenes: ['project'],
    subtitle: '任务分工与状态统计',
    prompt: '请提取工作任务，按部门、负责人和状态整理台账。',
    colors: ['6151B4', 'A299E4']
  },
  'notice.docx': {
    scenes: ['admin'],
    subtitle: '报送要求与时间安排',
    prompt: '请整理报送材料清单、报送方式和截止时间，起草正式通知。',
    colors: ['F9D5D1', 'FFF0EE', 'B54440']
  },
  'project-plan.docx': {
    scenes: ['project'],
    subtitle: '任务分解与人员安排',
    prompt: '请按里程碑拆分任务，安排时间、职责与风险应对措施。',
    colors: ['CEE4FA', 'EBF5FF', '2E68B7']
  },
  'expense-claim.xlsx': {
    scenes: ['admin'],
    subtitle: '费用明细与合计',
    prompt: '请按票据日期和费用类型录入报销明细，并核对合计金额。',
    colors: ['CBE6D7', 'ECF6D7', '427559'],
    portrait: true
  },
  'project-acceptance.docx': {
    scenes: ['project'],
    subtitle: '交付成果与验收结论',
    prompt: '请按交付清单核对验收标准，汇总遗留问题与验收结论。',
    colors: ['CEE0F8', 'EBF3FD', '385182']
  },
  'article.docx': {
    scenes: ['report'],
    subtitle: '关键做法与成效对比',
    prompt: '请梳理背景、关键做法和成效，写一篇可以分享的经验总结。',
    colors: ['FAE1B4', 'FAF4E4', '995E20']
  },
  'project-change.docx': {
    scenes: ['project'],
    subtitle: '变更说明与影响分析',
    prompt: '请梳理调整前后的差异，并说明对项目进度、费用和交付范围的影响。',
    colors: ['C6E7E3', 'E7F5F5', '246F73']
  },
  'request.docx': {
    scenes: ['admin'],
    subtitle: '支出缘由与费用测算',
    prompt: '请根据费用明细说明支出缘由、费用测算和需要批准的事项。',
    colors: ['FCDCD9', 'FEF1E9', 'A13B39']
  },
  'special-report.docx': {
    scenes: ['report'],
    subtitle: '主要成效与后续安排',
    prompt: '请汇总专项工作成果、存在的问题和下一步安排。',
    colors: ['E1D8F3', 'F1EEFB', '65518F']
  },
  'report.docx': {
    scenes: ['report', 'admin'],
    subtitle: '工作进展与未结事项',
    prompt: '请汇报当前工作进展、未结事项和后续安排。',
    colors: ['F3CFC6', 'FCEFDF', 'AE3832']
  }
};

const catalog = new Map(
  Object.entries(designs).map(([file, info], order) => [
    `builtin.office.template.${file}`,
    { ...info, order }
  ])
);

function builtIn(row: TemplateRow) {
  return row.origin === 'builtin' && row.key ? catalog.get(row.key) : undefined;
}

export function compareTemplates(a: TemplateRow, b: TemplateRow) {
  return (builtIn(a)?.order ?? catalog.size) - (builtIn(b)?.order ?? catalog.size);
}

const uploadColors: Record<TemplateRow['format'], TemplateInfo['colors']> = {
  pptx: ['2E4EC9', '2E4EC9'],
  docx: ['EDE3FC', 'EDE3FC', '694390'],
  xlsx: ['D3F0E4', 'D3F0E4', '146856']
};

export function templateInfo(row: TemplateRow): TemplateInfo {
  return (
    builtIn(row) ?? {
      scenes: [],
      subtitle: row.description ?? '',
      prompt: '请根据我提供的资料，按模板的结构和格式整理内容。',
      colors: uploadColors[row.format]
    }
  );
}
