import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { App as AntApp } from 'antd';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  WorkflowEffectJournalView,
  WorkflowNodeRunView,
  WorkflowObservationTimelineEvent
} from '@keeco/shared/api';
import { WorkflowDebugPage } from './WorkflowDebugPage';

vi.mock('@keeco/plugins/sessions/client/hooks/executions', () => ({
  useRuntimeExecutionPages: () => ({
    items: [],
    isLoading: false,
    isError: false,
    isFetchNextPageError: false,
    fetchNextPage: vi.fn(),
    refetch: vi.fn()
  })
}));

afterEach(cleanup);

const timeline: WorkflowObservationTimelineEvent[] = [
  { kind: 'execution', at: '2026-09-08T07:15:00Z' },
  { kind: 'execution', at: '2026-09-08T07:16:30Z' }
];

function renderPage(
  effects: WorkflowEffectJournalView[] = [],
  runs: WorkflowNodeRunView[] = [],
  nodes: { id: string; label: string }[] = [],
  timelineEvents: WorkflowObservationTimelineEvent[] = timeline
) {
  return render(
    <AntApp>
      <MemoryRouter>
        <WorkflowDebugPage
          workflowId="workflow-1"
          workflowName="发布流程"
          hasExecution
          executionStatus="succeeded"
          canvasNodeIds={[]}
          nodes={nodes}
          runs={runs}
          nodeIO={[]}
          outputs={[]}
          timeline={timelineEvents}
          effects={effects}
          inputText=""
          submittedInput=""
          onInputText={() => {}}
          onRerun={() => {}}
          rerunPending={false}
          rerunDisabled={false}
          executionActive={false}
          onClose={() => {}}
          onBack={() => {}}
          onLocate={() => {}}
          onOptimize={() => {}}
          onResume={() => {}}
        />
      </MemoryRouter>
    </AntApp>
  );
}

describe('WorkflowDebugPage', () => {
  it('dates each timeline event so consecutive runs are distinguishable', async () => {
    renderPage();
    fireEvent.click(screen.getByRole('tab', { name: '调用过程' }));
    const items = await screen.findAllByRole('listitem');
    // Every server-built timeline event carries kind:'execution', so without
    // its timestamp every row reads identically; the sibling debug history
    // list dates each row and this trace must not drop the event time.
    const times = items
      .map((item) => item.querySelector('time')?.dateTime)
      .filter((value): value is string => Boolean(value));
    expect(times).toContain('2026-09-08T07:15:00Z');
    expect(times).toContain('2026-09-08T07:16:30Z');
  });

  it('names each timeline event by its real type instead of collapsing every row to the execution label', async () => {
    renderPage(
      [],
      [],
      [],
      [
        { kind: 'execution', type: 'run.started', at: '2026-09-08T07:15:00Z' },
        { kind: 'execution', type: 'graph.transition', at: '2026-09-08T07:15:30Z' },
        { kind: 'execution', type: 'run.succeeded', at: '2026-09-08T07:16:30Z' }
      ]
    );
    fireEvent.click(screen.getByRole('tab', { name: '调用过程' }));
    const rows = await screen.findAllByRole('listitem');
    const text = rows.map((row) => row.textContent ?? '').join('\n');
    // The server stamps every timeline row kind:'execution' and carries the
    // real event type; rendering only kind+detail makes every row read
    // 执行启动 · 已创建本次执行 and hides the run.succeeded/run.failed outcome.
    expect(text).toMatch(/执行成功|执行结束|运行成功/);
    expect(text).not.toMatch(/已创建本次执行[\s\S]*已创建本次执行[\s\S]*已创建本次执行/);
  });

  it('localizes an effect status instead of leaking the raw ledger code', async () => {
    renderPage([
      {
        id: 'effect-succeeded',
        nodeRunId: 'run-1',
        class: 'idempotent',
        status: 'succeeded',
        requestDigest: 'digest-1',
        attemptNumber: 1,
        version: 1,
        createdAt: '2026-09-08T07:15:00Z',
        updatedAt: '2026-09-08T07:15:00Z'
      },
      {
        id: 'effect-unknown',
        nodeRunId: 'run-2',
        class: 'external-unknown',
        status: 'unknown',
        requestDigest: 'digest-2',
        attemptNumber: 1,
        version: 1,
        createdAt: '2026-09-08T07:16:00Z',
        updatedAt: '2026-09-08T07:16:00Z'
      }
    ]);
    fireEvent.click(screen.getByRole('tab', { name: '调用过程' }));
    const rows = await screen.findAllByRole('listitem');
    const text = rows.map((row) => row.textContent ?? '').join('\n');
    // The observability page localizes the same effect status; the debug trace
    // must not print the raw ledger code (succeeded / unknown).
    expect(text).toMatch(/已执行/);
    expect(text).toMatch(/结果不确定/);
    expect(text).not.toMatch(/\bsucceeded\b/);
    expect(text).not.toMatch(/\bunknown\b/);
  });

  it('distinguishes an idempotent write from an external effect', async () => {
    renderPage([
      {
        id: 'effect-idempotent',
        nodeRunId: 'run-1',
        class: 'idempotent',
        status: 'applied',
        requestDigest: 'digest-1',
        attemptNumber: 1,
        version: 1,
        createdAt: '2026-09-08T07:15:00Z',
        updatedAt: '2026-09-08T07:15:00Z'
      },
      {
        id: 'effect-external',
        nodeRunId: 'run-2',
        class: 'external-unknown',
        status: 'applied',
        requestDigest: 'digest-2',
        attemptNumber: 1,
        version: 1,
        createdAt: '2026-09-08T07:16:00Z',
        updatedAt: '2026-09-08T07:16:00Z'
      }
    ]);
    fireEvent.click(screen.getByRole('tab', { name: '调用过程' }));
    // The server only journals side effects (none are filtered out), so each is
    // either idempotent or external-unknown; labelling every row 外部操作 would
    // misdescribe a retry-safe write as an unverifiable external one.
    const rows = await screen.findAllByRole('listitem');
    const text = rows.map((row) => row.textContent ?? '').join('\n');
    expect(text).toMatch(/可重复写入/);
    expect(text).toMatch(/外部影响/);
  });

  it('names a child execution failure in the debug node trail', () => {
    const runs: WorkflowNodeRunView[] = [
      {
        id: 'run-child',
        nodeId: 'child-call',
        nodeKind: 'SubWorkflow',
        pathId: 'path-child',
        status: 'failed',
        attemptNumber: 1,
        childExecutionId: 'child-execution-1',
        childFailureCode: 'model_provider_timeout',
        version: 1
      }
    ];
    renderPage([], runs, [{ id: 'child-call', label: '调用子流程' }]);
    // A sub-workflow node reports its child execution's failure through
    // childFailureCode; the observability and session step lists fall back to it,
    // so the debug summary must not read a failed child as healthy.
    expect(screen.getAllByText(/模型调用超时/).length).toBeGreaterThan(0);
  });
});
