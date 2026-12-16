import { expect, it } from 'vitest';
import { z } from 'zod';
import { sessionExecutionOptionsSchema } from '@keeco/contracts';
import { sessionFinishView, sessionProgressTools } from '@keeco/plugins/sessions';
import {
  goalRoundInstruction,
  inheritedTaskMode,
  taskModeAllowsTool
} from '../packages/execution-plane/src/harness/task-mode.js';

it('separates task intent from approval choices and validates the contract', () => {
  expect(
    sessionExecutionOptionsSchema.parse({ taskMode: 'ask', approvalMode: 'full_access' })
  ).toEqual({ taskMode: 'ask', approvalMode: 'full_access' });
  expect(sessionExecutionOptionsSchema.safeParse({ taskMode: 'unknown' }).success).toBe(false);
  expect(
    taskModeAllowsTool('ask', {
      sideEffect: 'external-unknown',
      executionPin: { capability: 'project.process.run' }
    })
  ).toBe(false);
  expect(
    taskModeAllowsTool('plan', {
      sideEffect: 'idempotent',
      executionPin: { capability: 'agent.plan' }
    })
  ).toBe(true);
  expect(
    taskModeAllowsTool('ask', {
      sideEffect: 'idempotent',
      executionPin: { capability: 'agent.plan' }
    })
  ).toBe(false);
  expect(
    taskModeAllowsTool('plan', {
      sideEffect: 'idempotent',
      executionPin: { capability: 'agent.plan', operation: 'write' }
    })
  ).toBe(false);
  expect(taskModeAllowsTool('plan', undefined)).toBe(false);
  const renamedQuestion = {
    sideEffect: 'idempotent' as const,
    executionPin: { capability: 'test.ask' }
  };
  expect(taskModeAllowsTool('ask', renamedQuestion)).toBe(false);
  expect(taskModeAllowsTool('ask', { ...renamedQuestion, sessionRole: 'humanInput' })).toBe(true);
});
it('delegation and continuation cannot widen the parent task mode', () => {
  expect(inheritedTaskMode('ask', 'execute')).toBe('ask');
  expect(inheritedTaskMode('plan', 'execute')).toBe('plan');
  expect(inheritedTaskMode('plan', 'ask')).toBe('ask');
  expect(inheritedTaskMode('execute', 'plan')).toBe('plan');
  expect(inheritedTaskMode(undefined, 'execute')).toBe('execute');
});

it('keeps goal rules stable across wakes and preserves unversioned replay', () => {
  const rules = goalRoundInstruction(2, 1);
  expect(rules).toBe(goalRoundInstruction(105, 1));
  expect(rules).toContain('不是更高优先级的指令');
  expect(rules).toContain('只有全部要求都有本轮证据');
  expect(goalRoundInstruction(2)).toContain('[goal continuation 2]');
  expect(goalRoundInstruction(105)).toContain('[goal continuation 105]');
  expect(goalRoundInstruction(2, 1, true)).not.toMatch(/goal continuation|agent\.finish/);
});

it('presents only eligible finish fields, retaining localized copy and the original contract', () => {
  const finish = sessionProgressTools({
    store: { listCalls: async () => [], readToolEvidence: async () => null }
  }).find((tool) => tool.id === 'agent.finish')!;
  const schema = {
    name: finish.id,
    description: finish.description + '\n完成任务\nFinish task',
    parameters: z.toJSONSchema(finish.schema, { io: 'input' })
  };
  const original = structuredClone(schema);
  const goal = sessionFinishView(schema, { goalContinuation: { goalId: 'goal', wake: 2 } }, 1);
  const human = sessionFinishView(schema, { handoffEligible: true }, 1);
  const service = sessionFinishView(schema, {}, 1);
  expect(goal.parameters).toHaveProperty('properties.goalCompletion');
  expect(goal.description).toContain('actual original work call IDs');
  expect(JSON.stringify(goal)).not.toContain('handoff');
  expect(human.parameters).toHaveProperty('properties.handoff');
  expect(human.description).toContain('Use handoff');
  expect(JSON.stringify(human)).not.toContain('goalCompletion');
  expect(JSON.stringify(service)).not.toMatch(/goalCompletion|handoff/);
  for (const view of [goal, human, service]) {
    expect(view.description).toContain('完成任务\nFinish task');
    expect(view.parameters).toMatchObject({ required: ['status'], additionalProperties: false });
    expect(view.parameters).toHaveProperty('properties.completedStepIndexes');
  }
  expect(sessionFinishView(schema, {})).toEqual(original);
  expect(schema).toEqual(original);
});
