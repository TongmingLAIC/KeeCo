import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { automationSignalSourceLabel, todoWallTime } from '@keeco/contracts';
import { defaultScheduleTimezone } from './automationTimezones';
import type {
  AutomationPermission,
  AutomationRun,
  AutomationSchedule,
  AutomationSource as AutomationSourceWire,
  AutomationTask as AutomationTaskWire,
  AutomationTaskRequest
} from '@keeco/plugins/automation/client/api';

/**
 * View model for the workspace automation surface, plus the mapping to the
 * platform contract. The wire shape uses stable enum values and an explicit
 * timezone; the UI keeps the labels people read.
 */

export type PermissionMode = '请求批准' | '帮我批准' | '完全访问' | '限定来源研究';
export type FrequencyKind = 'daily' | 'weekly' | 'monthly' | 'once' | 'change';
export type AutomationSource = 'manual' | 'conversation' | 'agent_authored';

export interface AutomationFrequency {
  kind: FrequencyKind;
  source?: string;
  resource?: string;
  time: string;
  weekdays?: number[];
  dayOfMonth?: number;
  runAt?: string;
  timezone?: string;
}

export interface AutomationTask {
  projectId?: string;
  observation?: { status: 'waiting' | 'checking' | 'unavailable'; checkedAt?: string };
  id: string;
  name: string;
  prompt: string;
  agentId?: string;
  agentName?: string;
  resources?: AutomationTaskWire['resources'];
  resourceNames?: string[];
  modelId: string;
  permission: PermissionMode;
  frequency: AutomationFrequency;
  enabled: boolean;
  source: AutomationSource;
  creationSession?: AutomationTaskWire['creationSession'];
  /** 2026-11 自动化设计: 完成后通知,映射 wire 的 notifyOnCompletion。 */
  notifyOnCompletion: boolean;
  createdAt: string;
  updatedAt: string;
  nextDueAt?: string;
  lastRunAt?: string;
  /** Monotonic row version; echoed back as the update/enable CAS guard. */
  version?: number;
  patchFields?: string[];
  /** Deterministic digest of the definition an enable approval binds. */
  definitionDigest?: string;
}

export type AutomationTaskDraft = Omit<AutomationTask, 'id' | 'createdAt' | 'updatedAt'> & {
  id?: string;
};

export interface AutomationRunRecord {
  id: string;
  automationId: string;
  automationName: string;
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped';
  scheduledAt: string;
  startedAt?: string;
  finishedAt?: string;
  agentId?: string;
  frequency?: AutomationFrequency;
  executionId?: string;
  sessionId?: string;
  conversationId?: string;
  pendingInteraction?: boolean;
  reason?: string;
}

/** Shared run status copy for the list subtitle, runs list and detail page. */
export const runStatusLabels = {
  pending: '等待执行',
  running: '执行中',
  succeeded: '已完成',
  failed: '失败',
  skipped: '已跳过'
} as const;

const permissionToWire: Record<PermissionMode, AutomationPermission> = {
  限定来源研究: 'scoped_research',
  请求批准: 'request_approval',
  帮我批准: 'auto_approve',
  完全访问: 'full_access'
};

const permissionFromWire: Record<AutomationPermission, PermissionMode> = {
  scoped_research: '限定来源研究',
  request_approval: '请求批准',
  auto_approve: '帮我批准',
  full_access: '完全访问'
};

/** Editing the schedule preserves its actual authoring provenance. */
const sourceToWire: Record<AutomationSource, AutomationSourceWire> = {
  manual: 'manual',
  conversation: 'conversation',
  agent_authored: 'agent_authored'
};

const sourceFromWire: Record<AutomationSourceWire, AutomationSource> = {
  manual: 'manual',
  conversation: 'conversation',
  agent_authored: 'agent_authored'
};

