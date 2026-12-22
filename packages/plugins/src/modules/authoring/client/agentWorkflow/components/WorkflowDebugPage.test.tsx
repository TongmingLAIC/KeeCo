import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { App as AntApp } from 'antd';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkflowObservationTimelineEvent } from '@keeco/shared/api';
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

function renderPage() {
  return render(
    <AntApp>
      <MemoryRouter>
        <WorkflowDebugPage
          workflowId="workflow-1"
          workflowName="发布流程"
          hasExecution
          executionStatus="succeeded"
          canvasNodeIds={[]}
          nodes={[]}
          runs={[]}
          nodeIO={[]}
          outputs={[]}
          timeline={timeline}
          effects={[]}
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
});
