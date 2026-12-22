import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import KleinWorkspace from './KleinWorkspace';
const apiGet = vi.hoisted(() => vi.fn());
vi.mock('@keeco/shared/api/client', () => ({ apiGet }));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { kind: 'local-owner', id: 'owner', tenantId: 'tenant' } })
}));
afterEach(cleanup);
function workspace(view: string, operation: string, ...results: unknown[]) {
  const items = results.map((output, i) => ({
    itemId: 'call' + i,
    kind: 'call',
    sessionId: 'one',
    payload: {
      status: 'succeeded',
      tool: 'plugin.native-local',
      receipt: { parameters: { operation }, output }
    }
  }));
  apiGet.mockImplementation(async (url: string) =>
    url.endsWith('/items') ? { items } : { sessions: [] }
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/market/klein?session=one&view=' + view]}>
        <KleinWorkspace Header={() => null} />
      </MemoryRouter>
    </QueryClientProvider>
  );
}
it('shows a successful read back and marks ambiguous prior runs for review', async () => {
  workspace(
    'result',
    'run_workflow',
    { status: 'needs_review', previous: { steps: [{ id: 'record', status: 'completed' }] } },
    { status: 'completed', steps: [{ id: 'verify', status: 'completed' }] }
  );
  await screen.findByText('执行完成');
  expect(screen.getByRole('button', { name: /verify/ })).toBeTruthy();
  fireEvent.click(screen.getAllByRole('button', { name: /正式运行/ })[1]!);
  await screen.findByText('结果待核对，请勿重复提交。');
  expect(screen.getByRole('button', { name: /record/ })).toBeTruthy();
  expect(screen.queryByText('执行完成')).toBeNull();
});
it('keeps the selected rehearsal and its pre-write stop separate from the latest one', async () => {
  workspace(
    'trial&call=call0',
    'klein.rehearse',
    { steps: [{ id: 'earlier', status: 'ready_to_write' }] },
    { steps: [{ id: 'latest', status: 'completed' }] }
  );
  await screen.findByText('earlier');
  expect(screen.getByText('写入前停止')).toBeTruthy();
  expect(screen.queryByText('latest')).toBeNull();
});
it('shows the evidence for the graph node without query parameters from the website', async () => {
  workspace('graph', 'klein.draft', {
    workflow: { nodes: [{ id: 'record', type: 'form' }] },
    missing: [{ node: 'record', kind: 'page', path: '/record?key=private' }]
  });
  await screen.findByText('/record');
  fireEvent.click(screen.getByRole('button', { name: '补充页面证据' }));
  await screen.findByRole('dialog', { name: '缺失证据' });
  expect(screen.queryByText(/private/)).toBeNull();
});

it('opens the handoff as a workspace and reserves the result drawer for readback', async () => {
  workspace('run&panel=handoff', 'run_workflow', {
    status: 'waiting_user',
    resourceId: 'b1',
    handoff: { node: '核对', id: 'check', missing: ['账号'] },
    steps: [{ id: '核对', status: 'waiting_user' }]
  });
  await screen.findByText('账号');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByRole('button', { name: '接管原网页' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /正式运行/ }));
  await screen.findByRole('dialog', { name: '结果回读' });
});
