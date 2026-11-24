import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ConfigProvider } from 'antd';
import WorkflowCallCard from './WorkflowCallCard';
import type { SessionCallOwner } from '@keeco/client-ui';

const api = vi.hoisted(() => vi.fn());
vi.mock('@keeco/shared/api/client', () => ({ apiQuery: api }));

const graph = {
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
const owner = (extra: Partial<SessionCallOwner>): SessionCallOwner => ({
  sessionId: 'session',
  itemId: 'call:c1',
  runId: 'run-1',
  callId: 'call:c1',
  tool: 'plugin.native-1',
  identity: 'run_workflow',
  status: 'succeeded',
  ...extra
});
const steps = [
  { id: 'context', status: 'completed' },
  { id: 'project', status: 'completed' },
  { id: 'cycle', status: 'waiting_user' }
];
const show = (value: SessionCallOwner) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <ConfigProvider theme={{ token: { motion: false } }}>
      <QueryClientProvider client={client}>
        <WorkflowCallCard {...value} />
      </QueryClientProvider>
    </ConfigProvider>
  );
};
const card = () => screen.getByRole('region', { name: '工作流图' }).closest('section')!;

afterEach(() => {
  cleanup();
  api.mockReset();
});

it('stays open on the node that waits and names the missing fields', async () => {
  show(
    owner({
      result: {
        status: 'waiting_user',
        graph,
        steps,
        handoff: { node: 'cycle', missing: ['description'] }
      }
    })
  );
  // jsdom does not measure the canvas; viewport sizing is checked in the browser.
  const graphRegion = await screen.findByRole('region', { name: '工作流图' });
  expect(within(graphRegion).getByText('cycle')).toBeTruthy();
  expect(card().textContent).toContain('等待你在原网页填写');
  expect(card().textContent).toContain('还缺：description');
  expect(api).not.toHaveBeenCalled();
  // The text alternative remains available to assistive technology.
  const list = within(card()).getByRole('list', { name: '节点状态' });
  const states = within(list)
    .getAllByRole('listitem')
    .map((item) => [item.querySelector('strong')!.textContent, item.textContent]);
  expect(states).toEqual([
    ['context', 'contextplane.identity已完成'],
    ['project', 'projectplane.project.create已完成'],
    ['cycle', 'cycleplane.cycle.create等待原网页接管']
  ]);
});

it('folds a finished run to one line until asked for the graph', async () => {
  show(
    owner({
      result: {
        status: 'completed',
        graph,
        steps: graph.nodes.map((node) => ({ id: node.id, status: 'completed' }))
      }
    })
  );
  const toggle = await screen.findByRole('button', { expanded: false });
  expect(toggle.textContent).toContain('已完成 3/3');
  expect(screen.queryByRole('region', { name: '工作流图' })).toBeNull();
  fireEvent.click(toggle);
  expect(await screen.findByRole('region', { name: '工作流图' })).toBeTruthy();
  expect(screen.getByRole('button', { expanded: true })).toBeTruthy();
});

it('reads the live state of a running call', async () => {
  api.mockResolvedValue({
    progress: {
      graph,
      steps: { context: 'completed' },
      state: 'RUNNING',
      lastEvent: { type: 'page.bound', node: 'project' }
    }
  });
  const mounted = show(owner({ status: 'running' }));
  const graphRegion = await screen.findByRole('region', { name: '工作流图' });
  await waitFor(() => expect(api).toHaveBeenCalledOnce());
  expect(api.mock.calls[0]![0]).toBe('/api/v1/runs/run-1/calls/call%3Ac1/progress');
  expect(
    within(graphRegion)
      .getByText('project')
      .closest('.sess-workflow-step')!
      .getAttribute('data-state')
  ).toBe('running');
  expect(card().textContent).toContain('执行中');
  api.mockResolvedValueOnce({
    progress: {
      graph,
      state: 'HUMAN_ACTIVE',
      steps: { context: 'completed' },
      handoff: { node: 'project', missing: ['title'] }
    }
  });
  expect(await screen.findByText('还缺：title', {}, { timeout: 3500 })).toBeTruthy();
  mounted.unmount();
});

it('leaves the ordinary call row visible until the host has a graph to report', async () => {
  api.mockResolvedValue({ progress: null });
  show(owner({ status: 'running' }));
  await waitFor(() => expect(api).toHaveBeenCalledOnce());
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.queryByRole('region', { name: '工作流图' })).toBeNull();
});

it('loads the confirmed steps of a failed call after reopening the conversation', async () => {
  api.mockResolvedValue({
    progress: { graph, steps: { context: 'completed', cycle: 'skipped' }, error: true }
  });
  show(owner({ status: 'failed' }));
  await screen.findByRole('region', { name: '工作流图' });
  const states = within(card())
    .getAllByRole('listitem')
    .map((item) => item.textContent);
  expect(states).toEqual([
    'contextplane.identity已完成',
    'projectplane.project.create结果待核对',
    'cycleplane.cycle.create已跳过'
  ]);
  expect(api).toHaveBeenCalledOnce();
});

it('renders nothing for a call that is not a workflow', () => {
  const container = show(owner({ identity: 'project.files.read', tool: 'project.files.read' }));
  expect(container.container.textContent).toBe('');
});

it('summarizes a conditional skip without implying the completed workflow is unfinished', () => {
  show(
    owner({
      result: {
        status: 'completed',
        steps: [
          { id: 'lookup', status: 'completed' },
          { id: 'update', status: 'skipped' }
        ]
      }
    })
  );
  expect(screen.getByRole('button', { expanded: false }).textContent).toContain(
    '已完成，跳过 1 个节点'
  );
});
