import { describe, expect, it } from 'vitest';
import type { ControlEdge } from '@keeco/contracts/graph-definition';
import { createCatalogNode, createInitialWorkflowSpec } from './agentDraftFactory';
import { bindWorkflowStructuredJoin } from './workflowResourceBinding';
import { validateWorkflowGraph } from './workflowValidation';
import {
  controlConnectionIssue,
  copyWorkflowSubgraph,
  planDroppedNodeInsertion,
  planDroppedStructuredNodeInsertion,
  planNodeDeletion,
  planNodeGroupDeletion,
  planNodeDuplication,
  planSerialGraphConnection,
  planSerialNodeInsertion,
  planStructuredNodeInsertion,
  planWorkflowSubgraphPaste,
  workflowControlFlowPresentation,
  workflowControlFlowStructureKey
} from './workflowGraphEditing';

function initialSpec() {
  return createInitialWorkflowSpec({
    key: 'serial-editing',
    name: '串行编排',
    goal: '验证产品级图编辑语义',
    sandbox: false
  });
}

describe('planSerialGraphConnection', () => {
  it('replaces a shortcut edge and connects every simple node from left to right', () => {
    const spec = initialSpec();
    const prompt = createCatalogNode('Prompt', 'prompt');
    const transform = createCatalogNode('Transform', 'transform');
    spec.graph.nodes.splice(1, 0, prompt, transform);
    spec.graph.controlEdges = [
      {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: 'end', port: 'control' }
      }
    ];

    expect(
      planSerialGraphConnection(
        spec,
        new Map([
          ['start', { x: 80, y: 120 }],
          ['transform', { x: 520, y: 120 }],
          ['prompt', { x: 300, y: 120 }],
          ['end', { x: 760, y: 120 }]
        ])
      )
    ).toEqual({
      orderedNodeIds: ['start', 'prompt', 'transform', 'end'],
      edgeIndexesToDelete: [0],
      edgesToAdd: [
        {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: 'prompt', port: 'control' }
        },
        {
          from: { nodeId: 'prompt', port: 'success' },
          to: { nodeId: 'transform', port: 'control' }
        },
        {
          from: { nodeId: 'transform', port: 'success' },
          to: { nodeId: 'end', port: 'control' }
        }
      ]
    });
  });

  it('keeps valid adjacent edges while filling only the missing serial step', () => {
    const spec = initialSpec();
    const prompt = createCatalogNode('Prompt', 'prompt');
    spec.graph.nodes.splice(1, 0, prompt);
    spec.graph.controlEdges = [
      {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: 'prompt', port: 'control' }
      }
    ];

    expect(
      planSerialGraphConnection(
        spec,
        new Map([
          ['start', { x: 80, y: 120 }],
          ['prompt', { x: 300, y: 120 }],
          ['end', { x: 520, y: 120 }]
        ])
      )
    ).toEqual({
      orderedNodeIds: ['start', 'prompt', 'end'],
      edgeIndexesToDelete: [],
      edgesToAdd: [
        {
          from: { nodeId: 'prompt', port: 'success' },
          to: { nodeId: 'end', port: 'control' }
        }
      ]
    });
  });

  it('does not guess a serial order for a branching workflow', () => {
    const spec = initialSpec();
    const condition = createCatalogNode('Condition', 'condition');
    spec.graph.nodes.splice(1, 0, condition);
    spec.graph.controlEdges = [];

    expect(
      planSerialGraphConnection(
        spec,
        new Map([
          ['start', { x: 80, y: 120 }],
          ['condition', { x: 300, y: 120 }],
          ['end', { x: 520, y: 120 }]
        ])
      )
    ).toBeUndefined();
  });

  it('offers no repair when the simple workflow is already fully connected', () => {
    const spec = initialSpec();

    expect(
      planSerialGraphConnection(
        spec,
        new Map([
          ['start', { x: 80, y: 120 }],
          ['end', { x: 300, y: 120 }]
        ])
      )
    ).toBeUndefined();
  });
});

describe('workflowControlFlowPresentation', () => {
  it('keeps its structure key stable for form-only edits and changes it for topology edits', () => {
    const spec = initialSpec();
    const prompt = createCatalogNode('Prompt', 'prompt');
    spec.graph.nodes.splice(1, 0, prompt);
    spec.graph.controlEdges = [
      {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: 'prompt', port: 'control' }
      },
      {
        from: { nodeId: 'prompt', port: 'success' },
        to: { nodeId: 'end', port: 'control' }
      }
    ];
    const initialKey = workflowControlFlowStructureKey(spec);

    const formEdit = structuredClone(spec);
    const editedPrompt = formEdit.graph.nodes.find(({ id }) => id === 'prompt');
    if (editedPrompt?.kind !== 'Prompt') throw new Error('prompt fixture is required');
    editedPrompt.config.prompt.template = '只修改节点表单，不改变执行拓扑';
    expect(workflowControlFlowStructureKey(formEdit)).toBe(initialKey);

    const topologyEdit = structuredClone(formEdit);
    topologyEdit.graph.controlEdges[1]!.from.port = 'error';
    expect(workflowControlFlowStructureKey(topologyEdit)).not.toBe(initialKey);
  });

  it('numbers every node in one complete serial execution chain', () => {
    const spec = initialSpec();
    const prompt = createCatalogNode('Prompt', 'prompt');
    spec.graph.nodes.splice(1, 0, prompt);
    spec.graph.controlEdges = [
      {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: 'prompt', port: 'control' }
      },
      {
        from: { nodeId: 'prompt', port: 'success' },
        to: { nodeId: 'end', port: 'control' }
      }
    ];

    const presentation = workflowControlFlowPresentation(spec);

    expect([...presentation.reachableNodeIds]).toEqual(['start', 'prompt', 'end']);
    expect([...presentation.serialStepByNodeId]).toEqual([
      ['start', 1],
      ['prompt', 2],
      ['end', 3]
    ]);
    expect(presentation.serialNodeCount).toBe(3);
  });

  it('marks detached nodes unreachable without pretending the shortcut is the full workflow', () => {
    const spec = initialSpec();
    spec.graph.nodes.splice(1, 0, createCatalogNode('Prompt', 'detached'));

    const presentation = workflowControlFlowPresentation(spec);

    expect([...presentation.reachableNodeIds]).toEqual(['start', 'end']);
    expect(presentation.reachableNodeIds.has('detached')).toBe(false);
    expect(presentation.serialStepByNodeId.size).toBe(0);
  });

  it('keeps branch reachability but omits misleading serial step numbers', () => {
    const spec = initialSpec();
    const condition = createCatalogNode('Condition', 'condition');
    const matched = createCatalogNode('Prompt', 'matched');
    const fallback = createCatalogNode('Prompt', 'fallback');
    spec.graph.nodes.splice(1, 0, condition, matched, fallback);
    spec.graph.controlEdges = [
      {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: 'condition', port: 'control' }
      },
      {
        from: { nodeId: 'condition', port: 'if' },
        to: { nodeId: 'matched', port: 'control' }
      },
      {
        from: { nodeId: 'condition', port: 'else' },
        to: { nodeId: 'fallback', port: 'control' }
      },
      {
        from: { nodeId: 'matched', port: 'success' },
        to: { nodeId: 'end', port: 'control' }
      }
    ];

    const presentation = workflowControlFlowPresentation(spec);

    expect(presentation.reachableNodeIds.has('matched')).toBe(true);
    expect(presentation.reachableNodeIds.has('fallback')).toBe(true);
    expect(presentation.serialStepByNodeId.size).toBe(0);
  });
});

