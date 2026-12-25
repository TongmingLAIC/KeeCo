import type { ApprovalHistoryIndex } from '@keeco/shared/pluginUI/timelinePresentation';
import { z } from 'zod';
import type { SessionItemView } from '@keeco/contracts';
import { record, decodeCallValue, textOf } from '@keeco/shared/pluginUI/callValues';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { ApprovalRequest } from '@keeco/shared/pluginUI/permissionControl';

type ReviewIdentifiers = NonNullable<ApprovalRequest['reviewIdentifiers']>;

/** Only use a successful receipt from this session as evidence of a task or agent name. */
function automationOutput(item: SessionItemView, sessionId: string, tool: string) {
  const payload = record(item.payload);
  if (
    item.kind !== 'call' ||
    item.sessionId !== sessionId ||
    payload?.tool !== tool ||
    !['succeeded', 'completed', 'ok'].includes(String(payload.status).toLowerCase())
  )
    return undefined;
  const receipt = record(decodeCallValue(payload.receipt ?? payload.detail));
  const output = record(decodeCallValue(receipt?.output));
  if (output?.isError === true) return undefined;
  return output && typeof output.isError === 'boolean' && Object.hasOwn(output, 'value')
    ? record(decodeCallValue(output.value))
    : output;
}

const createdTaskReceipt = z.object({
  saved: z.literal(true),
  task: z.object({ id: z.uuidv7().regex(/^[0-9a-f-]+$/) })
});

export function createdAutomationTaskId(items: readonly SessionItemView[], sessionId: string) {
  for (const item of [...items].reverse()) {
    const output = automationOutput(item, sessionId, 'automation.create');
    const receipt = createdTaskReceipt.safeParse(output);
    if (receipt.success) return receipt.data.task.id;
  }
  return undefined;
}

function automationTaskName(
  item: SessionItemView,
  items: readonly SessionItemView[],
  input: Record<string, unknown>
) {
  if (typeof input.taskId !== 'string' || typeof input.expectedDefinitionDigest !== 'string')
    return undefined;
  for (const previous of [...items].reverse()) {
    for (const tool of [
      'automation.get',
      'automation.list',
      'automation.create',
      'automation.update',
      'automation.pause',
      'automation.resume'
    ]) {
      const output = automationOutput(previous, item.sessionId, tool);
      const candidates = [output?.task, ...(Array.isArray(output?.tasks) ? output.tasks : [])];
      for (const candidate of candidates) {
        const task = record(candidate);
        if (
          task?.id === input.taskId &&
          task.definitionDigest === input.expectedDefinitionDigest &&
          typeof task.name === 'string' &&
          task.name.trim()
        )
          return task.name;
      }
    }
  }
  return undefined;
}

function automationAgent(
  item: SessionItemView,
  items: readonly SessionItemView[],
  agentId: unknown,
  identifiers: ReviewIdentifiers
) {
  if (typeof agentId !== 'string') return undefined;
  for (const previous of [...items].reverse()) {
    const output = automationOutput(previous, item.sessionId, 'automation.catalog');
    if (!Array.isArray(output?.agents)) continue;
    const agent = output.agents.map(record).find((value) => value?.agentId === agentId);
    if (typeof agent?.name === 'string' && agent.name.trim())
      return interfaceCopy('执行智能体：{{v0}}', { v0: agent.name });
  }
  identifiers.push({ label: interfaceCopy('执行智能体'), value: agentId });
  return interfaceCopy('执行智能体名称无法确认');
}

function automationResources(
  item: SessionItemView,
  items: readonly SessionItemView[],
  value: unknown,
  identifiers: ReviewIdentifiers
): string[] {
  if (!Array.isArray(value)) return [];
  const catalog = [...items]
    .reverse()
    .map((previous) => automationOutput(previous, item.sessionId, 'automation.catalog'))
    .find((output) => Array.isArray(output?.resources));
  return value.map((entry) => {
    const ref = record(entry);
    const choice =
      Array.isArray(catalog?.resources) &&
      catalog.resources.map(record).find((row) => {
        const candidate = record(row?.ref);
        return candidate && ref && candidate.id === ref.id && candidate.provider === ref.provider;
      });
    if (choice && typeof choice.name === 'string' && choice.name.trim())
      return interfaceCopy('插件方案：{{v0}}', { v0: choice.name });
    identifiers.push({ label: interfaceCopy('插件方案'), value: exactValue(entry) });
    return interfaceCopy('插件方案名称无法确认');
  });
}

function exactValue(value: unknown): string {
  return typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));
}

