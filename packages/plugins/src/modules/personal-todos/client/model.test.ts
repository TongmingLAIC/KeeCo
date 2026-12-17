import { emptyTodoDetails, nextTodoOccurrence, todoDetailsSchema } from '@keeco/contracts';
import { describe, expect, it } from 'vitest';
import type { PersonalTodo } from '@keeco/contracts';
import { completedToday, todoListMeta, todoRepeatLabel } from './model';
import { filterTodos, emptyTodoFilter } from './TodoFilters';

const now = new Date('2026-11-10T04:00:00.000Z');
function todo(details: PersonalTodo['details'], sharing?: PersonalTodo['sharing']): PersonalTodo {
  return {
    id: '019a0000-0000-7000-8000-000000000001',
    title: '补充外部应用的权限清单',
    completed: false,
    revision: 1,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    ...(details ? { details } : {}),
    ...(sharing ? { sharing } : {})
  };
}

describe('todoListMeta', () => {
  it('shows the overdue project and priority together', () => {
    const meta = todoListMeta(
      todo({
        ...emptyTodoDetails('Asia/Shanghai'),
        priority: 'high',
        due: { kind: 'instant', value: '2026-11-09T10:00:00.000Z' }
      }),
      { now, projectName: '产品研发' }
    );
    expect(meta).toEqual({
      text: '昨天 18:00 · 产品研发 · 高优先级',
      alert: true
    });
  });

  it('keeps an undated list name without repeating the empty time inside a group', () => {
    const item = todo({ ...emptyTodoDetails('Asia/Shanghai'), list: '个人计划' });
    expect(todoListMeta(item, { now }).text).toBe('未设时间 · 个人计划');
    expect(todoListMeta(item, { now, omitUndated: true }).text).toBe('个人计划');
  });
});

it('sorts timed, whole-day and undated todos by their actual deadlines', () => {
  const details = emptyTodoDetails('Asia/Shanghai');
  const undated = todo(details);
  const day = todo({ ...details, due: { kind: 'date', value: '1970-01-01' } });
  const midnight = todo({ ...details, due: { kind: 'instant', value: '1970-01-01T00:00:00Z' } });
  expect(filterTodos([undated, day, midnight], emptyTodoFilter)).toEqual([midnight, day, undated]);
});

it.each([
  {
    frequency: 'daily',
    weekdays: [],
    next: '2026-11-11',
    label: '每 2 天重复',
    defaultLabel: '每天重复'
  },
  {
    frequency: 'workdays',
    weekdays: [],
    next: '2026-11-11',
    label: '每 2 个工作日重复',
    defaultLabel: '工作日重复'
  },
  {
    frequency: 'weekly',
    weekdays: [1],
    next: '2026-11-23',
    label: '每 2 周重复（周一）',
    defaultLabel: '每周一'
  },
  {
    frequency: 'monthly',
    weekdays: [],
    next: '2027-01-09',
    label: '每 2 个月重复',
    defaultLabel: '每月重复'
  }
] as const)('shows the configured interval for $frequency todos', (entry) => {
  const recurrence = {
    frequency: entry.frequency,
    interval: 2,
    weekdays: [...entry.weekdays],
    count: null,
    until: null
  };
  const details = todoDetailsSchema.parse({
    ...emptyTodoDetails(),
    due: { kind: 'date', value: '2026-11-09' },
    recurrence
  });
  expect(nextTodoOccurrence(details, 0)?.due?.value).toBe(entry.next);
  expect(todoRepeatLabel(details)).toBe(entry.label);
  expect(todoRepeatLabel({ ...details, recurrence: { ...recurrence, interval: 1 } })).toBe(
    entry.defaultLabel
  );
});

it('uses the latest completion in the task time zone, even after a later comment', () => {
  const item = todo({ ...emptyTodoDetails('Asia/Shanghai'), status: 'completed' });
  item.completed = true;
  item.activity = [
    { id: 'first', kind: 'completed', at: '2026-11-09T15:59:00.000Z', text: '' },
    { id: 'reopened', kind: 'reopened', at: '2026-11-09T15:59:31.000Z', text: '' },
    { id: 'latest', kind: 'completed', at: '2026-11-09T16:00:00.000Z', text: '' },
    { id: 'comment', kind: 'comment', at: '2026-11-10T17:00:00.000Z', text: '确认' }
  ];
  expect(completedToday(item, now)).toBe(true);
  expect(completedToday(item, new Date('2026-11-10T18:00:00.000Z'))).toBe(false);
  expect(completedToday({ ...item, completed: false }, now)).toBe(false);
  expect(completedToday({ ...item, activity: [] }, now)).toBe(false);
});
