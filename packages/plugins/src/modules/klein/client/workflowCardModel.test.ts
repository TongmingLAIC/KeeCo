import { expect, it } from 'vitest';
import { cardModel, isWorkflowCall, type GraphNode } from './workflowCardModel';

const graph: { nodes: GraphNode[] } = {
  nodes: [
    { id: 'context', type: 'read', tool: 'plane.identity', depends_on: [] },
    {
      id: 'project',
      type: 'form',
      tool: 'plane.project.create',
      depends_on: ['context'],
      verify: 'plane.project.read'
    },
    {
      id: 'cycle',
      type: 'form',
      tool: 'plane.cycle.create',
      depends_on: ['project'],
      verify: 'plane.cycle.read'
    }
  ]
};
const call = { identity: 'run_workflow', tool: 'plugin.native-1' };
const nodes = (model: NonNullable<ReturnType<typeof cardModel>>) =>
  model.nodes.map((node) => [node.id, node.state]);

it('claims the workflow tool of compiled plugins and nothing else', () => {
  expect(isWorkflowCall(call)).toBe(true);
  expect(isWorkflowCall({ identity: 'run_workflow', tool: 'appweave.run' })).toBe(false);
  expect(isWorkflowCall({ identity: 'project.files.read', tool: 'project.files.read' })).toBe(
    false
  );
  expect(cardModel({ ...call, identity: 'project.files.read', status: 'succeeded' })).toBeNull();
});

it('names the node that waits for the person and the fields it still needs', () => {
  const model = cardModel({
    ...call,
    status: 'succeeded',
    result: {
      status: 'waiting_user',
      graph,
      steps: [
        { id: 'context', status: 'completed' },
        { id: 'project', status: 'completed' },
        { id: 'cycle', status: 'waiting_user' }
      ],
      handoff: { node: 'cycle', missing: ['description', 'target'], reason: 'missing_input' }
    }
  });
  expect(model).toMatchObject({
    headline: 'waiting_user',
    missing: ['description', 'target'],
    linear: false
  });
  expect(nodes(model!)).toEqual([
    ['context', 'completed'],
    ['project', 'completed'],
    ['cycle', 'waiting_user']
  ]);
});

it('reports a finished run with every node completed', () => {
  const model = cardModel({
    ...call,
    status: 'succeeded',
    result: {
      status: 'completed',
      graph,
      steps: graph.nodes.map((node) => ({ id: node.id, status: 'completed' }))
    }
  });
  expect(model).toMatchObject({ headline: 'completed', missing: [], linear: false });
  expect(nodes(model!)).toEqual([
    ['context', 'completed'],
    ['project', 'completed'],
    ['cycle', 'completed']
  ]);
});

it('reads a result recorded before the graph was returned as a plain list', () => {
  const model = cardModel({
    ...call,
    status: 'succeeded',
    result: { status: 'completed', steps: [{ id: 'context', status: 'completed' }] }
  });
  expect(model).toEqual({
    headline: 'completed',
    missing: [],
    linear: true,
    nodes: [{ id: 'context', depends_on: [], state: 'completed' }]
  });
});

it('keeps what finished before an interruption and shows the workflow message', () => {
  const model = cardModel({
    ...call,
    status: 'succeeded',
    result: {
      status: 'needs_review',
      message: '工作流已中断。请在原网页核对已保存记录。',
      previous: {
        status: 'waiting_user',
        graph,
        steps: [{ id: 'context', status: 'completed' }],
        handoff: { node: 'project', missing: ['name'] }
      }
    }
  });
  // Nothing waits any more: the run stopped, and what was saved has to be checked.
  expect(model).toMatchObject({
    headline: 'needs_review',
    message: '工作流已中断。请在原网页核对已保存记录。',
    missing: []
  });
  expect(nodes(model!)).toEqual([
    ['context', 'completed'],
    ['project', 'unknown'],
    ['cycle', 'unknown']
  ]);
});

it('merges the last receipt with steps recorded before a later advance was interrupted', () => {
  const model = cardModel({
    ...call,
    status: 'succeeded',
    result: {
      status: 'needs_review',
      graph,
      previous: { steps: [{ id: 'context', status: 'completed' }] },
      steps: [{ id: 'project', status: 'completed' }]
    }
  });
  expect(nodes(model!)).toEqual([
    ['context', 'completed'],
    ['project', 'completed'],
    ['cycle', 'unknown']
  ]);
});

it('follows a running call through what the host reports', () => {
  const running = (progress: Parameters<typeof cardModel>[1]) =>
    nodes(cardModel({ ...call, status: 'running' }, progress)!);
  // Until the first report arrives the card knows nothing about the nodes.
  expect(running(null)).toEqual([]);
  // The graph comes with the report, before the runtime has recorded any node.
  expect(running({ graph, state: 'RUNNING' })).toEqual([
    ['context', 'pending'],
    ['project', 'pending'],
    ['cycle', 'pending']
  ]);
  const live = { graph, steps: { context: 'completed' }, state: 'RUNNING' };
  expect(running({ ...live, lastEvent: { type: 'page.bound', node: 'project' } })).toEqual([
    ['context', 'completed'],
    ['project', 'running'],
    ['cycle', 'pending']
  ]);
  expect(
    cardModel(
      { ...call, status: 'running' },
      { ...live, state: 'WAITING_USER', handoff: { node: 'project', missing: ['name'] } }
    )
  ).toMatchObject({ headline: 'waiting_user', missing: ['name'] });
  expect(
    nodes(
      cardModel(
        { ...call, status: 'running' },
        { ...live, state: 'HUMAN_ACTIVE', handoff: { node: 'project' } }
      )!
    )
  ).toEqual([
    ['context', 'completed'],
    ['project', 'waiting_user'],
    ['cycle', 'pending']
  ]);
  expect(
    cardModel(
      { ...call, status: 'running' },
      { ...live, error: true, lastEvent: { type: 'runtime.stopped', node: 'project' } }
    )
  ).toMatchObject({ headline: 'failed' });
});

it('reports a call that failed without a result', () => {
  expect(cardModel({ ...call, status: 'failed' })).toEqual({
    headline: 'failed',
    nodes: [],
    missing: [],
    linear: true
  });
  expect(cardModel({ ...call, status: 'unknown' })?.headline).toBe('unknown');
});

it('keeps an unrecognized or malformed receipt from reporting completion', () => {
  for (const result of [{}, { status: 'other' }, { status: 'completed', steps: [null] }]) {
    expect(cardModel({ ...call, status: 'succeeded', result })?.headline).toBe('unknown');
  }
  expect(
    cardModel({ ...call, status: 'cancelled', result: { status: 'completed' } })?.headline
  ).toBe('cancelled');
});
