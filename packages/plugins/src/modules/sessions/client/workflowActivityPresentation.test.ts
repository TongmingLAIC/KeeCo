import { describe, expect, it } from 'vitest';
import type { WorkflowControlTokenView, WorkflowExecutionObservationView } from '@keeco/shared/api';
import {
  buildWorkflowActivityTrace,
  isTerminalWorkflowExecutionStatus,
  presentWorkflowActivity,
  workflowExecutionStatusLabel,
  workflowNodeKindTitle,
  workflowNodeRunStatusLabel
} from './workflowActivityPresentation';

function observation(
  overrides: Partial<WorkflowExecutionObservationView> = {}
): WorkflowExecutionObservationView {
  return {
    execution: { id: 'wf-exec-1', status: 'running' },
    nodeRuns: [],
    tokens: [],
    checkpoints: [],
    waits: [],
    humanTasks: [],
    effects: [],
    timeline: [],
    nodeIO: [],
    summary: {} as WorkflowExecutionObservationView['summary'],
    ...overrides
  } as WorkflowExecutionObservationView;
}

function nodeRun(overrides: Record<string, unknown> = {}) {
  return {
    id: 'nr-1',
    nodeId: 'node-1',
    nodeKind: 'ModelCall',
    pathId: 'p1',
    status: 'succeeded',
    attemptNumber: 1,
    version: 1,
    ...overrides
  };
}

describe('workflowNodeKindTitle', () => {
  it('maps known kinds to product vocabulary', () => {
    expect(workflowNodeKindTitle('ModelCall')).toBe('大模型调用');
    expect(workflowNodeKindTitle('MessageReply')).toBe('回复消息');
    expect(workflowNodeKindTitle('IntentDetector')).toBe('意图识别');
    // The authoring catalog names these; the observability node list must not
    // degrade a sub-workflow or human-question node to the generic label.
    expect(workflowNodeKindTitle('SubWorkflow')).toBe('子工作流');
    expect(workflowNodeKindTitle('Question')).toBe('人机问答');
  });

  it('degrades unknown kinds to a generic label', () => {
    expect(workflowNodeKindTitle('SomethingNew')).toBe('工作流节点');
  });
});

describe('execution status helpers', () => {
  it('labels execution statuses in Chinese', () => {
    expect(workflowExecutionStatusLabel('running')).toBe('执行中');
    expect(workflowExecutionStatusLabel('dead_letter')).toBe('已终止');
    expect(workflowExecutionStatusLabel('mystery')).toBe('状态未知');
  });

  it('recognizes terminal execution statuses', () => {
    expect(isTerminalWorkflowExecutionStatus('succeeded')).toBe(true);
    expect(isTerminalWorkflowExecutionStatus('failed')).toBe(true);
    expect(isTerminalWorkflowExecutionStatus('cancelled')).toBe(true);
    expect(isTerminalWorkflowExecutionStatus('dead_letter')).toBe(true);
    expect(isTerminalWorkflowExecutionStatus('running')).toBe(false);
    expect(isTerminalWorkflowExecutionStatus('waiting')).toBe(false);
    expect(isTerminalWorkflowExecutionStatus('')).toBe(false);
  });

  it('labels node run statuses', () => {
    expect(workflowNodeRunStatusLabel('waiting')).toBe('等待中');
    expect(workflowNodeRunStatusLabel('compensated')).toBe('已补偿');
    expect(workflowNodeRunStatusLabel('mystery')).toBe('状态未知');
  });

  it('labels the interrupted, unknown and timed-out node run statuses', () => {
    // The workflow runtime reports these from the driver journal and call
    // receipts; the observability node list must not read them as 状态未知.
    expect(workflowNodeRunStatusLabel('interrupted')).toBe('执行已停止');
    expect(workflowNodeRunStatusLabel('unknown')).toBe('结果待确认');
    expect(workflowNodeRunStatusLabel('timed_out')).toBe('已超时');
    expect(workflowNodeRunStatusLabel('not_run')).toBe('未运行');
  });
});