/** Show every supplied schedule field, including future fields the client does not yet know. */
function automationSchedule(value: unknown): string[] {
  const schedule = record(value);
  if (!schedule) return [interfaceCopy('计划：{{v0}}', { v0: exactValue(value) })];
  const labels: Record<string, string> = {
    kind: '频率',
    weekdays: '星期',
    time: '时间',
    timezone: '时区',
    dayOfMonth: '每月日期',
    runAt: '执行时间',
    source: '变更来源',
    resource: '监测资源',
    initialCursor: '起始位置'
  };
  const kinds: Record<string, string> = {
    once: '一次性',
    daily: '每天',
    weekly: '每周',
    monthly: '每月',
    change: '变更触发'
  };
  const weekdays = ['日', '一', '二', '三', '四', '五', '六'];
  return Object.entries(schedule).map(([key, field]) => {
    const display =
      key === 'kind' && typeof field === 'string'
        ? (kinds[field] ?? interfaceCopy('其他频率'))
        : key === 'weekdays' && Array.isArray(field)
          ? field
              .map((day) =>
                Number.isInteger(day) && weekdays[day as number]
                  ? `周${weekdays[day as number]}`
                  : exactValue(day)
              )
              .join('、')
          : exactValue(field);
    return `${labels[key] ? interfaceCopy(labels[key]) : key}：${display}`;
  });
}

function automationChanges(
  changes: unknown,
  item: SessionItemView,
  items: readonly SessionItemView[],
  identifiers: ReviewIdentifiers
): string[] {
  const fields = record(changes);
  if (!fields) return [interfaceCopy('修改内容无法读取：{{v0}}', { v0: exactValue(changes) })];
  return Object.entries(fields).flatMap(([key, value]) => {
    if (key === 'resources') return automationResources(item, items, value, identifiers);
    if (key === 'schedule') return automationSchedule(value);
    if (key === 'agentId')
      return [
        automationAgent(item, items, value, identifiers) ?? interfaceCopy('执行智能体名称无法确认')
      ];
    const labels: Record<string, string> = { name: '新名称', prompt: '任务内容' };
    return [`${labels[key] ? interfaceCopy(labels[key]) : key}：${exactValue(value)}`];
  });
}

export function automationApproval(
  tool: unknown,
  input: unknown,
  item: SessionItemView,
  items: readonly SessionItemView[]
) {
  const reviewIdentifiers: ReviewIdentifiers = [];
  if (
    ['automation.update', 'automation.pause', 'automation.resume', 'automation.delete'].includes(
      String(tool)
    )
  ) {
    const fields = record(input) ?? {};
    const name = automationTaskName(item, items, fields);
    if (!name && typeof fields.taskId === 'string')
      reviewIdentifiers.push({ label: interfaceCopy('定时任务'), value: fields.taskId });
    const changes =
      tool === 'automation.update'
        ? automationChanges(fields.changes, item, items, reviewIdentifiers)
        : [];
    const action = {
      'automation.update': '修改定时任务',
      'automation.pause': '暂停定时任务',
      'automation.resume': '恢复定时任务',
      'automation.delete': '删除定时任务'
    }[String(tool)]!;
    const reason = {
      'automation.update': '',
      'automation.pause':
        '暂停后不再安排新运行，并请求取消正在执行的运行；取消请求不代表已经停止。',
      'automation.resume': '恢复后按已保存的内容和时间运行，执行时仍需校验智能体和权限。',
      'automation.delete':
        '删除后不再安排新运行，保留已有运行记录，并请求取消正在执行的运行；取消请求不代表已经停止。'
    }[String(tool)]!;
    return {
      inheritMode: true,
      action: interfaceCopy(action),
      ...(name ? { target: name } : {}),
      category: 'tool',
      reason: interfaceCopy(reason),
      changes: name ? changes : [interfaceCopy('任务名称无法确认'), ...changes],
      ...(reviewIdentifiers.length ? { reviewIdentifiers } : {}),
      more: 0
    };
  }
  const task = tool === 'automation.create' ? record(record(input)?.task) : null;
  if (task) {
    const agent = automationAgent(item, items, task.agentId, reviewIdentifiers);
    const resources = automationResources(item, items, task.resources, reviewIdentifiers);
    const consent = record(task.researchConsent);
    const sources = Array.isArray(consent?.sources)
      ? consent.sources
          .map((source) => {
            const value = record(source);
            return `${textOf(value?.url)}（${value?.scope === 'prefix' ? interfaceCopy('目录及下属页面') : interfaceCopy('仅此页面')}）`;
          })
          .join('；')
      : '';
    return {
      inheritMode: false,
      action: interfaceCopy('创建定时任务'),
      target: textOf(task.name),
      category: 'tool',
      reason: interfaceCopy(
        '批准后将启用以下计划。结果保存在产品内，不开启外部发送；未来运行尚未发生。'
      ),
      changes: [
        ...automationSchedule(task.schedule),
        interfaceCopy('本期范围与要求：{{v0}}', { v0: textOf(task.prompt) }),
        ...(agent ? [agent] : []),
        ...resources,
        interfaceCopy('允许读取：{{v0}}', {
          v0:
            sources ||
            interfaceCopy(
              Array.isArray(task.resources)
                ? '按插件方案配置，执行中按需请求批准'
                : '按智能体配置，执行中按需请求批准'
            )
        }),
        task.unattendedResearch === true
          ? interfaceCopy('权限：仅以上明确来源{{v0}}可无人值守执行；范围变化须重新确认。', {
              v0: consent?.htmlReports === true ? interfaceCopy('与站内 HTML 保存') : ''
            })
          : interfaceCopy('权限：工具执行仍按请求批准规则处理。')
      ],
      ...(reviewIdentifiers.length ? { reviewIdentifiers } : {}),
      more: 0
    };
  }
}

