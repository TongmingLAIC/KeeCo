import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { apiGet } from '@keeco/shared/api/client';
import { apiQuery } from '@keeco/shared/api';
import { ApiError } from '@keeco/shared/api/errors';
import * as highlights from '@keeco/shared/api/highlights';
import {
  markOutageError,
  reportServiceOutage,
  reportServiceReachable
} from '@keeco/shared/api/serviceAvailability';
import { createReadCache, refetchFailedReadsOnRecovery } from '@keeco/shared/hooks/querySupport';
import {
  selfKnowledgeApi,
  tenantKnowledgeApi
} from '@keeco/plugins/knowledge/client/api/knowledge';
import { scopedMemoryApi } from '@keeco/plugins/memory/client/api/scopedMemory';
import { MaterialsLibrary } from './MaterialsLibrary';
import { describeSessionResource } from '../session/sessionApi';
import { resultPage } from './SessionDeliveries';
import { PersonalFilesBrowser } from './PersonalFilesBrowser';
import FilesPage from '../pages/FilesPage';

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
  apiQuery: vi.fn(async () => ({ data: [], ancestors: [], hasMore: false, directoriesReady: true }))
}));
vi.mock('@keeco/shared/api/client', () => ({
  apiCommand: vi.fn(),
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
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function withClient(node: React.ReactElement, path = '/files') {
  const client = new QueryClient({
    queryCache: createReadCache(),
    defaultOptions: { queries: { gcTime: 0, retry: false } }
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>{node}</MemoryRouter>
    </QueryClientProvider>
  );
  return client;
}

function library(view: string) {
  return withClient(<MaterialsLibrary />, '/files?view=' + view);
}

it('replaces an empty library with one failure and retries only the affected sources', async () => {
  vi.mocked(apiQuery).mockRejectedValueOnce(new ApiError(503, 'offline'));
  const knowledge = vi
    .spyOn(selfKnowledgeApi, 'list')
    .mockRejectedValueOnce(new ApiError(503, 'offline'))
    .mockResolvedValue([]);
  const memory = vi
    .spyOn(scopedMemoryApi, 'scopes')
    .mockRejectedValueOnce(new ApiError(503, 'offline'))
    .mockResolvedValue([]);
  library('mine');
  await screen.findByText('文件列表读取失败');
  expect(screen.queryByText('暂无资料')).toBeNull();
  expect(screen.getByRole('group', { name: '全部资料筛选' })).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toMatch(/产物.*个人知识库.*记忆/);
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await screen.findByText('暂无资料');
  expect(knowledge).toHaveBeenCalledTimes(2);
  expect(memory).toHaveBeenCalledTimes(2);
  expect(apiQuery).toHaveBeenCalledTimes(2);
});

it('keeps readable material visible while retrying only the missing knowledge source', async () => {
  vi.mocked(apiQuery).mockResolvedValueOnce({
    data: [{ id: 'report', kind: 'document', name: '项目周报.md', version: 1 }],
    hasMore: false
  });
  const knowledge = vi
    .spyOn(selfKnowledgeApi, 'list')
    .mockRejectedValueOnce(new ApiError(403, 'denied'))
    .mockResolvedValue([]);
  const memory = vi.spyOn(scopedMemoryApi, 'scopes').mockResolvedValue([]);
  library('mine');
  await screen.findByText(/个人知识库.*暂无查看权限/);
  expect(screen.getByText('项目周报.md')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(screen.getByText('项目周报.md')).toBeTruthy();
  expect(knowledge).toHaveBeenCalledTimes(2);
  expect(memory).toHaveBeenCalledTimes(1);
  expect(apiQuery).toHaveBeenCalledTimes(1);
});

it('keeps the first page of favorites and retries the failed cursor', async () => {
  const favorite = (title: string) => ({
    id: title,
    title,
    source: { kind: 'message', available: true }
  });
  const read = vi
    .mocked(apiGet)
    .mockResolvedValueOnce({ highlights: [favorite('第一条')], nextCursor: 'next' })
    .mockRejectedValueOnce(new ApiError(503, 'offline'))
    .mockResolvedValueOnce({ highlights: [favorite('第二条')], nextCursor: null });
  library('favorites');
  fireEvent.click(await screen.findByRole('button', { name: '加载更多' }));
  await screen.findByText(/收藏夹.*下一页/);
  expect(screen.getByText('第一条')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await screen.findByText('第二条');
  expect(screen.getByText('第一条')).toBeTruthy();
  expect(read.mock.calls.map(([, options]) => options?.query?.cursor)).toEqual([
    undefined,
    'next',
    'next'
  ]);
});

it('warns that a favorite excerpt drifted in the library preview', async () => {
  vi.spyOn(highlights, 'listPersonalHighlights').mockResolvedValue({
    highlights: [
      {
        id: 'drifted',
        title: '已漂移的收藏',
        excerpt: '收藏时的原文',
        source: { kind: 'message', available: true },
        excerptDrifted: true
      }
    ],
    nextCursor: null,
    total: 1
  } as never);
  library('favorites');
  fireEvent.click(await screen.findByText('已漂移的收藏'));
  // The highlights list and page both warn that the stored excerpt no longer
  // matches its source; the library preview must not present it as current.
  expect(await screen.findByText(/原文已变化/)).toBeTruthy();
});

function interruptService() {
  vi.useFakeTimers();
  try {
    reportServiceOutage();
    vi.advanceTimersToNextTimer();
  } finally {
    vi.useRealTimers();
  }
}

it.each(['manual', 'recovery'])(
  'retries partial deliveries on %s without a false empty state',
  async (mode) => {
    vi.spyOn(selfKnowledgeApi, 'list').mockResolvedValue([]);
    vi.spyOn(tenantKnowledgeApi, 'list').mockResolvedValue([]);
    vi.spyOn(scopedMemoryApi, 'scopes').mockResolvedValue([]);
    vi.spyOn(highlights, 'listPersonalHighlights').mockResolvedValue({
      highlights: [],
      nextCursor: null,
      total: 0
    });
    vi.mocked(apiGet).mockRejectedValueOnce(new ApiError(503, 'unavailable'));
    library('recent');
    await screen.findByText('部分会话的成果暂不可读');
    expect(screen.queryByText('暂无资料')).toBeNull();
    if (mode === 'manual') fireEvent.click(screen.getByRole('button', { name: '重试' }));
    else {
      act(interruptService);
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.queryByText('暂无资料')).toBeNull();
      act(() => reportServiceReachable());
    }
    await screen.findByText('季度成果报告.md');
    expect(apiQuery).toHaveBeenCalledTimes(1);
  }
);

it('defers to the service outage notice and recovers without showing an empty library', async () => {
  const read = vi
    .spyOn(tenantKnowledgeApi, 'list')
    .mockRejectedValueOnce(markOutageError(new ApiError(0, 'offline')))
    .mockResolvedValue([]);
  interruptService();
  const client = library('shared');
  const release = refetchFailedReadsOnRecovery(client);
  try {
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('暂无资料')).toBeNull();
    expect(screen.getByRole('status', { name: '正在加载文件…' })).toBeTruthy();
    act(() => reportServiceReachable());
    await screen.findByText('暂无资料');
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    release();
  }
});

it('opens a contributed preview only for listed personal entries and closes it on revoked access', async () => {
  vi.spyOn(selfKnowledgeApi, 'list').mockResolvedValue([]);
  vi.spyOn(scopedMemoryApi, 'scopes')
    .mockResolvedValueOnce([
      { kind: 'personal', id: 'u1', label: '个人记忆', writable: true },
      { kind: 'team', id: 't1', label: '团队记忆', writable: false }
    ])
    .mockRejectedValue(new ApiError(403, 'revoked'));
  const read = vi.spyOn(scopedMemoryApi, 'read').mockResolvedValue({
    memory: { text: '' },
    enabled: true,
    private: true,
    revision: 1,
    updatedAt: null
  });
  const client = library('mine');
  const row = await screen.findByRole('button', { name: '个人记忆' });
  expect(screen.queryByText('团队记忆')).toBeNull();
  expect(read).not.toHaveBeenCalled();
  fireEvent.click(row);
  await screen.findByRole('link', { name: '查看记忆' });
  expect(read).toHaveBeenCalledWith(
    { kind: 'personal', id: 'u1' },
    { signal: expect.any(AbortSignal) }
  );
  await act(async () => {
    await client.invalidateQueries({ queryKey: ['material-scopes'] });
  });
  await screen.findByText(/记忆.*暂无查看权限/);
  expect(screen.queryByRole('link', { name: '查看记忆' })).toBeNull();
  expect(screen.queryByText('个人记忆')).toBeNull();
});

it('shared knowledge listing renders the section heading and columns', async () => {
  withClient(<FilesPage />, '/files?section=tenant');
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
  withClient(<PersonalFilesBrowser />);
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