describe('presentWorkflowActivity', () => {
  it('projects node rows with display names, fallbacks and counts', () => {
    const presentation = presentWorkflowActivity(
      observation({
        nodeRuns: [
          nodeRun({
            id: 'nr-a',
            nodeId: 'a',
            displayName: '生成摘要',
            status: 'succeeded',
            startedAt: '2026-08-17T03:00:00Z',
            completedAt: '2026-08-17T03:00:00.900Z'
          }),
          nodeRun({
            id: 'nr-b',
            nodeId: 'b',
            nodeKind: 'MessageReply',
            status: 'running',
            startedAt: '2026-08-17T03:00:01Z'
          }),
          nodeRun({ id: 'nr-c', nodeId: 'c', status: 'skipped' }),
          nodeRun({ id: 'nr-d', nodeId: 'd', status: 'failed', failureCode: 'provider_error' })
        ]
      })
    );
    expect(presentation.executionId).toBe('wf-exec-1');
    expect(presentation.status).toBe('running');
    expect(presentation.terminal).toBe(false);
    expect(presentation.nodeRows.map((row) => row.title)).toEqual([
      '生成摘要',
      '回复消息',
      '大模型调用',
      '大模型调用'
    ]);
    expect(presentation.succeededCount).toBe(2);
    expect(presentation.runningCount).toBe(1);
    expect(presentation.failedCount).toBe(1);
    expect(presentation.nodeRows[3].failureCode).toBe('provider_error');
  });

  it('sorts unstarted rows after started rows and keeps started order', () => {
    const presentation = presentWorkflowActivity(
      observation({
        nodeRuns: [
          nodeRun({
            id: 'nr-later',
            nodeId: 'later',
            status: 'running',
            startedAt: '2026-08-17T03:00:09Z'
          }),
          nodeRun({
            id: 'nr-earlier',
            nodeId: 'earlier',
            status: 'succeeded',
            startedAt: '2026-08-17T03:00:02Z'
          }),
          nodeRun({ id: 'nr-pending', nodeId: 'pending', status: 'pending' })
        ]
      })
    );
    expect(presentation.nodeRows.map((row) => row.nodeId)).toEqual(['earlier', 'later', 'pending']);
  });

  it('formats iteration badges and latency', () => {
    const presentation = presentWorkflowActivity(
      observation({
        nodeRuns: [
          nodeRun({
            id: 'nr-fast',
            nodeId: 'fast',
            status: 'succeeded',
            startedAt: '2026-08-17T03:00:00.100Z',
            completedAt: '2026-08-17T03:00:00.320Z'
          }),
          nodeRun({
            id: 'nr-loop',
            nodeId: 'loop',
            status: 'running',
            iteration: 3,
            startedAt: '2026-08-17T03:00:01Z',
            completedAt: '2026-08-17T03:00:02.500Z'
          }),
          nodeRun({ id: 'nr-first', nodeId: 'first', status: 'succeeded', iteration: 0 })
        ]
      })
    );
    expect(presentation.nodeRows.find((row) => row.id === 'nr-fast')?.latencyLabel).toBe('220ms');
    expect(presentation.nodeRows.find((row) => row.id === 'nr-loop')?.iterationLabel).toBe(
      '第 4 轮'
    );
    expect(presentation.nodeRows.find((row) => row.id === 'nr-loop')?.latencyLabel).toBe('1.5s');
    expect(presentation.nodeRows.find((row) => row.id === 'nr-first')?.iterationLabel).toBe(
      undefined
    );
  });

  it('marks terminal executions and tolerates empty node runs', () => {
    const presentation = presentWorkflowActivity(
      observation({
        execution: {
          id: 'wf-exec-2',
          status: 'succeeded'
        } as WorkflowExecutionObservationView['execution']
      })
    );
    expect(presentation.terminal).toBe(true);
    expect(presentation.statusLabel).toBe('已完成');
    expect(presentation.nodeRows).toEqual([]);
  });
});

