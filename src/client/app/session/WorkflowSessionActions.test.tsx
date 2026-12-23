import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import WorkflowSessionActions from './WorkflowSessionActions';
import type { WorkflowNodeRunView } from '@keeco/shared/api';

const mocks = vi.hoisted(() => ({
  execution: {
    data: { sessionId: 'session-1', status: 'running' },
    isError: false,
    refetch: vi.fn()
  },
  observation: {
    data: {
      nodeRuns: [] as WorkflowNodeRunView[],
      waits: [] as Array<{
        id: string;
        requiresAnswer: boolean;
        question: string;
        answer?: string;
      }>,
      humanTasks: [] as Array<{
        id: string;
        nodeRunId: string;
        status: string;
        decisionCount: number;
      }>
    },
    isError: false,
    refetch: vi.fn()
  },
  observe: vi.fn()
}));
vi.mock('@keeco/shared/hooks', () => ({
  useRuntimeExecution: () => mocks.execution,
  useRuntimeExecutionObservation: (...args: unknown[]) => {
    mocks.observe(...args);
    return mocks.observation;
  }
}));
vi.mock('@keeco/plugins/sessions/client/hooks/executions', () => ({
  useRuntimeExecution: () => mocks.execution,
  useRuntimeExecutionObservation: (...args: unknown[]) => {
    mocks.observe(...args);
    return mocks.observation;
  }
}));
vi.mock('@keeco/plugins/authoring/client/agentWorkflow/components/WorkflowPendingActions', () => ({
  WorkflowPendingActions: ({ readOnly }: { readOnly: boolean }) => (
    <div>{readOnly ? '只读待办' : '可以回答'}</div>
  )
}));
beforeEach(() => {
  mocks.execution.data = { sessionId: 'session-1', status: 'running' };
  mocks.execution.isError = false;
  mocks.observation.data.waits = [];
  mocks.observation.data.humanTasks = [];
  mocks.observation.data.nodeRuns = [];
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
const show = (sessionId = 'session-1', readOnly = false) =>
  render(
    <WorkflowSessionActions
      sessionId={sessionId}
      executionId="execution-1"
      readOnly={readOnly}
      onSettled={vi.fn()}
    />
  );

it('shows only recorded steps with friendly names, actual statuses and no internal identities', () => {
  mocks.execution.data.status = 'failed';
  mocks.observation.data.nodeRuns = [
    {
      id: 'graph:internal-start',
      nodeId: 'internal-node-start',
      nodeKind: 'Start',
      pathId: '',
      status: 'succeeded',
      attemptNumber: 1,
      version: 1
    },
    {
      id: 'graph:internal-loop',
      nodeId: 'internal-node-loop',
      nodeKind: 'Loop',
      displayName: '整理资料',
      pathId: 'internal-path',
      status: 'interrupted',
      attemptNumber: 1,
      version: 1
    },
    {
      id: 'graph:internal-tool',
      nodeId: 'internal-node-tool',
      nodeKind: 'ToolCall',
      displayName: '保存文档',
      pathId: '',
      status: 'unknown',
      attemptNumber: 2,
      version: 1
    }
  ];
  const { container } = show();
  expect(screen.getByText('工作流步骤 · 3 项记录')).toBeTruthy();
  expect(screen.getByText('整理资料：执行已停止')).toBeTruthy();
  expect(screen.getByText('保存文档：结果待确认（第 2 次尝试）')).toBeTruthy();
  expect(container.textContent).not.toMatch(/internal-|graph:/);
  expect(container.textContent).not.toContain('结束');
});

it('shows each step’s latency and failure reason, matching the observability page', () => {
  mocks.execution.data.status = 'failed';
  mocks.observation.data.nodeRuns = [
    {
      id: 'graph:node-slow',
      nodeId: 'node-slow',
      nodeKind: 'ToolCall',
      displayName: '抓取数据',
      pathId: '',
      status: 'succeeded',
      attemptNumber: 1,
      version: 1,
      startedAt: '2026-12-20T01:00:00.000Z',
      completedAt: '2026-12-20T01:00:02.500Z'
    },
    {
      id: 'graph:node-failed',
      nodeId: 'node-failed',
      nodeKind: 'ToolCall',
      displayName: '保存文档',
      pathId: '',
      status: 'failed',
      attemptNumber: 1,
      version: 1,
      failureCode: 'deadline_exceeded'
    }
  ];
  const { container } = show();
  // The observability page shows each node's latency and failure reason; the
  // session step list must not drop them and leave only status.
  expect(container.textContent).toContain('2.5s');
  expect(container.textContent).toContain('超时');
});

it('shows a loop node’s iteration, matching the observability page', () => {
  mocks.execution.data.status = 'running';
  mocks.observation.data.nodeRuns = [
    {
      id: 'graph:node-loop',
      nodeId: 'node-loop',
      nodeKind: 'Loop',
      displayName: '逐条处理',
      pathId: '',
      status: 'running',
      iteration: 2,
      attemptNumber: 1,
      version: 1
    }
  ];
  const { container } = show();
  // The observability page shows a loop node's iteration ("第 N 轮"); the
  // session step list must not drop it and leave a repeated run unexplained.
  expect(container.textContent).toContain('第 3 轮');
});

it('does not create workflow steps when the observation has no node facts', () => {
  show();
  expect(screen.queryByText(/工作流步骤/)).toBeNull();
});

it('restores the same execution pending actions and respects session read-only state', () => {
  show('session-1', true);
  expect(screen.getByText('只读待办')).toBeTruthy();
  expect(mocks.observe).toHaveBeenCalledWith(
    'execution-1',
    expect.objectContaining({ enabled: true })
  );
});
it('does not expose actions or read observation for a referenced parent/fork session', () => {
  show('other-session');
  expect(screen.queryByText('可以回答')).toBeNull();
  expect(mocks.observe).toHaveBeenCalledWith(
    'execution-1',
    expect.objectContaining({ enabled: false })
  );
});
it('shows the persisted answer after completion and refreshes terminal observation', () => {
  mocks.execution.data.status = 'succeeded';
  mocks.observation.data.waits = [
    { id: 'wait-1', requiresAnswer: true, question: '请输入标记', answer: '继续' }
  ];
  show();
  expect(screen.getByText('请输入标记')).toBeTruthy();
  expect(screen.getByText('已回答：继续')).toBeTruthy();
  expect(screen.queryByText('可以回答')).toBeNull();
  expect(mocks.observation.refetch).toHaveBeenCalled();
});
it('offers a read retry when execution detail fails', () => {
  mocks.execution.isError = true;
  show();
  expect(screen.getByRole('alert').textContent).toContain('工作流状态读取失败');
  expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();
});

it.each(['approved', 'rejected', 'timed_out', 'cancelled', 'pending'])(
  'preserves the actual approval status %s without inferring it from run success',
  (status) => {
    mocks.execution.data.status = 'succeeded';
    mocks.observation.data.humanTasks = [
      {
        id: 'approval-1',
        nodeRunId: 'node-1',
        status,
        decisionCount: status === 'timed_out' || status === 'cancelled' ? 0 : 1
      }
    ];
    show();
    const labels: Record<string, string> = {
      approved: '已通过',
      rejected: '已拒绝',
      timed_out: '已超时',
      cancelled: '已取消',
      pending: '等待其他审批人'
    };
    expect(screen.getByText(`人工审批：${labels[status]}`)).toBeTruthy();
    if (status !== 'approved') expect(screen.queryByText('人工审批：已通过')).toBeNull();
  }
);

it('does not invent an approval decision for an untouched or unknown task status', () => {
  mocks.execution.data.status = 'succeeded';
  mocks.observation.data.humanTasks = [
    { id: 'approval-1', nodeRunId: 'node-1', status: 'pending', decisionCount: 0 },
    { id: 'approval-2', nodeRunId: 'node-2', status: 'future-status', decisionCount: 1 }
  ];
  show();
  expect(screen.queryByText(/人工审批/)).toBeNull();
});

it.each(['rejected', 'approved'])(
  'explains a stopped workflow using the actual %s decision',
  (status) => {
    mocks.execution.data.status = 'failed';
    mocks.observation.data.humanTasks = [
      { id: 'approval-1', nodeRunId: 'node-1', status, decisionCount: 1 }
    ];
    show();
    expect(screen.getByRole('status').textContent).toBe(
      status === 'rejected' ? '审批已拒绝，工作流已停止' : '工作流运行失败'
    );
  }
);