export function toAutomationTaskRequest(task: AutomationTaskDraft): AutomationTaskRequest {
  const schedule: AutomationSchedule = {
    kind: task.frequency.kind,
    timezone: task.frequency.timezone || defaultScheduleTimezone()
  };
  if (task.frequency.kind === 'change') {
    schedule.source = task.frequency.source;
    schedule.resource = task.frequency.resource;
  } else if (task.frequency.kind === 'once') {
    schedule.runAt = task.frequency.runAt;
  } else {
    schedule.time = normalizeClockTime(task.frequency.time);
    if (
      task.frequency.kind === 'daily' &&
      task.frequency.weekdays?.length &&
      task.frequency.weekdays.length < 7
    ) {
      schedule.kind = 'weekly';
      schedule.weekdays = task.frequency.weekdays;
    }
    if (task.frequency.kind === 'weekly') {
      schedule.weekdays = task.frequency.weekdays?.length ? task.frequency.weekdays : [1];
    }
    if (task.frequency.kind === 'monthly') {
      schedule.dayOfMonth = task.frequency.dayOfMonth ?? 1;
    }
  }
  return {
    name: task.name,
    prompt: task.prompt,
    projectId: task.projectId,
    agentId: task.agentId,
    ...(task.resources ? { resources: task.resources } : {}),
    modelId: task.modelId,
    permission: permissionToWire[task.permission],
    schedule,
    enabled: task.enabled,
    source: sourceToWire[task.source],
    notifyOnCompletion: task.notifyOnCompletion,
    expectedDefinitionDigest: task.definitionDigest,
    patchFields: task.patchFields
  };
}

export function fromAutomationTaskWire(
  wire: AutomationTaskWire,
  agentName?: string,
  choices?: readonly import('@keeco/automation/contracts').AutomationResourceChoice[]
): AutomationTask {
  return {
    id: wire.id,
    name: wire.name,
    prompt: wire.prompt,
    projectId: wire.projectId,
    agentId: wire.agentId,
    agentName,
    resources: wire.resources,
    resourceNames: wire.resources?.map(
      (ref) =>
        choices?.find((row) => row.ref.provider === ref.provider && row.ref.id === ref.id)?.name ??
        interfaceCopy('方案名称暂不可用')
    ),
    modelId: wire.modelId || 'auto',
    permission: permissionFromWire[wire.permission] ?? '请求批准',
    frequency: {
      source: wire.schedule.source,
      resource: wire.schedule.resource,
      kind: wire.schedule.kind,
      time: wire.schedule.time ?? '09:00',
      weekdays: wire.schedule.weekdays,
      dayOfMonth: wire.schedule.dayOfMonth,
      runAt: wire.schedule.runAt,
      timezone: wire.schedule.timezone ?? 'UTC'
    },
    enabled: wire.enabled,
    observation: wire.observation,
    source: sourceFromWire[wire.source] ?? 'manual',
    creationSession: wire.creationSession,
    notifyOnCompletion: wire.notifyOnCompletion === true,
    createdAt: wire.createdAt,
    updatedAt: wire.updatedAt,
    nextDueAt: wire.nextDueAt,
    lastRunAt: wire.lastRunAt,
    version: wire.version,
    definitionDigest: wire.definitionDigest
  };
}

const runReasonCopy: Record<string, string> = {
  automation_resource_not_executed: '所选方案未成功执行，请查看运行会话。',
  project_not_accessible: '所属项目不可用，请检查项目状态与访问权限。',
  automation_resource_unavailable: '插件方案不可用，请检查插件和方案。',
  plugin_operation_revoked: '插件操作已不可用，请检查插件授权。',
  automation_research_scope_changed: '智能体的来源或工具范围已变化，请重新确认限定来源研究权限。',
  task_paused: '任务已暂停，本次执行已跳过。',
  task_deleted: '任务已删除，本次执行已跳过。',
  automation_submission_invalid: '任务设置无效，请检查后重新保存。',
  automation_agent_unavailable: '执行智能体不可用，请检查安装与授权',
  automation_model_not_in_publication: '任务的模型已变更，请检查智能体的模型设置。',
  // The dispatcher settles a failed/skipped run with a RunFailureCode (or
  // execution_canceled when the run carried no failure). These are persisted
  // ledger codes; every surface that shows run.reason must localize them.
  execution_canceled: '本次执行已取消。',
  task_blocked: '任务被阻止，本次未执行。',
  budget_exhausted: '本次执行已达到预算上限。',
  unknown_side_effect: '有一项操作的结果未确认，请先核对操作结果再重试。',
  model_unavailable: '执行模型当前不可用，请检查智能体的模型设置。',
  provider_truncated: '模型输出被截断，本次结果不完整。',
  internal_error: '执行时发生内部错误，请查看运行会话。',
  bridge_receipt_failed: '执行回执未能确认，请查看运行会话。',
  bridge_settled_failed: '执行结算未能确认，请查看运行会话。',
  history_unavailable: '读取会话历史失败，本次未能继续。',
  recovery_unavailable: '本次执行未能恢复，可在会话中继续。',
  // session-entry outcomes for a session-targeted (owner_review) run.
  session_stopped: '目标会话已停止或暂停，本次未能执行。',
  question_continuation_refused: '会话追问的后续输入被拒绝，本次未能继续。',
  steer_not_supported: '目标会话不接受追加输入，本次未能送达。',
  delivery_unavailable: '会话输入暂时无法送达，本次未能执行。'
};

