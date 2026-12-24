import type { WorkflowSpec, TriggerSpec } from '@keeco/contracts/graph-definition';

export const STUDIO_SCHEDULE_TRIGGER_ID = 'studio-schedule';
export const STUDIO_SCHEDULE_ID_PREFIX = 'studio-schedule';
export const DEFAULT_SCHEDULE_TIMEZONE = 'Asia/Shanghai';

export type ScheduleFrequency = 'hourly' | 'daily' | 'weekly' | 'monthly';

export type ScheduleFormState = {
  id: string;
  frequency: ScheduleFrequency;
  minute: number;
  hour: number;
  weekday: number; // 0=Sunday … 6=Saturday (cron)
  monthDay: number; // 1–28
  timezone: string;
};

export const WEEKDAY_OPTIONS = [
  { value: 1, label: '周一' },
  { value: 2, label: '周二' },
  { value: 3, label: '周三' },
  { value: 4, label: '周四' },
  { value: 5, label: '周五' },
  { value: 6, label: '周六' },
  { value: 0, label: '周日' }
] as const;

export const FREQUENCY_OPTIONS: { value: ScheduleFrequency; label: string }[] = [
  { value: 'hourly', label: '每小时' },
  { value: 'daily', label: '每天' },
  { value: 'weekly', label: '每周' },
  { value: 'monthly', label: '每月' }
];

export function isStudioScheduleTriggerId(id: string) {
  return id === STUDIO_SCHEDULE_ID_PREFIX || id.startsWith(`${STUDIO_SCHEDULE_ID_PREFIX}-`);
}

export function nextStudioScheduleTriggerId(existingIds: string[]) {
  if (!existingIds.includes(STUDIO_SCHEDULE_TRIGGER_ID)) {
    return STUDIO_SCHEDULE_TRIGGER_ID;
  }
  let index = 2;
  while (existingIds.includes(`${STUDIO_SCHEDULE_ID_PREFIX}-${index}`)) {
    index += 1;
  }
  return `${STUDIO_SCHEDULE_ID_PREFIX}-${index}`;
}

export function defaultScheduleFormState(id = STUDIO_SCHEDULE_TRIGGER_ID): ScheduleFormState {
  return {
    id,
    frequency: 'daily',
    minute: 0,
    hour: 9,
    weekday: 1,
    monthDay: 1,
    timezone: DEFAULT_SCHEDULE_TIMEZONE
  };
}

