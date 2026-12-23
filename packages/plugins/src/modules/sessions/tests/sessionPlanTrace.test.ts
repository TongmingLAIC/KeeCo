import type { CallRecord } from '@keeco/agent-runtime';
import { describe, expect, it } from 'vitest';
import { sessionPlanCallStatusLabel } from '../sessionPlanTrace';

describe('sessionPlanCallStatusLabel', () => {
  it.each<[CallRecord['status'], string]>([
    ['intended', '待执行'],
    ['dispatched', '执行中'],
    ['succeeded', '已完成'],
    ['failed', '失败'],
    ['canceled', '已取消'],
    // A call whose external side effect could not be confirmed; the plan-trace
    // summary is member-facing and must not print the raw ledger code.
    ['unknown', '结果待确认']
  ])('localizes %s instead of leaking the call status code', (status, label) => {
    expect(sessionPlanCallStatusLabel(status)).toBe(label);
  });
});
