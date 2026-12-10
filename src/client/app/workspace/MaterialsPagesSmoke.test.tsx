import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { apiGet } from '@keeco/shared/api/client';
import { describeSessionResource } from '../session/sessionApi';
import { resultPage } from './SessionDeliveries';
import { FilesScopeResources } from './WorkspaceAppPanels';

vi.mock('@keeco/plugins/knowledge/client/hooks', () => ({
  useKnowledgeBases: vi.fn(() => ({
    data: [{ id: 'kb1', name: '团队手册', itemCount: 12, updatedAt: '2026-11-01T00:00:00Z' }],
    isLoading: false,
    error: undefined,
    refetch: vi.fn(async () => {})
  }))
}));
vi.mock('../../shared/host/useHostFeature', () => ({ useHostFeature: vi.fn(() => true) }));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: vi.fn(() => ({ status: 'authenticated', user: { id: 'u1', tenantId: 't1' } }))
}));
vi.mock('@keeco/shared/auth/subject', async (load) => ({
  ...(await load<typeof import('@keeco/shared/auth/subject')>()),
  authSubjectId: vi.fn(() => 'u1')
}));
vi.mock('@keeco/shared/api', async (load) => ({
  ...(await load<typeof import('@keeco/shared/api')>()),
  apiQuery: async () => ({ data: [], ancestors: [], hasMore: false, directoriesReady: true })
}));
vi.mock('@keeco/shared/api/client', () => ({
  apiGet: vi.fn(async () => ({
    links: [
      {
        linkId: 'l1',
        resourceId: 'r1',
        versionRef: 'v2',
        sessionId: 's1',
        linkedAt: '2026-11-02T00:00:00Z'
      }
    ]
  }))
}));
vi.mock('../session/sessionApi', () => ({
  listSessions: vi.fn(async () => ({
    sessions: [{ id: 's1', title: '季度复盘会话' }],
    nextCursor: undefined
  })),
  describeSessionResource: vi.fn(async () => ({
    name: '季度成果报告.md',
    mediaType: 'text/markdown',
    contentLength: 2048
  }))
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function withClient(node: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/files']}>{node}</MemoryRouter>
    </QueryClientProvider>
  );
}

it('shared knowledge listing renders the section heading and columns', async () => {
  withClient(<FilesScopeResources section="tenant" expanded />);
  expect(screen.queryByRole('heading', { name: '与我共享' })).toBeNull();
  await waitFor(() =>
    expect(screen.getAllByRole('button', { name: '团队手册' }).length).toBeGreaterThan(0)
  );
  expect(screen.getByText('来源')).toBeTruthy();
  expect(screen.getByText('最近更新')).toBeTruthy();
  expect(screen.getByText('内容')).toBeTruthy();
  expect(screen.getByText('12 篇文档')).toBeTruthy();
  expect(screen.getByText('团队知识库')).toBeTruthy();
});

it('work results listing renders heading, columns and the linked artifact row', async () => {
  withClient(<FilesScopeResources section="self" expanded />);
  expect(screen.queryByRole('heading', { name: '最近生成' })).toBeNull();
  await waitFor(() =>
    expect(screen.getAllByRole('button', { name: '季度成果报告.md' }).length).toBeGreaterThan(0)
  );
  expect(screen.getByText('来源')).toBeTruthy();
  expect(screen.getByText('最近更新')).toBeTruthy();
  expect(screen.getByText('大小')).toBeTruthy();
  expect(screen.getByText('季度复盘会话')).toBeTruthy();
  expect(screen.queryByLabelText('搜索会话产物')).toBeNull();
});

it('opens the latest readable delivery when the newest linked revision is unavailable', async () => {
  const link = { resourceId: 'document:report', sessionId: 's1', linkedAt: '2026-11-02T00:00:00Z' };
  vi.mocked(apiGet).mockResolvedValueOnce({
    links: ['v2', 'v11', 'v10', 'v11'].map((versionRef, index) => ({
      ...link,
      linkId: String(index),
      versionRef
    }))
  });
  const describe = vi.mocked(describeSessionResource);
  describe.mockRejectedValueOnce(Object.assign(new Error('unavailable'), { status: 404 }));
  const page = await resultPage(undefined, new AbortController().signal);
  expect(page.results).toHaveLength(1);
  expect(page.results[0]).toMatchObject({ resourceId: 'document:report', versionRef: 'v10' });
  expect(describe.mock.calls.map(([, , version]) => version)).toEqual(['v11', 'v10']);
});
