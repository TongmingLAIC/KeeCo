import {
  currentTimezone,
  defaultScheduleTimezone,
  timezoneLabel,
  timezoneOptions
} from './automationTimezones';
import { describe, expect, it } from 'vitest';
import {
  formatFrequency,
  formatScheduleCondition,
  fromAutomationRunWire,
  fromAutomationTaskWire,
  normalizeClockTime,
  toAutomationTaskRequest,
  type AutomationTask
} from '@keeco/plugins/automation/client/automationTaskModel';

function taskFixture(overrides?: Partial<AutomationTask>): AutomationTask {
  return {
    id: 'task-1',
    name: '每日简报',
    prompt: '汇总昨天的告警',
    agentId: 'agent-1',
    modelId: 'auto',
    permission: '帮我批准',
    frequency: { kind: 'daily', time: '09:00', weekdays: [1, 2, 3, 4, 5] },
    enabled: true,
    notifyOnCompletion: true,
    source: 'manual',
    createdAt: '2026-08-29T00:00:00Z',
    updatedAt: '2026-08-29T00:00:00Z',
    ...overrides
  };
}

describe('automation task wire mapping', () => {
  it('maps a manual task to the platform contract with the CAS guard', () => {
    const request = toAutomationTaskRequest(
      taskFixture({ version: 4, definitionDigest: 'sha256:abcd' })
    );

    expect(request).toMatchObject({
      name: '每日简报',
      source: 'manual',
      permission: 'auto_approve',
      enabled: true,
      patchFields: undefined
    });
    expect(request.schedule.timezone).toBeTruthy();
    expect(request.schedule.kind).toBe('weekly');
  });

  it('preserves conversation authoring provenance when editing a task', () => {
    const request = toAutomationTaskRequest(
      taskFixture({ source: 'conversation', agentId: 'agent-9' })
    );
    expect(request.source).toBe('conversation');
  });

  it('projects the wire task with version and digest, legacy conversation read-only', () => {
    const task = fromAutomationTaskWire({
      id: 'task-2',
      tenantId: 'tenant-1',
      name: '每周回顾',
      prompt: '整理本周进展',
      permission: 'request_approval',
      schedule: { kind: 'weekly', time: '09:00', weekdays: [1], timezone: 'UTC' },
      enabled: false,
      source: 'conversation',
      createdAt: '2026-08-29T00:00:00Z',
      updatedAt: '2026-08-29T00:00:00Z',
      version: 2,
      definitionDigest: 'sha256:beef'
    });

    expect(task.source).toBe('conversation');
    expect(task.version).toBe(2);
    expect(task.definitionDigest).toBe('sha256:beef');
    expect(task.enabled).toBe(false);
  });
});

describe('automation run reason projection', () => {
  it.each([
    'execution_canceled',
    'budget_exhausted',
    'internal_error',
    'unknown_side_effect',
    'model_unavailable',
    'history_unavailable',
    'recovery_unavailable',
    'provider_truncated',
    'task_blocked',
    // admission refusals, resolver drift and session-entry blocked reasons
    'automation_agent_required',
    'session_entry_target_unavailable',
    'automation_delivery_unavailable',
    'local_owner_required',
    'automation_delivery_scope_changed',
    'resident_agent_paused',
    'automation_no_relevant_records',
    'automation_source_unavailable',
    'session_entry_refused:permission_denied',
    'session_entry_refused:session_not_writable',
    'model_parameters_invalid',
    'model_route_drift',
    'model_not_authorized',
    'binding_digest_drift',
    'principal_missing',
    'session_busy',
    'queue_capacity_exceeded',
    // session-entry outcome reasons for a session-targeted (owner_review) run
    'session_stopped',
    'question_continuation_refused',
    'session_input_failed',
    'session_input_rejected',
    'session_input_canceled',
    'steer_not_supported',
    'delivery_attempt_5:delivery_unavailable'
  ])('localizes the %s run reason instead of leaking the raw code', (reason) => {
    // run.reason is the persisted RunFailureCode (or execution_canceled) that the
    // dispatcher settles a failed/skipped run with. The desktop table, mobile
    // list, compact panel and run detail all render run.reason; a raw English
    // code there reads as an unexplained crash in the Chinese UI.
    const record = fromAutomationRunWire(
      {
        id: 'run-1',
        tenantId: 'tenant-1',
        taskId: 'task-1',
        status: 'failed',
        scheduledAt: '2026-12-23T00:00:00Z',
        startedAt: '2026-12-23T00:00:01Z',
        finishedAt: '2026-12-23T00:00:05Z',
        agentExecutionId: 'exec-1',
        reason,
        createdAt: '2026-12-23T00:00:00Z'
      },
      '每日简报'
    );
    expect(record.reason).not.toBe(reason);
    expect(record.reason).not.toContain(reason);
  });

  it('replaces an unknown English failure code with Chinese guidance', () => {
    const record = fromAutomationRunWire(
      {
        id: 'run-3',
        tenantId: 'tenant-1',
        taskId: 'task-1',
        status: 'failed',
        scheduledAt: '2026-12-23T00:00:00Z',
        reason: 'some_future_failure_code',
        createdAt: '2026-12-23T00:00:00Z'
      },
      '每日简报'
    );
    expect(record.reason).toBe('本次运行未能完成，请查看运行会话。');
  });

  it('keeps a human-readable reason the server already localized', () => {
    const record = fromAutomationRunWire(
      {
        id: 'run-2',
        tenantId: 'tenant-1',
        taskId: 'task-1',
        status: 'failed',
        scheduledAt: '2026-12-23T00:00:00Z',
        reason: '所属项目不可用，请检查项目状态与访问权限。',
        createdAt: '2026-12-23T00:00:00Z'
      },
      '每日简报'
    );
    expect(record.reason).toBe('所属项目不可用，请检查项目状态与访问权限。');
  });
});

