// @vitest-environment jsdom

import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { Workflow } from '@keeco/shared/api/types/workflow';
import { WorkflowDraftCell, WorkflowIdentityCell, WorkflowUsageCell } from './WorkflowListPage';

const workflow: Workflow = {
  id: 'wf-报销问答',
  name: '报销制度问答',
  description: '根据制度回答报销问题',
  version: 3,
  createdBy: 'user-author',
  updatedBy: 'lihua',
  graph: {
    nodeCount: 4,
    kinds: [
      { kind: 'Start', count: 1 },
      { kind: 'ModelCall', count: 2 },
      { kind: 'End', count: 1 }
    ]
  }
};

describe('WorkflowIdentityCell', () => {
  it('renders the authored goal and does not invent a publish status', () => {
    render(<WorkflowIdentityCell workflow={workflow} />);

    expect(screen.getByText('报销制度问答')).toBeTruthy();
    expect(screen.getByText('根据制度回答报销问题')).toBeTruthy();
    expect(screen.queryByText('已发布')).toBeNull();
  });

  it('replaces the factory placeholder with an empty-goal hint', () => {
    render(
      <WorkflowIdentityCell workflow={{ ...workflow, description: '描述这个工作流要完成的目标' }} />
    );

    expect(screen.getByText('尚未填写目标')).toBeTruthy();
  });
});

describe('WorkflowUsageCell', () => {
  it('shows the execution tallies the list read carries', () => {
    render(
      <WorkflowUsageCell workflow={{ ...workflow, usage: { total: 12, failed: 1, active: 0 } }} />
    );
    // The API returns usage tallies for the list view and a presenter exists;
    // the list must not drop the counts it was handed.
    expect(screen.getByText('12 次')).toBeTruthy();
    expect(screen.getByText(/1 次失败/)).toBeTruthy();
  });

  it('says a workflow has not been used instead of inventing runs', () => {
    render(
      <WorkflowUsageCell workflow={{ ...workflow, usage: { total: 0, failed: 0, active: 0 } }} />
    );
    expect(screen.getByText('尚未使用')).toBeTruthy();
  });
});

describe('WorkflowDraftCell', () => {
  it('shows revision number and unchecked state when attention is not set', () => {
    render(<WorkflowDraftCell workflow={{ ...workflow, attention: undefined }} />);

    expect(screen.getByText('已保存 · 修订 3')).toBeTruthy();
    expect(screen.getByText('尚未检查')).toBeTruthy();
    expect(screen.queryByText('尚未编排')).toBeNull();
  });

  it('shows a passed check when attention is ready', () => {
    render(<WorkflowDraftCell workflow={{ ...workflow, attention: 'ready' }} />);

    expect(screen.getByText('检查通过')).toBeTruthy();
    expect(screen.queryByText('修订3')).toBeNull();
  });

  it('shows issue count when attention has issues', () => {
    render(<WorkflowDraftCell workflow={{ ...workflow, attention: 'issues', issueCount: 2 }} />);

    expect(screen.getByText('2 项待处理')).toBeTruthy();
    expect(screen.queryByText('已保存 · 修订 3')).toBeNull();
  });
});
