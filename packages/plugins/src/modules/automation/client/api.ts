import type {
  TaskDefinition,
  Schedule,
  AutomationCreationSession,
  AutomationResourceChoice
} from '@keeco/automation/contracts';
import type { RequestOptions } from '@keeco/shared/api/client';
import { apiCommand, apiQuery, apiUpdate } from '@keeco/shared/api/client';

/**
 * Automation tasks: the tenant's durable recurring instructions and the runs
 * they dispatch. The schedule is resolved against an explicit IANA timezone,
 * so a daily 09:00 task stays at 09:00 local across a DST transition.
 */

export type AutomationPermission = TaskDefinition['permission'];
export type AutomationScheduleKind = Schedule['kind'];
export type AutomationSource = TaskDefinition['source'];
export type AutomationRunStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped';

export interface AutomationSchedule {
  kind: AutomationScheduleKind;
  source?: string;
  resource?: string;
  /** HH:MM wall clock in `timezone`; required unless `kind` is `once`. */
  time?: string;
  /** Sunday is 0. Required when `kind` is `weekly`. */
  weekdays?: number[];
  /** Clamped to the last day of shorter months. Required when `kind` is `monthly`. */
  dayOfMonth?: number;
  /** RFC3339 instant of a one-shot schedule. */
  runAt?: string;
  timezone?: string;
}

export interface AutomationTask {
  projectId?: string;
  observation?: { status: 'waiting' | 'checking' | 'unavailable'; checkedAt?: string };
  id: string;
  tenantId: string;
  name: string;
  prompt: string;
  agentId?: string;
  resources?: TaskDefinition['resources'];
  modelId?: string;
  permission: AutomationPermission;
  schedule: AutomationSchedule;
  enabled: boolean;
  source: AutomationSource;
  creationSession?: AutomationCreationSession;
  /** 2026-11 自动化设计: 完成后向任务所有者发送站内通知。 */
  notifyOnCompletion?: boolean;
  nextDueAt?: string;
  lastRunAt?: string;
  createdAt: string;
  updatedAt: string;
  /** Internal write sequence, retained for historical records. */
  version?: number;
  /** Internal checksum of the recorded definition. */
  definitionDigest?: string;
}

export interface AutomationTaskRequest {
  projectId?: string;
  name: string;
  prompt: string;
  agentId?: string;
  resources?: TaskDefinition['resources'];
  modelId?: string;
  permission?: AutomationPermission;
  schedule: AutomationSchedule;
  enabled?: boolean;
  source?: AutomationSource;
  notifyOnCompletion?: boolean;
  /** Makes the write replay-safe: same key + same definition replays. */
  idempotencyKey?: string;
  expectedDefinitionDigest?: string;
  /** Historical row version; definition checks use expectedDefinitionDigest. */
  expectedVersion?: number;
  patchFields?: string[];
}

export interface AutomationEnablementRequest {
  id: string;
  enabled: boolean;
  /** @deprecated Enablement uses the current task. */
  expectedVersion?: number;
  /** Definition reviewed by the user. */
  expectedDefinitionDigest?: string;
}

export interface AutomationRun {
  taskName?: string;
  agentId?: string;
  schedule?: AutomationSchedule;
  sessionId?: string;
  pendingInteraction?: boolean;
  id: string;
  tenantId: string;
  taskId: string;
  status: AutomationRunStatus;
  scheduledAt: string;
  startedAt?: string;
  finishedAt?: string;
  agentExecutionId?: string;
  reason?: string;
  createdAt: string;
}

export const automationApi = {
  listResources: (signal: AbortSignal) =>
    apiQuery<{ data: AutomationResourceChoice[] }>('/api/v1/automation-tasks/resources', {
      signal
    }).then((response) => response.data),
  listTasks: (
    params?: { limit?: number; includePaused?: boolean },
    options?: Pick<RequestOptions, 'signal'>
  ) =>
    apiQuery<{ data: AutomationTask[] }>('/api/v1/automation-tasks', {
      ...options,
      query: {
        limit: params?.limit,
        includePaused: params?.includePaused === false ? 'false' : undefined
      }
    }).then((response) => response.data),

  findByIdempotencyKey: (key: string, options?: Pick<RequestOptions, 'signal'>) =>
    apiQuery<{ task?: AutomationTask }>('/api/v1/automation-tasks/write-result', {
      ...options,
      query: { idempotencyKey: key }
    }),

  getTask: (id: string, options?: Pick<RequestOptions, 'signal'>) =>
    apiQuery<AutomationTask>('/api/v1/automation-tasks/detail', { query: { id }, ...options }),

  createTask: (body: AutomationTaskRequest, options?: Pick<RequestOptions, 'signal'>) =>
    apiCommand<AutomationTask>('/api/v1/automation-tasks', body, options),

  updateTask: (id: string, body: AutomationTaskRequest, options?: Pick<RequestOptions, 'signal'>) =>
    apiUpdate<AutomationTask>('/api/v1/automation-tasks/update', { ...body, id }, options),

  setTaskEnabled: (
    request: AutomationEnablementRequest,
    options?: Pick<RequestOptions, 'signal'>
  ) => apiCommand<AutomationTask>('/api/v1/automation-tasks/enablement', request, options),

  deleteTask: (
    id: string,
    options?: Pick<RequestOptions, 'signal'> & { expectedDefinitionDigest?: string }
  ) =>
    apiCommand<{ deleted: boolean; id: string }>(
      '/api/v1/automation-tasks/delete',
      { id, expectedDefinitionDigest: options?.expectedDefinitionDigest },
      options
    ),

  listRuns: (
    params?: { taskId?: string; limit?: number; runId?: string },
    options?: Pick<RequestOptions, 'signal'>
  ) =>
    apiQuery<{ data: AutomationRun[] }>('/api/v1/automation-runs', {
      ...options,
      query: { taskId: params?.taskId, limit: params?.limit, runId: params?.runId }
    }).then((response) => response.data)
};
