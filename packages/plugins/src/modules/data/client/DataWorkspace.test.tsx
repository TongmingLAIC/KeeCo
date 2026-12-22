import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import DataWorkspace from './DataWorkspace';

const api = vi.hoisted(() => ({ apiGet: vi.fn(), apiCommand: vi.fn() }));
vi.mock('@keeco/shared/api/client', () => api);
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { kind: 'local-owner', id: 'owner', tenantId: 'tenant' } })
}));
function Location() {
  const { state } = useLocation();
  return <output>{JSON.stringify(state)}</output>;
}
function workspace(view: string, tool: string, output: unknown) {
  const call = {
    kind: 'call',
    itemId: 'one',
    sessionId: 'selected',
    payload: {
      tool,
      status: 'succeeded',
      detail: JSON.stringify({
        kind: 'tool',
        output: JSON.stringify({ isError: false, value: output })
      })
    }
  };
  api.apiGet.mockImplementation(async (url: string) =>
    url.endsWith('/items')
      ? {
          items: [
            call,
            {
              ...call,
              sessionId: 'other',
              payload: { ...call.payload, receipt: { output: { id: 'foreign' } } }
            }
          ]
        }
      : { sessions: [{ sessionId: 'selected', title: '本次查询' }] }
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/market/data?session=selected&view=' + view]}>
        <DataWorkspace Header={() => null} />
        <Location />
      </MemoryRouter>
    </QueryClientProvider>
  );
}
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('links quoted evidence to precise calculation values without converting money to floating point', async () => {
  workspace('citations', 'data.query', {
    sources: [{ name: '票据', locator: '第 2 行', quote: '验收金额' }],
    outputs: [{ columns: ['合计'], rows: [{ values: { 合计: '12345678912345678.90' } }] }]
  });
  await screen.findByText('验收金额');
  fireEvent.click(screen.getByRole('button', { name: '查询与精确计算' }));
  await screen.findByText('12345678912345678.90');
});
it('reads the graph edges and their quoted sources', async () => {
  workspace('relations', 'data.graph.traverse', {
    paths: [
      {
        edges: [
          {
            subject: '甲',
            relation: '审核',
            object: '合同',
            evidence: { name: '台账', locator: '第 1 行', quote: '甲已审核' }
          }
        ]
      }
    ]
  });
  await screen.findByText('甲 → 审核 → 合同');
  expect(screen.getByText('甲已审核')).toBeTruthy();
});
it('restricts rollback to a retained older version and hands off a reviewable draft', async () => {
  workspace('history', 'data.workspace.history', {
    revisionId: 'v2',
    revisions: [
      { id: 'v1', state: 'published' },
      { id: 'v2', state: 'published' },
      { id: 'v0', state: 'deleted' }
    ]
  });
  fireEvent.click(await screen.findByRole('button', { name: /回\s*滚/ }));
  await screen.findByRole('dialog', { name: '回滚确认' });
  expect((screen.getByRole('textbox', { name: '会话草稿' }) as HTMLTextAreaElement).value).toMatch(
    /v2.*v1/
  );
  fireEvent.click(screen.getByRole('button', { name: '到会话中确认' }));
  expect(screen.getByRole('status').textContent).toContain('data.workspace.rollback');
  expect(api.apiCommand).not.toHaveBeenCalled();
});
it('asks for confirmation of the exact frozen build before publishing', async () => {
  workspace('history', 'data.build.freeze', {
    buildId: 'build-id',
    state: 'frozen',
    verified: true
  });
  fireEvent.click(await screen.findByRole('button', { name: '发布确认' }));
  expect(
    ((await screen.findByRole('textbox', { name: '会话草稿' })) as HTMLTextAreaElement).value
  ).toContain('build-id');
  expect(api.apiCommand).not.toHaveBeenCalled();
});
it.each([
  ['data.workspace.publish', { id: 'v3' }, '新版本已发布 · v3'],
  ['data.workspace.rollback', { revisionId: 'v2' }, '已回滚到历史版本 · v2']
])('renders the scoped %s receipt', async (tool, output, message) => {
  workspace('history', tool, output);
  await screen.findByText(message);
  expect(screen.queryByText(/foreign/)).toBeNull();
});

it('opens a verification-only draft without freezing or publishing the build', async () => {
  workspace('history', 'data.build.status', {
    buildId: 'build-17',
    verified: false,
    sourceCount: 8
  });
  await screen.findByText(/build-17/);
  fireEvent.click(screen.getByRole('button', { name: '检查待发布版本' }));
  await screen.findByRole('dialog', { name: '发布前验证' });
  expect(screen.getByText('8')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '到会话中确认' }));
  const state = screen.getByRole('status').textContent;
  expect(state).toContain('data.build.verify');
  expect(state).not.toContain('data.build.freeze');
  expect(state).not.toContain('data.workspace.publish');
  expect(api.apiCommand).not.toHaveBeenCalled();
});