/** session-entry emits `session_input_<status>` and `delivery_attempt_<n>:<cause>`
 *  for a session-targeted run; name both families so no raw code reaches a surface. */
function runReasonLabel(reason: string): string | undefined {
  const direct = runReasonCopy[reason];
  if (direct) return interfaceCopy(direct);
  const input = /^session_input_(.+)$/.exec(reason);
  if (input)
    return interfaceCopy(
      input[1] === 'canceled'
        ? '本次执行已取消。'
        : input[1] === 'rejected'
          ? '会话输入被拒绝，本次未能执行。'
          : '会话输入未能完成，本次未能执行。'
    );
  const delivery = /^delivery_attempt_\d+:(.+)$/.exec(reason);
  if (delivery)
    return interfaceCopy(runReasonCopy[delivery[1]!] ?? '会话输入暂时无法送达，本次未能执行。');
  return undefined;
}

export function fromAutomationRunWire(run: AutomationRun, taskName: string): AutomationRunRecord {
  return {
    id: run.id,
    automationId: run.taskId,
    automationName: run.taskName || taskName,
    status: run.status,
    scheduledAt: run.scheduledAt,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    agentId: run.agentId,
    frequency: run.schedule ? { ...run.schedule, time: run.schedule.time ?? '' } : undefined,
    executionId: run.agentExecutionId,
    sessionId: run.sessionId,
    pendingInteraction: run.pendingInteraction,
    reason: run.reason ? (runReasonLabel(run.reason) ?? run.reason) : run.reason
  };
}

export function defaultAutomationFrequency(): AutomationFrequency {
  return { kind: 'daily', time: '09:00', weekdays: [1, 2, 3, 4, 5] };
}

export function normalizeClockTime(value?: string): string {
  const match = value?.trim().match(/^(\d{1,2}):([0-9]{1,2})$/u);
  if (!match) return '09:00';
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return '09:00';
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

export function formatFrequency(frequency: AutomationFrequency): string {
  return formatScheduleCondition(frequency, true);
}

export function changeSourceLabel(source?: string): string {
  return interfaceCopy(automationSignalSourceLabel(source ?? ''));
}

export function formatScheduleCondition(frequency: AutomationFrequency, compact = false): string {
  if (frequency.kind === 'change')
    return frequency.source === 'memory.document@1'
      ? interfaceCopy('记忆变化时')
      : interfaceCopy('{{source}}有更新时', { source: changeSourceLabel(frequency.source) });
  const time = frequency.time || '09:00';
  if (frequency.kind === 'once') {
    let at = interfaceCopy('待设置');
    if (frequency.runAt) {
      try {
        at = todoWallTime(frequency.runAt, frequency.timezone || 'UTC')
          .slice(0, 16)
          .replace('T', ' ');
      } catch {
        at = frequency.runAt;
      }
    }
    return compact ? interfaceCopy('单次 · {{v0}}', { v0: at }) : at;
  }
  if (frequency.kind === 'monthly') {
    return interfaceCopy(compact ? '每月{{v0}}日 {{v1}}' : '每月 {{v0}} 日 {{v1}}', {
      v0: frequency.dayOfMonth ?? 1,
      v1: time
    });
  }
  const days = frequency.weekdays ?? (frequency.kind === 'weekly' ? [1] : []);
  if (days.length === 5 && [1, 2, 3, 4, 5].every((day) => days.includes(day)))
    return interfaceCopy(compact ? '工作日 {{v0}}' : '每周一至周五 {{v0}}', { v0: time });
  if (frequency.kind === 'daily' && (!days.length || days.length === 7))
    return interfaceCopy('每天 {{v0}}', { v0: time });
  const english = interfaceLocale() === 'en-US';
  const labels = english
    ? ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
    : ['日', '一', '二', '三', '四', '五', '六'];
  return interfaceCopy('每周{{v0}} {{v1}}', {
    v0: [...days]
      .sort((a, b) => a - b)
      .map((day) => labels[day])
      .join(english ? ', ' : '、'),
    v1: time
  });
}