describe('planSerialNodeInsertion', () => {
  it('inserts a palette node between Start and End by default', () => {
    const spec = initialSpec();
    const prompt = createCatalogNode('Prompt', 'prompt');

    expect(planSerialNodeInsertion(spec, prompt)).toEqual({
      mode: 'before-end',
      edgeIndexesToDelete: [0],
      edgesToAdd: [
        {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: 'prompt', port: 'control' }
        },
        {
          from: { nodeId: 'prompt', port: 'success' },
          to: { nodeId: 'end', port: 'control' }
        }
      ]
    });
  });

  it('inserts after the selected serial node and preserves its continuation', () => {
    const spec = initialSpec();
    const prompt = createCatalogNode('Prompt', 'prompt');
    spec.graph.nodes.splice(1, 0, prompt);
    spec.graph.controlEdges = [
      {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: 'prompt', port: 'control' }
      },
      {
        from: { nodeId: 'prompt', port: 'success' },
        to: { nodeId: 'end', port: 'control' }
      }
    ];

    const transform = createCatalogNode('Transform', 'transform');
    expect(planSerialNodeInsertion(spec, transform, { anchorNodeId: prompt.id })).toMatchObject({
      mode: 'after-anchor',
      edgeIndexesToDelete: [1],
      edgesToAdd: [
        {
          from: { nodeId: 'prompt', port: 'success' },
          to: { nodeId: 'transform', port: 'control' }
        },
        {
          from: { nodeId: 'transform', port: 'success' },
          to: { nodeId: 'end', port: 'control' }
        }
      ]
    });
  });

  it('inserts from the exact FlowGram branch port selected by the user', () => {
    const spec = initialSpec();
    const condition = createCatalogNode('Condition', 'condition');
    const matched = createCatalogNode('Prompt', 'matched');
    const fallback = createCatalogNode('Prompt', 'fallback');
    spec.graph.nodes.splice(1, 0, condition, matched, fallback);
    spec.graph.controlEdges = [
      {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: 'condition', port: 'control' }
      },
      {
        from: { nodeId: 'condition', port: 'if' },
        to: { nodeId: 'matched', port: 'control' }
      },
      {
        from: { nodeId: 'condition', port: 'else' },
        to: { nodeId: 'fallback', port: 'control' }
      }
    ];

    const transform = createCatalogNode('Transform', 'transform');
    expect(
      planSerialNodeInsertion(spec, transform, {
        anchorNodeId: condition.id,
        anchorOutputPort: 'if'
      })
    ).toMatchObject({
      mode: 'after-anchor',
      edgeIndexesToDelete: [1],
      edgesToAdd: [
        {
          from: { nodeId: 'condition', port: 'if' },
          to: { nodeId: 'transform', port: 'control' }
        },
        {
          from: { nodeId: 'transform', port: 'success' },
          to: { nodeId: 'matched', port: 'control' }
        }
      ]
    });
  });

  it('inserts into the exact clicked line when one output fans out', () => {
    const spec = initialSpec();
    const first = createCatalogNode('Prompt', 'first');
    const second = createCatalogNode('Prompt', 'second');
    spec.graph.nodes.splice(1, 0, first, second);
    spec.graph.controlEdges = [
      {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: 'first', port: 'control' }
      },
      {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: 'second', port: 'control' }
      }
    ];

    const transform = createCatalogNode('Transform', 'transform');
    expect(
      planSerialNodeInsertion(spec, transform, {
        anchorNodeId: 'start',
        anchorOutputPort: 'success',
        anchorTarget: { nodeId: 'second', inputPort: 'control' }
      })
    ).toEqual({
      mode: 'on-edge',
      edgeIndexesToDelete: [1],
      edgesToAdd: [
        {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: 'transform', port: 'control' }
        },
        {
          from: { nodeId: 'transform', port: 'success' },
          to: { nodeId: 'second', port: 'control' }
        }
      ]
    });
  });

  it('does not reconnect another path when the clicked line is stale', () => {
    const spec = initialSpec();
    const prompt = createCatalogNode('Prompt', 'prompt');

    expect(
      planSerialNodeInsertion(spec, prompt, {
        anchorNodeId: 'start',
        anchorOutputPort: 'success',
        anchorTarget: { nodeId: 'missing', inputPort: 'control' }
      })
    ).toMatchObject({
      mode: 'unconnected',
      edgeIndexesToDelete: [],
      edgesToAdd: [],
      reason: expect.stringContaining('连线已不存在')
    });
  });

  it('does not fall back to another branch when a dragged output is stale', () => {
    const spec = initialSpec();
    const condition = createCatalogNode('Condition', 'condition');
    spec.graph.nodes.splice(1, 0, condition);

    const prompt = createCatalogNode('Prompt', 'prompt');
    expect(
      planSerialNodeInsertion(spec, prompt, {
        anchorNodeId: condition.id,
        anchorOutputPort: 'removed-branch'
      })
    ).toMatchObject({
      mode: 'unconnected',
      edgeIndexesToDelete: [],
      edgesToAdd: [],
      reason: expect.stringContaining('出口已不存在')
    });
  });

  it('does not guess a global continuation inside a subcanvas', () => {
    const spec = initialSpec();
    const prompt = createCatalogNode('Prompt', 'prompt');
    const plan = planSerialNodeInsertion(spec, prompt, {
      visibleNodeIds: new Set(['prompt'])
    });

    expect(plan.mode).toBe('unconnected');
    expect(plan.edgeIndexesToDelete).toEqual([]);
    expect(plan.edgesToAdd).toEqual([]);
  });

  it('keeps an existing chain intact when the new node has no serial continuation', () => {
    const spec = initialSpec();
    const parallel = createCatalogNode('Parallel', 'parallel');
    const plan = planSerialNodeInsertion(spec, parallel, { anchorNodeId: 'start' });

    expect(plan.mode).toBe('unconnected');
    expect(plan.edgeIndexesToDelete).toEqual([]);
    expect(plan.edgesToAdd).toEqual([]);
    expect(plan.reason).toContain('分支端口');
  });

  it.each(['Loop', 'ToolLoop'] as const)(
    'inserts a complete %s control loop into the serial chain',
    (kind) => {
      const spec = initialSpec();
      const loop = createCatalogNode(kind, 'loop');
      const plan = planSerialNodeInsertion(spec, loop);

      expect(plan.mode).toBe('before-end');
      expect(plan.edgeIndexesToDelete).toEqual([0]);
      expect(plan.edgesToAdd).toEqual(
        expect.arrayContaining([
          {
            from: { nodeId: 'start', port: 'success' },
            to: { nodeId: 'loop', port: 'control' }
          },
          {
            from: { nodeId: 'loop', port: 'body' },
            to: { nodeId: 'loop', port: 'continue' }
          },
          {
            from: { nodeId: 'loop', port: 'done' },
            to: { nodeId: 'end', port: 'control' }
          }
        ])
      );
      expect(plan.edgesToAdd).toHaveLength(3);
      expect(
        validateWorkflowGraph({
          ...spec.graph,
          nodes: [...spec.graph.nodes, loop],
          controlEdges: plan.edgesToAdd
        }).issues.filter(({ code }) => code === 'incomplete_control_flow')
      ).toEqual([]);
    }
  );

  it.each(['Loop', 'ToolLoop'] as const)(
    'inserts a serial node into the %s body when its subcanvas root is selected',
    (kind) => {
      const spec = initialSpec();
      const loop = createCatalogNode(kind, 'loop');
      spec.graph.nodes.splice(1, 0, loop);
      spec.graph.controlEdges = [
        {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: 'loop', port: 'control' }
        },
        {
          from: { nodeId: 'loop', port: 'body' },
          to: { nodeId: 'loop', port: 'continue' }
        },
        {
          from: { nodeId: 'loop', port: 'done' },
          to: { nodeId: 'end', port: 'control' }
        }
      ];
      const prompt = createCatalogNode('Prompt', 'prompt');
      const plan = planSerialNodeInsertion(spec, prompt, {
        anchorNodeId: loop.id,
        visibleNodeIds: new Set([loop.id])
      });

      expect(plan).toEqual({
        mode: 'after-anchor',
        edgeIndexesToDelete: [1],
        edgesToAdd: [
          {
            from: { nodeId: 'loop', port: 'body' },
            to: { nodeId: 'prompt', port: 'control' }
          },
          {
            from: { nodeId: 'prompt', port: 'success' },
            to: { nodeId: 'loop', port: 'continue' }
          }
        ]
      });
      expect(
        validateWorkflowGraph({
          ...spec.graph,
          nodes: [...spec.graph.nodes, prompt],
          controlEdges: [
            ...spec.graph.controlEdges.filter((_edge, index) => index !== 1),
            ...plan.edgesToAdd
          ]
        }).issues.filter(({ code }) => code === 'incomplete_control_flow')
      ).toEqual([]);
    }
  );

  it('inserts a dropped node into the closest visible line', () => {
    const spec = initialSpec();
    const prompt = createCatalogNode('Prompt', 'prompt');

    expect(
      planDroppedNodeInsertion(spec, prompt, {
        position: { x: 210, y: 24 },
        nodePositions: new Map([
          ['start', { x: 0, y: 0 }],
          ['end', { x: 420, y: 0 }]
        ])
      })
    ).toEqual({
      mode: 'on-edge',
      edgeIndexesToDelete: [0],
      edgesToAdd: [
        {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: 'prompt', port: 'control' }
        },
        {
          from: { nodeId: 'prompt', port: 'success' },
          to: { nodeId: 'end', port: 'control' }
        }
      ]
    });
  });

  it.each(['Loop', 'ToolLoop'] as const)(
    'keeps the %s body closed when dropping it onto a line',
    (kind) => {
      const spec = initialSpec();
      const loop = createCatalogNode(kind, 'loop');
      const plan = planDroppedNodeInsertion(spec, loop, {
        position: { x: 210, y: 24 },
        nodePositions: new Map([
          ['start', { x: 0, y: 0 }],
          ['end', { x: 420, y: 0 }]
        ])
      });

      expect(plan.mode).toBe('on-edge');
      expect(plan.edgeIndexesToDelete).toEqual([0]);
      expect(plan.edgesToAdd).toEqual(
        expect.arrayContaining([
          {
            from: { nodeId: 'start', port: 'success' },
            to: { nodeId: 'loop', port: 'control' }
          },
          {
            from: { nodeId: 'loop', port: 'body' },
            to: { nodeId: 'loop', port: 'continue' }
          },
          {
            from: { nodeId: 'loop', port: 'done' },
            to: { nodeId: 'end', port: 'control' }
          }
        ])
      );
      expect(plan.edgesToAdd).toHaveLength(3);
    }
  );

  it('keeps a far-away subcanvas drop unconnected instead of using a global line', () => {
    const spec = initialSpec();
    const prompt = createCatalogNode('Prompt', 'prompt');

    expect(
      planDroppedNodeInsertion(spec, prompt, {
        position: { x: 1_000, y: 1_000 },
        nodePositions: new Map([
          ['start', { x: 0, y: 0 }],
          ['end', { x: 420, y: 0 }]
        ]),
        visibleNodeIds: new Set(['prompt'])
      })
    ).toMatchObject({
      mode: 'unconnected',
      edgeIndexesToDelete: [],
      edgesToAdd: []
    });
  });

  it('keeps a far-away main-canvas drop unconnected instead of moving it into the serial path', () => {
    const spec = initialSpec();
    const prompt = createCatalogNode('Prompt', 'prompt');

    expect(
      planDroppedNodeInsertion(spec, prompt, {
        position: { x: 1_000, y: 1_000 },
        nodePositions: new Map([
          ['start', { x: 0, y: 0 }],
          ['end', { x: 420, y: 0 }]
        ])
      })
    ).toMatchObject({
      mode: 'unconnected',
      edgeIndexesToDelete: [],
      edgesToAdd: []
    });
  });
});

