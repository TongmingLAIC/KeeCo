import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import {
  InteractionSteps,
  interactionPhase,
  interactionStatusLabel,
  type InteractionStepFacts
} from './InteractionSteps';

afterEach(cleanup);

const facts = (overrides: Partial<InteractionStepFacts>): InteractionStepFacts => ({
  mode: 'agent',
  waitingOn: 'agent_step',
  nodeConfirmed: true,
  inFlightCount: 0,
  ...overrides
});

it('阶段推导：代理、确认中、人工', () => {
  expect(interactionPhase(facts({}))).toBe('agent');
  expect(interactionPhase(facts({ mode: 'human', nodeConfirmed: false }))).toBe('confirming');
  expect(interactionPhase(facts({ mode: 'human', nodeConfirmed: true }))).toBe('human');
});

it('状态行文本覆盖四类当前事实', () => {
  expect(interactionStatusLabel(facts({}))).toBe('代理执行中');
  expect(interactionStatusLabel(facts({ waitingOn: 'nothing' }))).toBe('代理待命');
  expect(
    interactionStatusLabel(facts({ mode: 'human', nodeConfirmed: false, inFlightCount: 2 }))
  ).toBe('节点确认中（2 项未决）');
  expect(
    interactionStatusLabel(facts({ mode: 'human', nodeConfirmed: true, waitingOn: 'human_input' }))
  ).toBe('人工接管中，等待输入');
});

it('步骤条按序标出当前/已完成/未达', () => {
  render(<InteractionSteps facts={facts({ mode: 'human', nodeConfirmed: true })} />);
  const items = screen
    .getAllByRole('listitem')
    .map((item) => [item.textContent, item.getAttribute('data-state')] as const);
  expect(items).toEqual([
    ['代理执行', 'done'],
    ['节点确认', 'done'],
    ['人工接管', 'current'],
    ['交还代理', 'pending']
  ]);
});
