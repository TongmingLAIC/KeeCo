import { describe, expect, it } from 'vitest';
import type { ControlEdge } from '@keeco/contracts/graph-definition';
import { createCatalogNode } from './agentDraftFactory';
import {
  isWorkflowBranchPort,
  workflowAmbiguousControlTargets,
  workflowCatalogInsertionContext,
  workflowControlPortLabel
} from './workflowPorts';

describe('workflow control-port presentation', () => {
  it('presents system control ports as workflow language without changing their identifiers', () => {
    expect(workflowControlPortLabel('success')).toBe('下一步');
    expect(workflowControlPortLabel('if')).toBe('满足条件');
    expect(workflowControlPortLabel('else')).toBe('否则');
    expect(workflowControlPortLabel('default')).toBe('否则');
    expect(workflowControlPortLabel('timeout')).toBe('超时');
    expect(workflowControlPortLabel('other')).toBe('其他');
  });

  it('humanizes generated branch names while preserving authored names', () => {
    expect(workflowControlPortLabel('branch-2')).toBe('分支 2');
    expect(workflowControlPortLabel('route-3')).toBe('路由 3');
    expect(workflowControlPortLabel('approved')).toBe('approved');
    expect(workflowControlPortLabel('approved', 'input')).toBe('进入 · approved');
  });

  it('only treats semantic exits as branch paths', () => {
    expect(isWorkflowBranchPort('control')).toBe(false);
    expect(isWorkflowBranchPort('success')).toBe(false);
    expect(isWorkflowBranchPort('if')).toBe(true);
    expect(isWorkflowBranchPort('error')).toBe(true);
  });

  it('keeps converged runtime paths ambiguous until edge-level traces are available', () => {
    const edges: ControlEdge[] = [
      {
        from: { nodeId: 'condition', port: 'if' },
        to: { nodeId: 'join', port: 'approved' }
      },
      {
        from: { nodeId: 'condition', port: 'else' },
        to: { nodeId: 'join', port: 'rejected' }
      },
      {
        from: { nodeId: 'join', port: 'success' },
        to: { nodeId: 'end', port: 'control' }
      }
    ];

    expect([...workflowAmbiguousControlTargets(edges)]).toEqual(['join']);
  });

  it('keeps catalog clicks detached regardless of graph context or selection', () => {
    const start = createCatalogNode('Start', 'start');
    const end = createCatalogNode('End', 'end');
    const condition = createCatalogNode('Condition', 'condition');
    const detached = {
      mode: 'free',
      text: '单击独立添加，不会自动连线；拖到连线上可直接插入',
      intent: {}
    };

    expect(workflowCatalogInsertionContext()).toEqual(detached);
    expect(
      workflowCatalogInsertionContext({
        nodes: [start, end],
        controlEdges: [
          {
            from: { nodeId: start.id, port: 'success' },
            to: { nodeId: end.id, port: 'control' }
          }
        ]
      })
    ).toEqual(detached);
    expect(
      workflowCatalogInsertionContext({
        nodes: [condition],
        controlEdges: [],
        selectedNodeId: condition.id
      })
    ).toEqual(detached);
  });
});