describe('planStructuredNodeInsertion', () => {
  it('keeps an intentionally detached branch block internally closed', () => {
    const spec = initialSpec();
    const condition = createCatalogNode('Condition', 'condition');
    const join = createCatalogNode('Join', 'condition-join');
    const staged = bindWorkflowStructuredJoin(
      {
        ...spec,
        graph: {
          ...spec.graph,
          nodes: [...spec.graph.nodes, condition, join]
        }
      },
      {
        sourceNodeId: condition.id,
        joinNodeId: join.id
      }
    );
    const sourceNode = staged.graph.nodes.find(({ id }) => id === condition.id)!;
    const joinNode = staged.graph.nodes.find(({ id }) => id === join.id)!;

    expect(
      planStructuredNodeInsertion(spec, sourceNode, joinNode, {
        detached: true
      })
    ).toEqual({
      mode: 'unconnected',
      reason: '分支框架已创建，请从端口接入主流程。',
      edgeIndexesToDelete: [],
      edgesToAdd: [
        {
          from: { nodeId: 'condition', port: 'if' },
          to: { nodeId: 'condition-join', port: 'if' }
        },
        {
          from: { nodeId: 'condition', port: 'else' },
          to: { nodeId: 'condition-join', port: 'else' }
        }
      ]
    });
  });

  it.each(['Loop', 'ToolLoop'] as const)(
    'inserts a complete condition block into the %s body',
    (kind) => {
      const spec = initialSpec();
      const loop = createCatalogNode(kind, 'loop');
      spec.graph.nodes.splice(1, 0, loop);
      spec.graph.controlEdges = [
        {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: 'loop', port: 'control' }
        },
        {
          from: { nodeId: 'loop', port: 'body' },
          to: { nodeId: 'loop', port: 'continue' }
        },
        {
          from: { nodeId: 'loop', port: 'done' },
          to: { nodeId: 'end', port: 'control' }
        }
      ];
      const condition = createCatalogNode('Condition', 'condition');
      const join = createCatalogNode('Join', 'condition-join');
      const staged = bindWorkflowStructuredJoin(
        {
          ...spec,
          graph: {
            ...spec.graph,
            nodes: [...spec.graph.nodes, condition, join]
          }
        },
        {
          sourceNodeId: condition.id,
          joinNodeId: join.id
        }
      );
      const boundCondition = staged.graph.nodes.find(({ id }) => id === condition.id)!;
      const boundJoin = staged.graph.nodes.find(({ id }) => id === join.id)!;
      const plan = planStructuredNodeInsertion(spec, boundCondition, boundJoin, {
        anchorNodeId: loop.id,
        visibleNodeIds: new Set([loop.id])
      });

      expect(plan.mode).toBe('after-anchor');
      expect(plan.edgeIndexesToDelete).toEqual([1]);
      expect(plan.edgesToAdd[0]).toEqual({
        from: { nodeId: 'loop', port: 'body' },
        to: { nodeId: 'condition', port: 'control' }
      });
      expect(plan.edgesToAdd.at(-1)).toEqual({
        from: { nodeId: 'condition-join', port: 'success' },
        to: { nodeId: 'loop', port: 'continue' }
      });
      expect(
        validateWorkflowGraph({
          ...spec.graph,
          nodes: [...spec.graph.nodes, boundCondition, boundJoin],
          controlEdges: [
            ...spec.graph.controlEdges.filter((_edge, index) => index !== 1),
            ...plan.edgesToAdd
          ]
        }).issues.filter(({ code }) => code === 'incomplete_control_flow')
      ).toEqual([]);
    }
  );

  it('inserts a complete condition and join block before End', () => {
    const spec = initialSpec();
    const condition = createCatalogNode('Condition', 'decision');
    const join = createCatalogNode('Join', 'decision-join');
    if (condition.kind !== 'Condition' || join.kind !== 'Join') {
      throw new Error('fixture requires Condition and Join');
    }
    join.config.join = {
      ...join.config.join,
      sourceNodeId: condition.id,
      mode: 'any',
      branches: ['if', 'else']
    };

    expect(planStructuredNodeInsertion(spec, condition, join)).toEqual({
      mode: 'before-end',
      edgeIndexesToDelete: [0],
      edgesToAdd: [
        {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: 'decision', port: 'control' }
        },
        {
          from: { nodeId: 'decision', port: 'if' },
          to: { nodeId: 'decision-join', port: 'if' }
        },
        {
          from: { nodeId: 'decision', port: 'else' },
          to: { nodeId: 'decision-join', port: 'else' }
        },
        {
          from: { nodeId: 'decision-join', port: 'success' },
          to: { nodeId: 'end', port: 'control' }
        }
      ]
    });
  });

  it('creates both parallel branch lines instead of leaving the node isolated', () => {
    const spec = initialSpec();
    const parallel = createCatalogNode('Parallel', 'parallel');
    const join = createCatalogNode('Join', 'parallel-join');
    if (parallel.kind !== 'Parallel' || join.kind !== 'Join') {
      throw new Error('fixture requires Parallel and Join');
    }
    parallel.config.parallel.joinNodeId = join.id;
    join.config.join = {
      ...join.config.join,
      sourceNodeId: parallel.id,
      branches: parallel.config.parallel.branches
    };

    const plan = planStructuredNodeInsertion(spec, parallel, join, {
      anchorNodeId: 'start'
    });

    expect(plan.mode).toBe('after-anchor');
    expect(plan.edgeIndexesToDelete).toEqual([0]);
    expect(plan.edgesToAdd).toEqual(
      expect.arrayContaining([
        {
          from: { nodeId: 'parallel', port: 'branch-1' },
          to: { nodeId: 'parallel-join', port: 'branch-1' }
        },
        {
          from: { nodeId: 'parallel', port: 'branch-2' },
          to: { nodeId: 'parallel-join', port: 'branch-2' }
        }
      ])
    );
    expect(plan.edgesToAdd).toHaveLength(4);
  });

  it('inserts a complete branch block from the exact selected output', () => {
    const spec = initialSpec();
    const anchor = createCatalogNode('Condition', 'anchor');
    spec.graph.nodes.splice(1, 0, anchor);
    spec.graph.controlEdges = [
      {
        from: { nodeId: 'anchor', port: 'if' },
        to: { nodeId: 'end', port: 'control' }
      }
    ];
    const condition = createCatalogNode('Condition', 'nested');
    const join = createCatalogNode('Join', 'nested-join');
    if (condition.kind !== 'Condition' || join.kind !== 'Join') {
      throw new Error('fixture requires Condition and Join');
    }
    join.config.join = {
      ...join.config.join,
      sourceNodeId: condition.id,
      mode: 'any',
      branches: ['if', 'else']
    };

    const plan = planStructuredNodeInsertion(spec, condition, join, {
      anchorNodeId: anchor.id,
      anchorOutputPort: 'if'
    });

    expect(plan.mode).toBe('after-anchor');
    expect(plan.edgeIndexesToDelete).toEqual([0]);
    expect(plan.edgesToAdd[0]).toEqual({
      from: { nodeId: 'anchor', port: 'if' },
      to: { nodeId: 'nested', port: 'control' }
    });
    expect(plan.edgesToAdd.at(-1)).toEqual({
      from: { nodeId: 'nested-join', port: 'success' },
      to: { nodeId: 'end', port: 'control' }
    });
  });

  it('inserts a complete branch block into one exact fan-out line', () => {
    const spec = initialSpec();
    const first = createCatalogNode('Prompt', 'first');
    const second = createCatalogNode('Prompt', 'second');
    spec.graph.nodes.splice(1, 0, first, second);
    spec.graph.controlEdges = [
      {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: 'first', port: 'control' }
      },
      {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: 'second', port: 'control' }
      }
    ];
    const condition = createCatalogNode('Condition', 'nested');
    const join = createCatalogNode('Join', 'nested-join');
    if (condition.kind !== 'Condition' || join.kind !== 'Join') {
      throw new Error('fixture requires Condition and Join');
    }
    join.config.join = {
      ...join.config.join,
      sourceNodeId: condition.id,
      mode: 'any',
      branches: ['if', 'else']
    };

    const plan = planStructuredNodeInsertion(spec, condition, join, {
      anchorNodeId: 'start',
      anchorOutputPort: 'success',
      anchorTarget: { nodeId: 'second', inputPort: 'control' }
    });

    expect(plan.mode).toBe('on-edge');
    expect(plan.edgeIndexesToDelete).toEqual([1]);
    expect(plan.edgesToAdd[0]).toEqual({
      from: { nodeId: 'start', port: 'success' },
      to: { nodeId: 'nested', port: 'control' }
    });
    expect(plan.edgesToAdd.at(-1)).toEqual({
      from: { nodeId: 'nested-join', port: 'success' },
      to: { nodeId: 'second', port: 'control' }
    });
  });

  it.each(['Wait', 'HumanApproval', 'EventReceive'] as const)(
    'inserts %s as a closed success-timeout block',
    (kind) => {
      const spec = initialSpec();
      const source = createCatalogNode(kind, 'timed-step');
      const join = createCatalogNode('Join', 'timed-step-join');
      if (join.kind !== 'Join') throw new Error('fixture requires Join');
      join.config.join = {
        ...join.config.join,
        sourceNodeId: source.id,
        mode: 'any',
        branches: ['success', 'timeout']
      };

      const plan = planStructuredNodeInsertion(spec, source, join);

      expect(plan.mode).toBe('before-end');
      expect(plan.edgeIndexesToDelete).toEqual([0]);
      expect(plan.edgesToAdd).toEqual([
        {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: 'timed-step', port: 'control' }
        },
        {
          from: { nodeId: 'timed-step', port: 'success' },
          to: { nodeId: 'timed-step-join', port: 'success' }
        },
        {
          from: { nodeId: 'timed-step', port: 'timeout' },
          to: { nodeId: 'timed-step-join', port: 'timeout' }
        },
        {
          from: { nodeId: 'timed-step-join', port: 'success' },
          to: { nodeId: 'end', port: 'control' }
        }
      ]);
      expect(
        validateWorkflowGraph({
          ...spec.graph,
          nodes: [...spec.graph.nodes, source, join],
          controlEdges: plan.edgesToAdd
        }).issues.filter(({ code }) => code === 'incomplete_control_flow')
      ).toEqual([]);
    }
  );

  it('drops a complete branch block onto the nearest existing line', () => {
    const spec = initialSpec();
    const parallel = createCatalogNode('Parallel', 'parallel');
    const join = createCatalogNode('Join', 'parallel-join');
    if (parallel.kind !== 'Parallel' || join.kind !== 'Join') {
      throw new Error('fixture requires Parallel and Join');
    }
    parallel.config.parallel.joinNodeId = join.id;
    join.config.join = {
      ...join.config.join,
      sourceNodeId: parallel.id,
      branches: parallel.config.parallel.branches
    };

    const plan = planDroppedStructuredNodeInsertion(spec, parallel, join, {
      position: { x: 210, y: 24 },
      nodePositions: new Map([
        ['start', { x: 0, y: 0 }],
        ['end', { x: 420, y: 0 }]
      ])
    });

    expect(plan.mode).toBe('on-edge');
    expect(plan.edgeIndexesToDelete).toEqual([0]);
    expect(plan.edgesToAdd).toHaveLength(4);
    expect(plan.edgesToAdd[0]).toEqual({
      from: { nodeId: 'start', port: 'success' },
      to: { nodeId: 'parallel', port: 'control' }
    });
    expect(plan.edgesToAdd.at(-1)).toEqual({
      from: { nodeId: 'parallel-join', port: 'success' },
      to: { nodeId: 'end', port: 'control' }
    });
  });

  it('keeps a far-away dropped branch block detached but internally closed', () => {
    const spec = initialSpec();
    const parallel = createCatalogNode('Parallel', 'parallel');
    const join = createCatalogNode('Join', 'parallel-join');
    const staged = bindWorkflowStructuredJoin(
      {
        ...spec,
        graph: {
          ...spec.graph,
          nodes: [...spec.graph.nodes, parallel, join]
        }
      },
      {
        sourceNodeId: parallel.id,
        joinNodeId: join.id
      }
    );
    const sourceNode = staged.graph.nodes.find(({ id }) => id === parallel.id)!;
    const joinNode = staged.graph.nodes.find(({ id }) => id === join.id)!;

    const plan = planDroppedStructuredNodeInsertion(spec, sourceNode, joinNode, {
      position: { x: 1_000, y: 1_000 },
      nodePositions: new Map([
        ['start', { x: 0, y: 0 }],
        ['end', { x: 420, y: 0 }]
      ])
    });

    expect(plan.mode).toBe('unconnected');
    expect(plan.edgeIndexesToDelete).toEqual([]);
    expect(plan.edgesToAdd).toEqual([
      {
        from: { nodeId: 'parallel', port: 'branch-1' },
        to: { nodeId: 'parallel-join', port: 'branch-1' }
      },
      {
        from: { nodeId: 'parallel', port: 'branch-2' },
        to: { nodeId: 'parallel-join', port: 'branch-2' }
      }
    ]);
  });
});