export const scheduledTaskOrigin = 'scheduled-task';
export const automationTaskOrigins = { [scheduledTaskOrigin]: 'ordinary' } as const;

const AUTOMATION_TASK_LOOKUP_TOOLS = new Set([
  'automation.get',
  'automation.list',
  'automation.create',
  'automation.update',
  'automation.pause',
  'automation.resume'
]);
const AUTOMATION_MUTATING_TASK_TOOLS = new Set([
  'automation.update',
  'automation.pause',
  'automation.resume',
  'automation.delete'
]);

export function createAutomationApprovalIndex(): ApprovalHistoryIndex {
  const latestAutomationTaskByKey = new Map<string, SessionItemView>();
  const latestAutomationAgentByKey = new Map<string, SessionItemView>();
  const latestAutomationResourcesBySession = new Map<string, SessionItemView>();
  return {
    add(item) {
      const payload = record(item.payload);
      const tool = typeof payload?.tool === 'string' ? payload.tool : undefined;
      if (tool && AUTOMATION_TASK_LOOKUP_TOOLS.has(tool)) {
        const output = automationOutput(item, item.sessionId, tool);
        if (output) {
          const candidates = [output.task, ...(Array.isArray(output.tasks) ? output.tasks : [])];
          for (const candidate of candidates) {
            const task = record(candidate);
            if (
              typeof task?.id === 'string' &&
              typeof task.definitionDigest === 'string' &&
              typeof task.name === 'string' &&
              task.name.trim()
            ) {
              latestAutomationTaskByKey.set(
                `${item.sessionId}\0${task.id}\0${task.definitionDigest}`,
                item
              );
            }
          }
        }
      }

      if (tool === 'automation.catalog') {
        const output = automationOutput(item, item.sessionId, tool);
        if (Array.isArray(output?.agents)) {
          for (const entry of output.agents) {
            const agent = record(entry);
            if (
              typeof agent?.agentId === 'string' &&
              typeof agent.name === 'string' &&
              agent.name.trim()
            ) {
              latestAutomationAgentByKey.set(`${item.sessionId}\0${agent.agentId}`, item);
            }
          }
        }
        if (Array.isArray(output?.resources)) {
          latestAutomationResourcesBySession.set(item.sessionId, item);
        }
      }
    },
    get hasEntries() {
      return (
        latestAutomationTaskByKey.size > 0 ||
        latestAutomationAgentByKey.size > 0 ||
        latestAutomationResourcesBySession.size > 0
      );
    },
    references(item, input, pushRef) {
      const payload = record(item.payload);
      const tool = typeof payload?.tool === 'string' ? payload.tool : undefined;
      if (tool && (tool === 'automation.create' || AUTOMATION_MUTATING_TASK_TOOLS.has(tool))) {
        const viewInput = record(input());
        if (AUTOMATION_MUTATING_TASK_TOOLS.has(tool) && viewInput) {
          if (
            typeof viewInput.taskId === 'string' &&
            typeof viewInput.expectedDefinitionDigest === 'string'
          ) {
            pushRef(
              latestAutomationTaskByKey.get(
                `${item.sessionId}\0${viewInput.taskId}\0${viewInput.expectedDefinitionDigest}`
              )
            );
          }
          if (tool === 'automation.update') {
            const changes = record(viewInput.changes);
            if (typeof changes?.agentId === 'string') {
              pushRef(latestAutomationAgentByKey.get(`${item.sessionId}\0${changes.agentId}`));
            }
            if (Array.isArray(changes?.resources)) {
              pushRef(latestAutomationResourcesBySession.get(item.sessionId));
            }
          }
        } else if (tool === 'automation.create') {
          const task = record(viewInput?.task);
          if (task) {
            if (typeof task.agentId === 'string') {
              pushRef(latestAutomationAgentByKey.get(`${item.sessionId}\0${task.agentId}`));
            }
            if (Array.isArray(task.resources)) {
              pushRef(latestAutomationResourcesBySession.get(item.sessionId));
            }
          }
        }
      }
    }
  };
}
