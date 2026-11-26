import { expect, it } from 'vitest';
import { automationSessionProjection } from '../packages/automation/src/types.js';
import { truncateText } from '../packages/contracts/src/utf8.js';

it('replaces both legacy and safe prompt titles with a safely truncated task name', () => {
  const prefix = '进度'.repeat(59) + 'x';
  const prompt = `${prefix}🚀后续`;
  const row = {
    title_source: null,
    task_name: `${prefix}🚀任务`,
    scheduled_at: '2026-11-25T00:00:00Z',
    entry_prompt: prompt
  };
  for (const title of [prompt.slice(0, 120), truncateText(prompt, 120)]) {
    expect(automationSessionProjection({ ...row, title })).toEqual({
      scheduledTask: true,
      scheduledAt: row.scheduled_at,
      title: prefix
    });
    expect(automationSessionProjection({ ...row, title, title_source: 'user' })).toEqual({
      scheduledTask: true,
      scheduledAt: row.scheduled_at
    });
  }
  expect(automationSessionProjection({ ...row, title: '自定义标题' })).toEqual({
    scheduledTask: true,
    scheduledAt: row.scheduled_at
  });
});