describe('buildWorkflowActivityTrace', () => {
  function token(overrides: Partial<WorkflowControlTokenView> = {}): WorkflowControlTokenView {
    return {
      id: 'token',
      fromNodeId: 'fork',
      fromPort: 'left',
      toNodeId: 'a',
      toPort: 'in',
      sourcePathId: 'root',
      sourceIteration: 0,
      pathId: 'left',
      parentPathId: 'root',
      parentIteration: 0,
      iteration: 0,
      status: 'consumed',
      version: 1,
      ...overrides
    };
  }
  it('groups only the exact Parallel occurrence and retains the joined main path', () => {
    const rows = presentWorkflowActivity(
      observation({
        nodeRuns: [
          nodeRun({ id: '1', nodeId: 'fork', nodeKind: 'Parallel', pathId: 'root', iteration: 0 }),
          nodeRun({
            id: '2',
            nodeId: 'a',
            pathId: 'left',
            parentPathId: 'root',
            parentIteration: 0
          }),
          nodeRun({
            id: '3',
            nodeId: 'nested',
            nodeKind: 'Parallel',
            pathId: 'right',
            parentPathId: 'root',
            parentIteration: 0
          }),
          nodeRun({
            id: '4',
            nodeId: 'b',
            pathId: 'inner',
            parentPathId: 'right',
            parentIteration: 0
          }),
          nodeRun({
            id: '5',
            nodeId: 'join',
            nodeKind: 'Join',
            pathId: 'root',
            parentPathId: 'root'
          }),
          nodeRun({ id: '6', nodeId: 'fork', nodeKind: 'Parallel', pathId: 'root', iteration: 1 }),
          nodeRun({
            id: '7',
            nodeId: 'a',
            pathId: 'left-next',
            parentPathId: 'root',
            parentIteration: 1
          })
        ]
      })
    ).nodeRows;
    const result = buildWorkflowActivityTrace(rows, [
      token(),
      token({ pathId: 'right' }),
      token({
        fromNodeId: 'nested',
        sourcePathId: 'right',
        pathId: 'inner',
        parentPathId: 'right'
      }),
      token({ sourceIteration: 1, parentIteration: 1, pathId: 'left-next' })
    ]);
    expect(result.map(({ row }) => row.id)).toEqual(['1', '5', '6']);
    expect(
      result[0].branches.map(({ pathId, items }) => [pathId, items.map(({ row }) => row.id)])
    ).toEqual([
      ['left', ['2']],
      ['right', ['3']]
    ]);
    expect(result[0].branches[1].items[0].branches[0].items[0].row.id).toBe('4');
    expect(result[2].branches[0].items[0].row.id).toBe('7');
  });

  it('keeps loops, unrelated paths and missing/skipped tokens flat without losing records', () => {
    const rows = presentWorkflowActivity(
      observation({
        nodeRuns: [
          nodeRun({ id: '1', nodeId: 'fork', nodeKind: 'Loop', pathId: 'root', iteration: 0 }),
          nodeRun({ id: '2', pathId: 'left', parentPathId: 'root', parentIteration: 0 }),
          nodeRun({ id: '3', nodeId: 'fork', nodeKind: 'Parallel', pathId: 'other', iteration: 0 }),
          nodeRun({ id: '4', nodeId: 'fork', nodeKind: 'Parallel', pathId: 'root', iteration: 2 })
        ]
      })
    ).nodeRows;
    for (const tokens of [
      [],
      [token()],
      [token({ sourceIteration: 2, parentIteration: 2, status: 'skipped' })]
    ]) {
      const result = buildWorkflowActivityTrace(rows, tokens);
      expect(result.map(({ row }) => row.id)).toEqual(['1', '2', '3', '4']);
      expect(result.every(({ branches }) => branches.length === 0)).toBe(true);
    }
  });
});
