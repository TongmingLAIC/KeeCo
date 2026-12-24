import { automationCreatorTools } from '@keeco/automation/creator';
import type { ToolApprovalPolicy } from '../../../composition/tool-approval.js';

const policy: ToolApprovalPolicy = {
  module: 'automation',
  validate(name, args, schemaErrors) {
    const declaration = automationCreatorTools.find((tool) => tool.id === name);

    const parsed = declaration?.schema.safeParse(args);
    const semanticErrors =
      parsed && !parsed.success
        ? parsed.error.issues.map((issue) => `${issue.path.join('.') || '参数'}: ${issue.message}`)
        : [];
    const errors = [...new Set([...schemaErrors, ...semanticErrors])];
    if (errors.length)
      return {
        kind: 'deny',
        reason: `自动化参数不完整或无效，请修改后重试：${errors.slice(0, 8).join('；')}`,
        info: { name: 'AutomationInputError', code: 'AUTOMATION_INPUT_INVALID' }
      };
  },
  normalize(tool, args) {
    let normalized = args as Record<string, unknown>;
    const task = normalized['task'];
    if (
      tool === 'automation.create' &&
      task &&
      typeof task === 'object' &&
      !Array.isArray(task) &&
      (task as Record<string, unknown>)['unattendedResearch'] === false
    ) {
      const { unattendedResearch: _default, ...rest } = task as Record<string, unknown>;
      normalized = { ...normalized, task: rest };
    }

    return normalized;
  },
  preventRepeat(tool) {
    if (tool !== 'automation.create') return;
    return (prior) => {
      return prior === 'match'
        ? {
            kind: 'deny',
            reason: '该自动化已创建；如需再次创建，请明确提出。',
            info: { name: 'AutomationDuplicateError', code: 'AUTOMATION_DUPLICATE_CREATE' }
          }
        : {
            kind: 'deny',
            reason: '无法核验此前的创建记录，请检查任务列表后重新提出。',
            info: {
              name: 'AutomationHistoryError',
              code: 'AUTOMATION_CREATE_HISTORY_UNREADABLE'
            }
          };
    };
  }
};
export default { order: 0, value: policy };