describe('node editing plans', () => {
  it('duplicates the complete node configuration and inserts the copy into the serial chain', () => {
    const spec = initialSpec();
    const prompt = createCatalogNode('Prompt', 'prompt');
    if (prompt.kind !== 'Prompt') throw new Error('fixture requires prompt node');
    prompt.config.prompt.template = '保留这段用户配置';
    spec.graph.nodes.splice(1, 0, prompt);
    spec.graph.controlEdges = [
      {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: 'prompt', port: 'control' }
      },
      {
        from: { nodeId: 'prompt', port: 'success' },
        to: { nodeId: 'end', port: 'control' }
      }
    ];

    const plan = planNodeDuplication(spec, 'prompt', 'prompt-copy');

    expect(plan.node.id).toBe('prompt-copy');
    expect(plan.node.kind === 'Prompt' ? plan.node.config.prompt.template : undefined).toBe(
      '保留这段用户配置'
    );
    expect(plan.edgeIndexesToDelete).toEqual([1]);
    expect(plan.edgesToAdd).toEqual([
      {
        from: { nodeId: 'prompt', port: 'success' },
        to: { nodeId: 'prompt-copy', port: 'control' }
      },
      {
        from: { nodeId: 'prompt-copy', port: 'success' },
        to: { nodeId: 'end', port: 'control' }
      }
    ]);
    expect(prompt.config.prompt.template).toBe('保留这段用户配置');
  });

  it('copies a connected subgraph and remaps only its internal data references', () => {
    const spec = initialSpec();
    const prompt = createCatalogNode('Prompt', 'prompt');
    const transform = createCatalogNode('Transform', 'transform');
    if (prompt.kind !== 'Prompt' || transform.kind !== 'Transform') {
      throw new Error('fixture requires prompt and transform nodes');
    }
    prompt.config.prompt.template =
      '内部变量：{{ prompt.text }}；外部变量：{{start.request.question}}';
    transform.inputs = [
      {
        name: 'source',
        schemaRef: '#/schemas/Text',
        expression: { kind: 'ref', ref: { reference: 'prompt.text' } }
      }
    ];
    transform.config.transform.expression = {
      kind: 'object',
      object: {
        fields: [
          {
            name: 'internal',
            value: { kind: 'ref', ref: { reference: 'prompt.text' } }
          },
          {
            name: 'external',
            value: { kind: 'ref', ref: { reference: 'start.request.question' } }
          }
        ]
      }
    };
    spec.graph.nodes.splice(1, 0, prompt, transform);
    spec.graph.controlEdges = [
      {
        from: { nodeId: 'prompt', port: 'success' },
        to: { nodeId: 'transform', port: 'control' }
      },
      {
        from: { nodeId: 'transform', port: 'success' },
        to: { nodeId: 'end', port: 'control' }
      }
    ];

    const clipboard = copyWorkflowSubgraph(spec, ['prompt', 'transform']);
    prompt.config.prompt.template = '复制后修改原节点';
    const plan = planWorkflowSubgraphPaste(
      spec,
      clipboard,
      new Map([
        ['prompt', 'prompt-copy'],
        ['transform', 'transform-copy']
      ])
    );

    expect(plan.edges).toEqual([
      {
        from: { nodeId: 'prompt-copy', port: 'success' },
        to: { nodeId: 'transform-copy', port: 'control' }
      }
    ]);
    const promptCopy = plan.nodes.find(({ id }) => id === 'prompt-copy');
    const transformCopy = plan.nodes.find(({ id }) => id === 'transform-copy');
    expect(promptCopy?.kind === 'Prompt' ? promptCopy.config.prompt.template : undefined).toBe(
      '内部变量：{{ prompt-copy.text }}；外部变量：{{start.request.question}}'
    );
    expect(transformCopy?.inputs[0]?.expression).toEqual({
      kind: 'ref',
      ref: { reference: 'prompt-copy.text' }
    });
    expect(
      transformCopy?.kind === 'Transform' ? transformCopy.config.transform.expression : undefined
    ).toEqual({
      kind: 'object',
      object: {
        fields: [
          {
            name: 'internal',
            value: { kind: 'ref', ref: { reference: 'prompt-copy.text' } }
          },
          {
            name: 'external',
            value: { kind: 'ref', ref: { reference: 'start.request.question' } }
          }
        ]
      }
    });
  });

  it('remaps structured relationships, aggregation sources and compensation targets', () => {
    const spec = initialSpec();
    const parallel = createCatalogNode('Parallel', 'parallel');
    const worker = createCatalogNode('Transform', 'worker');
    const join = createCatalogNode('Join', 'join');
    const loop = createCatalogNode('Loop', 'loop');
    const compensate = createCatalogNode('Compensate', 'compensate');
    const artifact = createCatalogNode('ArtifactExecution', 'artifact');
    if (
      parallel.kind !== 'Parallel' ||
      join.kind !== 'Join' ||
      loop.kind !== 'Loop' ||
      compensate.kind !== 'Compensate' ||
      artifact.kind !== 'ArtifactExecution'
    ) {
      throw new Error('fixture requires structured node kinds');
    }
    parallel.config.parallel.joinNodeId = 'join';
    join.config.join.sourceNodeId = 'parallel';
    join.config.join.merges = [
      {
        outputName: 'result',
        strategy: 'select',
        sources: [{ branch: 'branch-1', sourceReference: 'worker.result' }]
      }
    ];
    loop.config.loop.aggregations = [
      {
        outputName: 'items',
        mode: 'collect',
        sourceReference: 'worker.result'
      }
    ];
    compensate.config.compensate.targetNodeId = 'worker';
    artifact.config.artifactExecution.configuration = [
      {
        name: 'payload',
        value: { kind: 'ref', ref: { reference: 'worker.result' } }
      }
    ];
    spec.graph.nodes.splice(1, 0, parallel, worker, join, loop, compensate, artifact);
    const sourceIds = ['parallel', 'worker', 'join', 'loop', 'compensate', 'artifact'];
    const idMap = new Map(sourceIds.map((id) => [id, `${id}-copy`] as const));

    const plan = planWorkflowSubgraphPaste(spec, copyWorkflowSubgraph(spec, sourceIds), idMap);
    const node = (id: string) => plan.nodes.find((candidate) => candidate.id === `${id}-copy`);
    const parallelCopy = node('parallel');
    const joinCopy = node('join');
    const loopCopy = node('loop');
    const compensateCopy = node('compensate');
    const artifactCopy = node('artifact');

    expect(
      parallelCopy?.kind === 'Parallel' ? parallelCopy.config.parallel.joinNodeId : undefined
    ).toBe('join-copy');
    expect(joinCopy?.kind === 'Join' ? joinCopy.config.join : undefined).toMatchObject({
      sourceNodeId: 'parallel-copy',
      merges: [
        {
          sources: [{ sourceReference: 'worker-copy.result' }]
        }
      ]
    });
    expect(
      loopCopy?.kind === 'Loop' ? loopCopy.config.loop.aggregations[0]?.sourceReference : undefined
    ).toBe('worker-copy.result');
    expect(
      compensateCopy?.kind === 'Compensate'
        ? compensateCopy.config.compensate.targetNodeId
        : undefined
    ).toBe('worker-copy');
    expect(
      artifactCopy?.kind === 'ArtifactExecution'
        ? artifactCopy.config.artifactExecution.configuration[0]?.value
        : undefined
    ).toEqual({ kind: 'ref', ref: { reference: 'worker-copy.result' } });
  });

  it('rejects unsafe subgraph clipboard contents and occupied paste IDs', () => {
    const spec = initialSpec();
    const prompt = createCatalogNode('Prompt', 'prompt');
    spec.graph.nodes.splice(1, 0, prompt);

    expect(() => copyWorkflowSubgraph(spec, ['start', 'prompt'])).toThrow('开始节点不能复制');
    const clipboard = copyWorkflowSubgraph(spec, ['prompt']);
    expect(() => planWorkflowSubgraphPaste(spec, clipboard, new Map([['prompt', 'end']]))).toThrow(
      '节点 ID 已存在：end'
    );
  });

  it('reconnects the predecessor and successor when deleting a serial node', () => {
    const spec = initialSpec();
    const prompt = createCatalogNode('Prompt', 'prompt');
    const transform = createCatalogNode('Transform', 'transform');
    spec.graph.nodes.splice(1, 0, prompt, transform);
    spec.graph.controlEdges = [
      {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: 'prompt', port: 'control' }
      },
      {
        from: { nodeId: 'prompt', port: 'success' },
        to: { nodeId: 'transform', port: 'control' }
      },
      {
        from: { nodeId: 'transform', port: 'success' },
        to: { nodeId: 'end', port: 'control' }
      }
    ];

    expect(planNodeDeletion(spec, 'prompt')).toEqual({
      nodeId: 'prompt',
      mode: 'reconnect',
      incidentEdgeCount: 2,
      edgeToAdd: {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: 'transform', port: 'control' }
      }
    });
  });

  it('reconnects the surrounding flow when deleting a contiguous serial selection', () => {
    const spec = initialSpec();
    const prompt = createCatalogNode('Prompt', 'prompt');
    const transform = createCatalogNode('Transform', 'transform');
    spec.graph.nodes.splice(1, 0, prompt, transform);
    spec.graph.controlEdges = [
      {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: 'prompt', port: 'control' }
      },
      {
        from: { nodeId: 'prompt', port: 'success' },
        to: { nodeId: 'transform', port: 'control' }
      },
      {
        from: { nodeId: 'transform', port: 'success' },
        to: { nodeId: 'end', port: 'control' }
      }
    ];

    expect(planNodeGroupDeletion(spec, ['transform', 'prompt', 'prompt'])).toEqual({
      nodeIds: ['transform', 'prompt'],
      mode: 'reconnect',
      incidentEdgeCount: 3,
      edgeToAdd: {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: 'end', port: 'control' }
      }
    });
  });

  it('does not reconnect a disconnected or branching multi-node selection', () => {
    const spec = initialSpec();
    const condition = createCatalogNode('Condition', 'condition');
    const prompt = createCatalogNode('Prompt', 'prompt');
    spec.graph.nodes.splice(1, 0, condition, prompt);
    spec.graph.controlEdges = [
      {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: 'condition', port: 'control' }
      },
      {
        from: { nodeId: 'condition', port: 'true' },
        to: { nodeId: 'prompt', port: 'control' }
      },
      {
        from: { nodeId: 'condition', port: 'false' },
        to: { nodeId: 'end', port: 'control' }
      },
      {
        from: { nodeId: 'prompt', port: 'success' },
        to: { nodeId: 'end', port: 'control' }
      }
    ];

    expect(planNodeGroupDeletion(spec, ['condition', 'prompt'])).toEqual({
      nodeIds: ['condition', 'prompt'],
      mode: 'detach',
      incidentEdgeCount: 4
    });
  });

  it('does not guess a replacement route when deleting a branch node', () => {
    const spec = initialSpec();
    const condition = createCatalogNode('Condition', 'condition');
    if (condition.kind !== 'Condition') throw new Error('fixture requires condition node');
    condition.config.condition.branches = [
      {
        name: 'matched',
        predicate: {
          kind: 'literal',
          literal: { value: { kind: 'boolean', boolean: true } }
        }
      }
    ];
    const prompt = createCatalogNode('Prompt', 'prompt');
    spec.graph.nodes.splice(1, 0, condition, prompt);
    spec.graph.controlEdges = [
      {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: 'condition', port: 'control' }
      },
      {
        from: { nodeId: 'condition', port: 'matched' },
        to: { nodeId: 'prompt', port: 'control' }
      },
      {
        from: { nodeId: 'condition', port: 'default' },
        to: { nodeId: 'end', port: 'control' }
      }
    ];

    expect(planNodeDeletion(spec, 'condition')).toEqual({
      nodeId: 'condition',
      mode: 'detach',
      incidentEdgeCount: 3
    });
  });

  it.each(['Loop', 'ToolLoop'] as const)(
    'restores the serial chain when deleting an empty %s scaffold',
    (kind) => {
      const spec = initialSpec();
      const loop = createCatalogNode(kind, 'loop');
      spec.graph.nodes.splice(1, 0, loop);
      spec.graph.controlEdges = [
        {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: 'loop', port: 'control' }
        },
        {
          from: { nodeId: 'loop', port: 'body' },
          to: { nodeId: 'loop', port: 'continue' }
        },
        {
          from: { nodeId: 'loop', port: 'done' },
          to: { nodeId: 'end', port: 'control' }
        }
      ];

      expect(planNodeDeletion(spec, 'loop')).toEqual({
        nodeId: 'loop',
        mode: 'reconnect',
        incidentEdgeCount: 3,
        edgeToAdd: {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: 'end', port: 'control' }
        }
      });
    }
  );

  it.each(['Loop', 'ToolLoop'] as const)(
    'restores the %s body continuation when deleting its only work node',
    (kind) => {
      const spec = initialSpec();
      const loop = createCatalogNode(kind, 'loop');
      const prompt = createCatalogNode('Prompt', 'prompt');
      spec.graph.nodes.splice(1, 0, loop, prompt);
      spec.graph.controlEdges = [
        {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: 'loop', port: 'control' }
        },
        {
          from: { nodeId: 'loop', port: 'body' },
          to: { nodeId: 'prompt', port: 'control' }
        },
        {
          from: { nodeId: 'prompt', port: 'success' },
          to: { nodeId: 'loop', port: 'continue' }
        },
        {
          from: { nodeId: 'loop', port: 'done' },
          to: { nodeId: 'end', port: 'control' }
        }
      ];

      expect(planNodeDeletion(spec, 'prompt')).toEqual({
        nodeId: 'prompt',
        mode: 'reconnect',
        incidentEdgeCount: 2,
        edgeToAdd: {
          from: { nodeId: 'loop', port: 'body' },
          to: { nodeId: 'loop', port: 'continue' }
        }
      });
    }
  );

  it('protects workflow boundary nodes from duplicate and final End deletion plans', () => {
    const spec = initialSpec();

    expect(() => planNodeDuplication(spec, 'start', 'start-copy')).toThrow('开始节点不能复制');
    expect(() => planNodeDeletion(spec, 'start')).toThrow('开始节点不能删除');
    expect(() => planNodeDeletion(spec, 'end')).toThrow('至少需要保留一个结束节点');
  });

  it('allows deleting an End node when another End node remains', () => {
    const spec = initialSpec();
    spec.graph.nodes.push(createCatalogNode('End', 'end-extra'));

    expect(planNodeDeletion(spec, 'end-extra')).toEqual({
      nodeId: 'end-extra',
      mode: 'detach',
      incidentEdgeCount: 0
    });
  });
});

