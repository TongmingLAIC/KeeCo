/** Block-1 evaluation tasks. Deterministic checks prove structure only. */

export interface OfficeEvaluationTask {
  id: string;
  format: 'pptx' | 'docx' | 'xlsx';
  template: boolean;
  skill: string;
  summary: string;
}

export const officeSkillEvaluationTasks: readonly OfficeEvaluationTask[] = [
  {
    id: 'quarterly-pptx',
    format: 'pptx',
    template: false,
    skill: 'builtin.office.report-pptx',
    summary: '10 页季度汇报，无模板'
  },
  {
    id: 'weekly-template-pptx',
    format: 'pptx',
    template: true,
    skill: 'builtin.office.template-pptx',
    summary: '按周例会汇报模板整理本周进展'
  },
  {
    id: 'notice-docx',
    format: 'docx',
    template: true,
    skill: 'builtin.office.official-doc',
    summary: '公文通知'
  },
  {
    id: 'proposal-docx',
    format: 'docx',
    template: false,
    skill: 'builtin.office.word-report',
    summary: '无模板方案'
  },
  {
    id: 'theme-guide-path',
    format: 'pptx',
    template: false,
    skill: 'builtin.office.theme-guide',
    summary: '一句话选定主题、生成、换主题并存为模板'
  },
  {
    id: 'finance-xlsx',
    format: 'xlsx',
    template: false,
    skill: 'builtin.office.excel-table',
    summary: '财务汇总表'
  },
  {
    id: 'finance-template-xlsx',
    format: 'xlsx',
    template: true,
    skill: 'builtin.office.excel-table',
    summary: '只填写汇总模板输入区域，保留并重算公式'
  }
];

export interface PptCheckInput {
  pages: readonly { title: string; body: string; overflow: boolean }[];
  plannedPages: number;
}

export interface DocxCheckInput {
  blocks: readonly { style: string; text: string }[];
  plannedHeadings: readonly string[];
}

export interface XlsxCheckInput {
  formulas: readonly { cell: string; formula: string; recalculated: number | null }[];
  expected: readonly { cell: string; value: number }[];
  overwrittenFormulaCells: readonly string[];
}

export function pptStructureFailures(input: PptCheckInput): string[] {
  const failures: string[] = [];
  if (input.pages.length !== input.plannedPages)
    failures.push(`页数 ${input.pages.length} 与计划 ${input.plannedPages} 不一致`);
  input.pages.forEach((page, index) => {
    if (page.overflow) failures.push(`第 ${index + 1} 页溢出`);
    if (page.title.trim() === '' && page.body.trim() === '')
      failures.push(`第 ${index + 1} 页为空`);
  });
  return failures;
}

export function docxStructureFailures(input: DocxCheckInput): string[] {
  const headings = input.blocks
    .filter((block) => block.style === 'Title' || block.style.startsWith('Heading'))
    .map((block) => block.text);
  const failures: string[] = [];
  if (headings.join('\n') !== input.plannedHeadings.join('\n'))
    failures.push('标题结构与计划不一致');
  if (input.blocks.every((block) => block.text.trim() === '')) failures.push('正文为空');
  return failures;
}

import { isTemplateStylePart } from '@keeco/office-kernel';

/** Digests are hex or sha256-prefixed strings. A changed theme, master, layout or style part fails. */
export function templatePartFailures(
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>
): string[] {
  const names = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  const failures: string[] = [];
  for (const name of names) {
    if (!isTemplateStylePart(name)) continue;
    if (before[name] !== after[name]) failures.push(`样式部件 ${name} 被改动`);
  }
  return failures;
}

export function xlsxStructureFailures(input: XlsxCheckInput): string[] {
  const failures: string[] = [];
  if (input.overwrittenFormulaCells.length > 0)
    failures.push(`公式格被覆盖：${input.overwrittenFormulaCells.join(',')}`);
  for (const expected of input.expected) {
    const actual = input.formulas.find((formula) => formula.cell === expected.cell);
    if (!actual || actual.formula.trim() === '') failures.push(`${expected.cell} 缺少公式`);
    else if (actual.recalculated !== expected.value)
      failures.push(
        `${expected.cell} 重算结果 ${String(actual.recalculated)} 与 ${expected.value} 不一致`
      );
  }
  return failures;
}
