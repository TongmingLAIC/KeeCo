import { expect, it } from 'vitest';
import { briefDocument } from '../packages/plugins/src/modules/knowledge-subscription/engine/host-adapter.mjs';

function document(title: string) {
  return briefDocument({
    report: { title, items: [{ title: '一条消息', text: '正文足够作为一条简报。' }] },
    articles: []
  });
}

it('keeps a real edition date', () => {
  const result = document('2026-12-16 科技日报：今天的内容');
  expect(result).toMatchObject({ date: '2026-12-16', title: '科技日报', deck: '今天的内容' });
});

it('does not treat an impossible calendar day as the edition date', () => {
  const result = document('2026-02-31 科技日报：今天的内容');
  expect(result?.date).toBeUndefined();
  expect(result?.title).toBe('2026-02-31 科技日报：今天的内容');
});

it('accepts a leap day and rejects one that is not', () => {
  expect(document('2024-02-29 科技日报：闰日')?.date).toBe('2024-02-29');
  expect(document('2026-02-29 科技日报：平年')?.date).toBeUndefined();
});

it('keeps a valid four-digit year below 0100', () => {
  expect(document('0099-12-31 档案：年末')?.date).toBe('0099-12-31');
});
