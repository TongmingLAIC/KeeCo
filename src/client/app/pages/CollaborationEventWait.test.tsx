import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { CollaborationRunView } from '@keeco/shared/api';
import {
  CollaborationEventWaitNotice,
  CollaborationEventWaitTrace
} from './CollaborationEventWait';

afterEach(cleanup);

it.each(['completed', 'passed'] as const)(
  'shows the actual failed result for a %s condition without offering another stop',
  (condition) => {
    const unmet = condition === 'passed';
    const run: CollaborationRunView = {
      collaborationId: 'evaluation-collaboration',
      runId: 'evaluation-task',
      status: 'failed',
      strategy: 'supervisor',
      goal: { id: 'goal', title: '发布检查', outcome: '', successCriteria: [] },
      steps: [],
      usage: { tokens: 0, costMicros: 0, maxTokens: 0, maxCostMicros: 0, handoffs: 0, replans: 0 },
      createdAt: '2026-09-10T10:00:00Z',
      updatedAt: '2026-09-10T10:01:00Z',
      presentation: {
        lifecycle: 'terminal',
        stage: 3,
        label: '任务已结束',
        detail: '',
        activity: '',
        tone: 'danger',
        allowedActions: []
      },
      eventWaits: [
        {
          id: 'wait',
          matterId: 'matter',
          objectType: 'test_result',
          objectRef: 'evaluation:test-run',
          expectedCondition: condition,
          state: unmet ? 'unmet' : 'satisfied',
          label: unmet ? '测试结果未满足条件' : '测试已结束',
          detail: unmet
            ? '本次评测已结束，结果为“未通过”；等待要求为“通过”。'
            : '已收到测试结果：未通过。',
          startedAt: '2026-09-10T10:00:00Z',
          completedAt: '2026-09-10T10:01:00Z',
          receipt: `sha256:${'a'.repeat(64)}`
        }
      ]
    };
    render(
      <>
        <CollaborationEventWaitNotice run={run} history onStop={vi.fn()} />
        <CollaborationEventWaitTrace run={run} />
      </>
    );
    expect(screen.getByRole('group', { name: '条件等待' }).textContent).toContain('未通过');
    expect(screen.queryByRole('button', { name: '停止等待' })).toBeNull();
    const conditionText = screen.getByText(unmet ? '通过' : '测试结束');
    expect(conditionText.closest('details')?.hasAttribute('open')).toBe(false);
    expect(screen.queryByText('completed')).toBeNull();
  }
);

it('shows an acknowledged stop before its detailed wait receipt arrives without inventing a timestamp', () => {
  const run: CollaborationRunView = {
    collaborationId: 'collaboration-1',
    runId: 'run-1',
    status: 'running',
    strategy: 'supervisor',
    goal: { id: 'goal-1', title: '等待原文档更新', outcome: '', successCriteria: [] },
    steps: [],
    usage: { tokens: 0, costMicros: 0, maxTokens: 0, maxCostMicros: 0, handoffs: 0, replans: 0 },
    createdAt: '2026-09-10T07:09:36Z',
    updatedAt: '2026-09-10T07:09:36Z',
    presentation: {
      lifecycle: 'waiting',
      stage: 2,
      label: '等待文档更新',
      detail: '',
      activity: '',
      tone: 'waiting',
      allowedActions: ['cancel']
    },
    eventWaits: [
      {
        id: 'wait-1',
        matterId: 'matter-1',
        objectType: 'document_version',
        objectRef: 'document-1',
        expectedCondition: 'v7',
        state: 'pending',
        label: '等待文档更新',
        detail: '保存v7后继续',
        startedAt: '2026-09-10T07:09:36Z'
      }
    ]
  };
  const before = structuredClone(run.eventWaits);
  const stop = vi.fn();
  const { rerender } = render(<CollaborationEventWaitNotice run={run} onStop={stop} />);
  expect(screen.getByRole('button', { name: '停止等待' })).toBeTruthy();
  run.status = 'cancelled';
  run.presentation.lifecycle = 'terminal';
  rerender(<CollaborationEventWaitNotice run={run} onStop={stop} />);
  expect(screen.getByRole('status', { name: '条件等待' }).getAttribute('data-wait-state')).toBe(
    'cancelled'
  );
  expect(screen.getByText('等待已停止')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '停止等待' })).toBeNull();
  expect(screen.queryByText('保存v7后继续')).toBeNull();
  expect(run.eventWaits).toEqual(before);
  run.status = 'failed';
  rerender(<CollaborationEventWaitNotice run={run} history onStop={stop} />);
  expect(screen.getByRole('group', { name: '条件等待' }).textContent).toContain('等待已中断');

  run.eventWaits = [
    {
      ...run.eventWaits![0]!,
      state: 'satisfied',
      label: '等待条件已满足',
      detail: '已收到v7回执',
      completedAt: '2026-09-10T07:12:44Z',
      receipt: `sha256:${'a'.repeat(64)}`
    }
  ];
  rerender(<CollaborationEventWaitNotice run={run} history />);
  expect(screen.getByText('等待条件已满足')).toBeTruthy();
  expect(screen.queryByText('等待已中断')).toBeNull();
});

it('names an unknown expected condition in Chinese instead of leaking the raw code', () => {
  const run: CollaborationRunView = {
    collaborationId: 'evaluation-collaboration',
    runId: 'evaluation-task',
    status: 'failed',
    strategy: 'supervisor',
    goal: { id: 'goal', title: '发布检查', outcome: '', successCriteria: [] },
    steps: [],
    usage: { tokens: 0, costMicros: 0, maxTokens: 0, maxCostMicros: 0, handoffs: 0, replans: 0 },
    createdAt: '2026-09-10T10:00:00Z',
    updatedAt: '2026-09-10T10:01:00Z',
    presentation: {
      lifecycle: 'terminal',
      stage: 3,
      label: '任务已结束',
      detail: '',
      activity: '',
      tone: 'danger',
      allowedActions: []
    },
    eventWaits: [
      {
        id: 'wait',
        matterId: 'matter',
        objectType: 'test_result',
        objectRef: 'evaluation:test-run',
        expectedCondition: 'future_condition',
        state: 'satisfied',
        label: '等待条件已满足',
        detail: '已收到条件回执',
        startedAt: '2026-09-10T10:00:00Z',
        completedAt: '2026-09-10T10:01:00Z',
        receipt: `sha256:${'a'.repeat(64)}`
      }
    ]
  };
  render(<CollaborationEventWaitTrace run={run} />);
  expect(screen.getByText('条件未明确')).toBeTruthy();
  expect(screen.queryByText(/future_condition/)).toBeNull();
});
