import { expect, it } from 'vitest';
import { formatWorkflowNodeLatency } from '../packages/plugins/src/modules/authoring/client/agentWorkflow/model/workflow-node-latency.js';

it('keeps millisecond and second labels below the next unit', () => {
  expect(formatWorkflowNodeLatency(950)).toBe('950 毫秒');
  expect(formatWorkflowNodeLatency(1500)).toBe('1.5 秒');
  expect(formatWorkflowNodeLatency(90_000)).toBe('1.5 分钟');
});

it('rolls a rounded 60.0 second label into minutes', () => {
  expect(formatWorkflowNodeLatency(59_950)).toBe('1.0 分钟');
});