describe('schedule presentation', () => {
  it('formats the supported recurrences', () => {
    expect(formatFrequency({ kind: 'daily', time: '09:00', weekdays: [1, 2, 3, 4, 5] })).toBe(
      '工作日 09:00'
    );
    expect(formatFrequency({ kind: 'weekly', time: '08:30', weekdays: [1] })).toBe('每周一 08:30');
    expect(formatFrequency({ kind: 'monthly', time: '09:00', dayOfMonth: 1 })).toBe(
      '每月1日 09:00'
    );
  });

  it('normalizes legacy clock values before saving a schedule', () => {
    expect(normalizeClockTime('8:5')).toBe('08:05');
    expect(normalizeClockTime('18:45')).toBe('18:45');
    expect(normalizeClockTime('Invalid Date')).toBe('09:00');
    expect(normalizeClockTime('24:00')).toBe('09:00');
  });
});

describe('task detail presentation', () => {
  it('phrases trigger conditions for the detail page', () => {
    expect(
      formatScheduleCondition({ kind: 'daily', time: '08:00', weekdays: [1, 2, 3, 4, 5] })
    ).toBe('每周一至周五 08:00');
    expect(
      formatScheduleCondition({ kind: 'daily', time: '09:00', weekdays: [0, 1, 2, 3, 4, 5, 6] })
    ).toBe('每天 09:00');
    expect(formatScheduleCondition({ kind: 'weekly', time: '08:00', weekdays: [1, 3] })).toBe(
      '每周一、三 08:00'
    );
    expect(formatScheduleCondition({ kind: 'monthly', time: '09:00', dayOfMonth: 1 })).toBe(
      '每月 1 日 09:00'
    );
    expect(formatScheduleCondition({ kind: 'change', source: 'memory.document@1', time: '' })).toBe(
      '记忆变化时'
    );
    expect(
      formatScheduleCondition({ kind: 'change', source: 'sessions.waiting@1', time: '' })
    ).toBe('会话待处理事项有更新时');
  });

  it('shows one-shot schedules in their saved zone and keeps an unreadable legacy value visible', () => {
    const once = { kind: 'once', time: '', runAt: '2030-07-15T12:00:00Z' } as const;
    expect(formatScheduleCondition({ ...once, timezone: 'America/New_York' })).toBe(
      '2030-07-15 08:00'
    );
    expect(formatScheduleCondition({ ...once, timezone: 'Not/AZone' })).toBe(once.runAt);
  });

  it('defaults Chinese-language systems to UTC+8 and otherwise follows the device', () => {
    expect(defaultScheduleTimezone('zh-Hant-TW')).toBe('Asia/Shanghai');
    expect(defaultScheduleTimezone('en-US')).toBe(currentTimezone());
  });

  it('names the task time zone in list conditions only when it differs from the device', () => {
    expect(
      formatScheduleCondition({ kind: 'daily', time: '09:00', timezone: 'UTC' }, true, true)
    ).toBe('每天 09:00（协调世界时 · UTC+00:00）');
    expect(
      formatScheduleCondition(
        { kind: 'daily', time: '09:00', timezone: 'Asia/Shanghai' },
        true,
        true
      )
    ).toBe('每天 09:00');
  });

  it('localizes names without changing IANA values and calculates offsets for the scheduled date', () => {
    const forDate = (language: string, date: string) =>
      timezoneOptions('Pacific/Chatham', language, new Date(date));
    const winter = forDate('zh-CN', '2030-01-15T12:00:00Z');
    const summer = forDate('en-US', '2030-07-15T12:00:00Z');
    expect(winter.find((z) => z.value === 'Asia/Shanghai')?.label).toBe('北京时间 · UTC+08:00');
    expect(winter.find((z) => z.value === 'America/New_York')?.label).toBe('纽约 · UTC-05:00');
    expect(summer.find((z) => z.value === 'America/New_York')?.label).toBe('New York · UTC-04:00');
    expect(summer.find((z) => z.value === 'Pacific/Chatham')?.offset).toBe('UTC+12:45');
    expect(summer.find((z) => z.value === 'UTC')?.offset).toBe('UTC+00:00');
    expect(timezoneLabel('Not/AZone')).toBe('Not/AZone');
  });
});