function clampInt(value: number, min: number, max: number) {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export function buildCronExpression(state: ScheduleFormState): string {
  const minute = clampInt(state.minute, 0, 59);
  const hour = clampInt(state.hour, 0, 23);
  const weekday = clampInt(state.weekday, 0, 6);
  const monthDay = clampInt(state.monthDay, 1, 28);
  switch (state.frequency) {
    case 'hourly':
      return `${minute} * * * *`;
    case 'daily':
      return `${minute} ${hour} * * *`;
    case 'weekly':
      return `${minute} ${hour} * * ${weekday}`;
    case 'monthly':
      return `${minute} ${hour} ${monthDay} * *`;
    default:
      return `${minute} ${hour} * * *`;
  }
}

function parseCronToFormState(id: string, cron: string, timezone: string): ScheduleFormState {
  const parts = cron.trim().split(/\s+/);
  const base = {
    ...defaultScheduleFormState(id),
    timezone: timezone || DEFAULT_SCHEDULE_TIMEZONE
  };
  if (parts.length !== 5) return base;
  const [minuteRaw, hourRaw, dayRaw, , weekdayRaw] = parts;
  const minute = clampInt(Number(minuteRaw), 0, 59);
  if (hourRaw === '*' && dayRaw === '*' && weekdayRaw === '*') {
    return { ...base, frequency: 'hourly', minute };
  }
  const hour = clampInt(Number(hourRaw), 0, 23);
  if (dayRaw === '*' && weekdayRaw === '*') {
    return { ...base, frequency: 'daily', minute, hour };
  }
  if (dayRaw === '*' && weekdayRaw !== '*') {
    return {
      ...base,
      frequency: 'weekly',
      minute,
      hour,
      weekday: clampInt(Number(weekdayRaw), 0, 6)
    };
  }
  if (dayRaw !== '*' && weekdayRaw === '*') {
    return {
      ...base,
      frequency: 'monthly',
      minute,
      hour,
      monthDay: clampInt(Number(dayRaw), 1, 28)
    };
  }
  return { ...base, frequency: 'daily', minute, hour };
}

export function parseScheduleFormStates(spec: WorkflowSpec): ScheduleFormState[] {
  return spec.triggerContract.triggers
    .filter(
      (item): item is Extract<TriggerSpec, { kind: 'schedule' }> =>
        item.kind === 'schedule' && isStudioScheduleTriggerId(item.id)
    )
    .map((trigger) =>
      parseCronToFormState(trigger.id, trigger.schedule.cron, trigger.schedule.timezone)
    );
}

export function describeSchedule(state: ScheduleFormState): string {
  const mm = String(clampInt(state.minute, 0, 59)).padStart(2, '0');
  const hh = String(clampInt(state.hour, 0, 23)).padStart(2, '0');
  const time = `${hh}:${mm}`;
  switch (state.frequency) {
    case 'hourly':
      return `每小时的第 ${clampInt(state.minute, 0, 59)} 分运行`;
    case 'daily':
      return `每天 ${time} 运行`;
    case 'weekly': {
      const day = WEEKDAY_OPTIONS.find((option) => option.value === state.weekday)?.label ?? '周一';
      return `每${day} ${time} 运行`;
    }
    case 'monthly':
      return `每月 ${clampInt(state.monthDay, 1, 28)} 日 ${time} 运行`;
    default:
      return `按计划运行（${buildCronExpression(state)}）`;
  }
}

export function applySchedulesToSpec(
  spec: WorkflowSpec,
  schedules: ScheduleFormState[]
): WorkflowSpec {
  const withoutStudioSchedules = spec.triggerContract.triggers.filter(
    (trigger) => !isStudioScheduleTriggerId(trigger.id)
  );
  const scheduleTriggers: TriggerSpec[] = schedules.map((state) => ({
    id: state.id,
    kind: 'schedule',
    inputSchemaRef: '#/schemas/Request',
    schedule: {
      cron: buildCronExpression(state),
      timezone: state.timezone.trim() || DEFAULT_SCHEDULE_TIMEZONE
    }
  }));
  return {
    ...spec,
    triggerContract: {
      triggers: [...withoutStudioSchedules, ...scheduleTriggers]
    }
  };
}

export type FeishuImChannelDraft = {
  enabled: boolean;
  receiveDirectMessage: boolean;
  receiveGroupMessage: boolean;
};

export function defaultFeishuImChannelDraft(): FeishuImChannelDraft {
  return {
    enabled: false,
    receiveDirectMessage: true,
    receiveGroupMessage: false
  };
}

const IM_STORAGE_PREFIX = 'tlaic.agent-studio.im-channels:';

export function readFeishuImChannelDraft(storageKey: string): FeishuImChannelDraft {
  if (!storageKey || typeof window === 'undefined') return defaultFeishuImChannelDraft();
  try {
    const raw = localStorage.getItem(`${IM_STORAGE_PREFIX}${storageKey}`);
    if (!raw) return defaultFeishuImChannelDraft();
    const parsed = JSON.parse(raw) as Partial<FeishuImChannelDraft>;
    return {
      enabled: Boolean(parsed.enabled),
      receiveDirectMessage:
        parsed.receiveDirectMessage === undefined ? true : Boolean(parsed.receiveDirectMessage),
      receiveGroupMessage: Boolean(parsed.receiveGroupMessage)
    };
  } catch {
    return defaultFeishuImChannelDraft();
  }
}

export function writeFeishuImChannelDraft(storageKey: string, draft: FeishuImChannelDraft) {
  if (!storageKey || typeof window === 'undefined') return;
  try {
    localStorage.setItem(`${IM_STORAGE_PREFIX}${storageKey}`, JSON.stringify(draft));
  } catch {
    // ignore quota / private mode
  }
}
