import { expect, it } from 'vitest';
import type { CallApproval } from '@keeco/shared/pluginUI/callPresentation';
import { systemRecordsApproval } from './approval';

const describe = (tool: string, input: unknown) =>
  systemRecordsApproval.describe({
    tool,
    items: [],
    item: {} as CallApproval['item'],
    reason: '',
    view: { identity: tool, label: '', technical: null, input, truncated: false }
  });

it('shows the dates of an all-day event as given, without its excluded last date', () => {
  expect(
    describe('os.events.create', {
      title: '团建',
      startAt: '2026-10-01T00:00:00+08:00',
      endAt: '2026-10-03T00:00:00+08:00',
      allDay: true,
      repeat: { every: 'year', count: 3 }
    })
  ).toMatchObject({
    action: '在系统日历中新建日程',
    target: '团建',
    changes: ['时间：2026-10-01 — 2026-10-02 · 全天', '重复：每 1 年，共 3 次']
  });
});

it('names the record that a change or a deletion is about', () => {
  const reminder = { ref: 'r1', title: '交周报' };
  expect(describe('os.reminders.update', { reminder, title: '交月报', dueAt: null })).toMatchObject(
    {
      target: '交周报',
      changes: ['新标题：交月报', '截止时间：无']
    }
  );
  expect(describe('os.reminders.delete', { reminder })).toMatchObject({
    action: '删除提醒事项',
    target: '交周报',
    changes: []
  });
});

it('leaves other tools alone', () => {
  expect(describe('os.share.file', { path: 'a' })).toBeUndefined();
  expect(describe('os.events.list', {})).toBeUndefined();
});
