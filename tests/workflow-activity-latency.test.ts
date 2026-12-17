import { expect, it } from 'vitest';
import { workflowActivityLatency } from '../packages/plugins/src/modules/sessions/client/workflow-activity-latency.js';

it('keeps millisecond and second labels below the next unit', () => {
  expect(workflowActivityLatency(950)).toBe('950ms');
  expect(workflowActivityLatency(1500)).toBe('1.5s');
});

it('rolls a rounded 60.0s workflow activity into minutes', () => {
  expect(workflowActivityLatency(59_950)).toBe('1.0m');
});
