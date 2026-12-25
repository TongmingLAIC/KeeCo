// @vitest-environment jsdom
import { App } from 'antd';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentGrant, AgentReleaseProjection } from '@keeco/shared/api';

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  update: vi.fn(),
  install: vi.fn(),
  refetch: vi.fn(),
  query: { data: [] as AgentReleaseProjection[], error: null as Error | null, isLoading: false }
}));
vi.mock('@keeco/shared/hooks', () => ({
  useUsers: () => ({
    data: [{ id: 'user-2', displayName: '同事', status: 'active' }],
    isLoading: false
  })
}));
vi.mock('@keeco/plugins/agents/client/hooks/catalog', async (original) => ({
  ...(await original<typeof import('@keeco/plugins/agents/client/hooks/catalog')>()),
  useAgentReleaseCatalog: () => ({ ...mocks.query, refetch: mocks.refetch }),
  useCreateAgentGrant: () => ({ mutateAsync: mocks.create, isPending: false }),
  useUpdateAgentGrant: () => ({ mutateAsync: mocks.update, isPending: false })
}));
vi.mock('@keeco/plugins/authoring/client/api/agentLifecycle', () => ({
  agentLifecycleApi: { installRelease: mocks.install }
}));
import { AgentGrantCreatePanel } from './AgentGrantCreatePanel';
import { AgentGrantDrawer } from './AgentGrantDrawer';

const release: AgentReleaseProjection = {
  releaseId: 'release-1',
  agentId: 'agent-1',
  revisionId: 'revision-1',
  revisionDigest: 'digest',
  key: 'agent-1',
  name: '检索助手',
  description: '',
  tags: [],
  channel: 'stable',
  plugins: [],
  surfaces: [],
  sandbox: false,
  status: 'published',
  publishedAt: '2026-08-28T00:00:00Z'
};
beforeAll(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn()
  }));
});
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  mocks.query.data = [release];
  mocks.query.error = null;
  mocks.query.isLoading = false;
  mocks.create.mockReset().mockResolvedValue({ grantId: 'grant-1' });
  mocks.refetch.mockReset();
  mocks.install.mockReset();
  mocks.update.mockReset();
});
afterEach(async () => {
  cleanup();
  // Ant Design's delayed form updates can outlive unmount. Drain them while
  // jsdom is still available so they cannot reach the next test environment.
  try {
    await vi.runOnlyPendingTimersAsync();
  } finally {
    vi.useRealTimers();
  }
});
function show() {
  render(
    <App>
      <AgentGrantCreatePanel agent={{ id: 'agent-1', name: '检索助手', version: 1 }} />
    </App>
  );
}
async function chooseRelease() {
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '发布版本' }));
  fireEvent.click(await screen.findByText(/正式版 ·/));
}

describe('原生智能体首次授权', () => {
  it('要求明确选择已发布版本，默认只授权给自己', async () => {
    show();
    expect(screen.getByText('仅本人')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '创建授权' }));
    expect(await screen.findByText('请选择已发布版本')).toBeTruthy();
    expect(mocks.create).not.toHaveBeenCalled();
    await chooseRelease();
    fireEvent.click(screen.getByRole('button', { name: '创建授权' }));
    await waitFor(() =>
      expect(mocks.create).toHaveBeenCalledWith({
        releaseId: 'release-1',
        body: {
          displayName: '检索助手',
          visibility: { scope: 'private', userIds: [] },
          pinned: false
        }
      })
    );
  });
  it('不使用其他智能体或已撤回的发布', () => {
    mocks.query.data = [
      { ...release, agentId: 'other' },
      { ...release, status: 'revoked' }
    ];
    show();
    expect(screen.getByText('请先发布智能体')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '创建授权' })).toBeNull();
  });
  it('发布目录失败时支持重试', () => {
    mocks.query.error = new Error('unavailable');
    show();
    fireEvent.click(screen.getByRole('button', { name: /重\s*试/ }));
    expect(mocks.refetch).toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });
  it('保存失败保留选择并允许重新授权', async () => {
    mocks.create.mockRejectedValueOnce(new Error('授权服务暂不可用'));
    show();
    await chooseRelease();
    fireEvent.click(screen.getByRole('button', { name: '创建授权' }));
    expect(await screen.findByText('授权服务暂不可用')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '创建授权' }));
    await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(2));
  });
  it('指定成员范围要求至少选择一个成员', async () => {
    show();
    await chooseRelease();
    fireEvent.mouseDown(screen.getByRole('combobox', { name: '可见范围' }));
    fireEvent.click(await screen.findByText('指定成员'));
    await screen.findByRole('combobox', { name: '可见成员' });
    fireEvent.click(screen.getByRole('button', { name: '创建授权' }));
    expect(await screen.findByText('请至少选择一名成员')).toBeTruthy();
    expect(mocks.create).not.toHaveBeenCalled();
  });
  it('显示授权边界说明，不让用户误以为授权涵盖模型和数据权限', () => {
    show();
    expect(screen.getByText(/可见范围不包含模型、应用或数据的访问权限/)).toBeTruthy();
  });
});

function editGrant(status: AgentGrant['status'] = 'enabled') {
  const grant: AgentGrant = {
    grantId: 'grant-1',
    tenantId: 'tenant-1',
    agentId: release.agentId,
    displayName: release.name,
    ownerUserId: 'user-1',
    status,
    currentReleaseId: release.releaseId,
    pinned: false,
    visibility: { scope: 'private', userIds: [] },
    grantedAt: release.publishedAt,
    createdAt: release.publishedAt,
    updatedAt: release.publishedAt
  };
  const close = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <App>
        <AgentGrantDrawer
          grantEntry={{ grant, release }}
          name={release.name}
          disabled={false}
          onClose={close}
        >
          {null}
        </AgentGrantDrawer>
      </App>
    </QueryClientProvider>
  );
  return close;
}

describe('智能体授权与安装', () => {
  it('版本与范围一起保存，失败后保留草稿，未确认时不安装', async () => {
    mocks.query.data.push({ ...release, releaseId: 'release-2', channel: 'beta' });
    mocks.update.mockRejectedValue(new Error('授权暂未保存'));
    editGrant();
    fireEvent.mouseDown(screen.getByRole('combobox', { name: '发布版本' }));
    fireEvent.click(await screen.findByText(/测试版 ·/));
    fireEvent.mouseDown(screen.getByRole('combobox', { name: '可见范围' }));
    fireEvent.click(await screen.findByText('企业全员可见'));
    expect(mocks.update).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '保存授权' }));
    expect(await screen.findByText('授权暂未保存')).toBeTruthy();
    expect(mocks.update).toHaveBeenCalledWith({
      grantId: 'grant-1',
      body: { releaseId: 'release-2', visibility: { scope: 'tenant', userIds: [] } }
    });
    fireEvent.click(screen.getByRole('button', { name: '保存授权' }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(2));
    expect(mocks.update.mock.calls[1]).toEqual(mocks.update.mock.calls[0]);
    expect(mocks.install).not.toHaveBeenCalled();
  });
  it('只在确认后安装当前授权版本', async () => {
    editGrant();
    fireEvent.click(screen.getByRole('button', { name: '安装授权版本' }));
    expect(mocks.install).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: '确认安装' }));
    await waitFor(() => expect(mocks.install).toHaveBeenCalledWith('agent-1', 'release-1'));
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it.each(['disabled', 'suspended'] as const)('%s 授权不能安装', (status) => {
    editGrant(status);
    expect(screen.queryByRole('button', { name: '安装授权版本' })).toBeNull();
  });
});
