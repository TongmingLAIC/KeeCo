import { expect, it } from 'vitest';
import { sessionExecutionOptionsSchema } from '@keeco/contracts';
import {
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
  // browser.open stays visible in ask/plan (the web-read primitive, still
  // approval-gated); the rest of the write family does not.
  const openFacts = {
    sideEffect: 'external-unknown' as const,
    executionPin: { capability: 'browser.open' }
  };
  expect(taskModeAllowsTool('ask', openFacts)).toBe(true);
  expect(taskModeAllowsTool('plan', openFacts)).toBe(true);
  expect(taskModeAllowsTool('execute', openFacts)).toBe(true);
  expect(
    taskModeAllowsTool('ask', {
      sideEffect: 'external-unknown',
      executionPin: { capability: 'browser.open', operation: 'attach' }
    })
  ).toBe(false);
  expect(
    taskModeAllowsTool('ask', {
      sideEffect: 'external-unknown',
      executionPin: { capability: 'browser.act' }
    })
  ).toBe(false);
  expect(
    taskModeAllowsTool('plan', {
      sideEffect: 'external-unknown',
      executionPin: { capability: 'browser.upload' }
    })
  ).toBe(false);
  // Conversation/UI bookkeeping stays bindable in ask and plan; the blanket
  // idempotent gate keeps applying to everything not on this list.
  const bookkeeping = [
    'session.prompt',
    'intent.suggest',
    'session.title',
    'notifications.markRead',
    'whiteboard.note'
  ] as const;
  for (const capability of bookkeeping) {
    const facts = {
      sideEffect: 'idempotent' as const,
      executionPin: { capability }
    };
    expect(taskModeAllowsTool('ask', facts)).toBe(true);
    expect(taskModeAllowsTool('plan', facts)).toBe(true);
    expect(
      taskModeAllowsTool('ask', { ...facts, executionPin: { capability, operation: 'x' } })
    ).toBe(false);
  }
  expect(
    taskModeAllowsTool('ask', {
      sideEffect: 'idempotent',
      executionPin: { capability: 'project.files.write' }
    })
  ).toBe(false);
  expect(
    taskModeAllowsTool('ask', {
      sideEffect: 'idempotent',
      executionPin: { capability: 'whiteboard.apply' }
    })
  ).toBe(false);
});
it('delegation and continuation cannot widen the parent task mode', () => {
  expect(inheritedTaskMode('ask', 'execute')).toBe('ask');
  expect(inheritedTaskMode('plan', 'execute')).toBe('plan');
  expect(inheritedTaskMode('plan', 'ask')).toBe('ask');
  expect(inheritedTaskMode('execute', 'plan')).toBe('plan');
  expect(inheritedTaskMode(undefined, 'execute')).toBe('execute');
});
