import { createHash } from 'node:crypto';
import { truncateText } from '@keeco/contracts/utf8';
import { normalizeSchedule } from './contracts/schedule.js';
import {
  fields,
  definitionSchema,
  commandSchema,
  type AutomationActor,
  type AutomationRun,
  type AutomationTask,
  type TaskDefinition,
  type TaskCommand
} from './contracts/index.js';
export * from './contracts/index.js';

/** Runs a fresh write under the caller's project authority after receipt replay. */
export type AutomationWriteGuard = (
  commit: () => Promise<AutomationTask>
) => Promise<AutomationTask>;

export class AutomationError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}
export interface AutomationSessionProjection {
  scheduledTask: true;
  scheduledAt: string;
  title?: string;
}
export interface AutomationSessionMetadata extends AutomationSessionProjection {
  scheduledTaskId: string;
  scheduledTaskName?: string;
}
export type AutomationSessionLookup = (
  actor: AutomationActor,
  sessionIds: readonly string[]
) => Promise<Record<string, AutomationSessionMetadata>>;

export function automationSessionProjection(row: {
  title: string;
  title_source: string | null;
  task_name: string;
  scheduled_at: string;
  entry_prompt: string | null;
}): AutomationSessionProjection {
  return {
    scheduledTask: true,
    scheduledAt: row.scheduled_at,
    ...(row.title_source == null &&
    row.entry_prompt &&
    // Older sessions persisted slice-based titles, including split surrogate pairs.
    (row.title === truncateText(row.entry_prompt, 120) ||
      row.title === row.entry_prompt.slice(0, 120))
      ? { title: truncateText(row.task_name, 120) }
      : {})
  };
}

export interface AutomationWork {
  run: AutomationRun;
  input: TaskDefinition;
  prepared: Record<string, unknown> | null;
  fence: string;
  attempts: number;
}
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object')
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(',')}}`;
  return JSON.stringify(value);
}
export function digest(value: unknown): string {
  return `sha256:${createHash('sha256').update(canonical(value)).digest('hex')}`;
}
export function normalizeDefinition(input: unknown): TaskDefinition {
  const value = definitionSchema.parse(input);
  if (
    ((value.reviewMode || value.reviewSources || value.reviewTools) &&
      value.deliveryPolicy !== 'owner_review') ||
    (value.reviewSources && value.schedule.kind === 'change') ||
    (value.deliveryPolicy === 'owner_review' &&
      (!value.targetSessionId ||
        value.projectId ||
        value.resources ||
        value.permission !== 'request_approval'))
  )
    throw new AutomationError(
      'automation_delivery_conflict',
      422,
      '请使用可访问的个人会话和逐次确认权限。'
    );
  if (value.permission === 'scoped_research' && !value.researchConsent)
    throw new AutomationError(
      'automation_research_consent_required',
      422,
      '请先确认具体研究来源与站内报告权限。'
    );
  if (value.resources && (value.agentId || value.permission === 'scoped_research'))
    throw new AutomationError(
      'automation_target_conflict',
      422,
      '请选择插件方案或已发布的智能体。'
    );
  if (value.enabled && !value.agentId && !value.resources)
    throw new AutomationError('automation_agent_required', 422, '启用前请选择智能体或插件方案。');
  const { budget, researchConsent, resources, ...required } = value;
  return {
    ...required,
    ...(resources ? { resources } : {}),
    ...(budget === undefined ? {} : { budget }),
    ...(researchConsent === undefined ? {} : { researchConsent }),
    modelId: value.modelId === 'auto' ? '' : value.modelId,
    schedule: normalizeSchedule(value.schedule)
  };
}
export function definitionOf(task: AutomationTask): TaskDefinition {
  return Object.fromEntries(fields.map((field) => [field, task[field]])) as TaskDefinition;
}
export function applyCommand(command: TaskCommand, current?: AutomationTask): TaskDefinition {
  const parsed = commandSchema.parse(command);
  const { patchFields } = parsed;
  const body = Object.fromEntries(fields.map((field) => [field, parsed[field]]));
  if (current && patchFields) {
    const patch = Object.fromEntries(patchFields.map((field) => [field, body[field]]));
    if (patch.resources && !patchFields.includes('agentId')) patch.agentId = '';
    if (patch.agentId && !patchFields.includes('resources')) patch.resources = undefined;
    return normalizeDefinition({ ...definitionOf(current), ...patch });
  }
  if (current?.projectId && parsed.projectId === undefined) body.projectId = current.projectId;
  return normalizeDefinition(body);
}
export function definitionDigest(actor: AutomationActor, definition: TaskDefinition): string {
  const content = Object.fromEntries(
    fields.filter((field) => field !== 'enabled').map((field) => [field, definition[field]])
  );
  return digest({ schema: 'keeco-automation-definition-v1', actor, content });
}

export function assertAutomationDefinition(current: AutomationTask, expected?: string): void {
  if (expected && current.definitionDigest !== expected)
    throw new AutomationError(
      'automation_definition_conflict',
      409,
      '任务已更新，请重新核对后操作。'
    );
}