describe('controlConnectionIssue', () => {
  const startToPrompt: ControlEdge = {
    from: { nodeId: 'start', port: 'success' },
    to: { nodeId: 'prompt', port: 'control' }
  };

  it('rejects duplicate, occupied output and occupied input connections', () => {
    expect(controlConnectionIssue(startToPrompt, [startToPrompt])).toContain('已经连接');
    expect(
      controlConnectionIssue(
        {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: 'other', port: 'control' }
        },
        [startToPrompt]
      )
    ).toContain('出口已有连线');
    expect(
      controlConnectionIssue(
        {
          from: { nodeId: 'other', port: 'success' },
          to: { nodeId: 'prompt', port: 'control' }
        },
        [startToPrompt]
      )
    ).toContain('入口已有连线');
  });

  it('rejects accidental cycles but permits an explicit loop continuation', () => {
    const promptToEnd: ControlEdge = {
      from: { nodeId: 'prompt', port: 'success' },
      to: { nodeId: 'end', port: 'control' }
    };
    expect(
      controlConnectionIssue(
        {
          from: { nodeId: 'end', port: 'success' },
          to: { nodeId: 'start', port: 'control' }
        },
        [startToPrompt, promptToEnd]
      )
    ).toContain('形成环路');
    expect(
      controlConnectionIssue(
        {
          from: { nodeId: 'body', port: 'success' },
          to: { nodeId: 'loop', port: 'continue' }
        },
        []
      )
    ).toBeUndefined();
    expect(
      controlConnectionIssue(
        {
          from: { nodeId: 'loop', port: 'body' },
          to: { nodeId: 'loop', port: 'continue' }
        },
        []
      )
    ).toBeUndefined();
  });
});
