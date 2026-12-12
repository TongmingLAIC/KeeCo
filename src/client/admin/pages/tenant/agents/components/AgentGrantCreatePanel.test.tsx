// @vitest-environment jsdom
import { App } from 'antd';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentReleaseProjection } from '@keeco/shared/api';

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  refetch: vi.fn(),
  query: { data: [] as AgentReleaseProjection[], error: null as Error | null, isLoading: false }
}));
vi.mock('@keeco/shared/hooks', () => ({
  useAgentReleaseCatalog: () => ({ ...mocks.query, refetch: mocks.refetch }),
  useCreateAgentGrant: () => ({ mutateAsync: mocks.create, isPending: false }),
  useUsers: () => ({ data: [{ id: 'user-2', displayName: '同事' }], isLoading: false })
}));
vi.mock('@keeco/plugins/agents/client/hooks/catalog', () => ({
  useAgentReleaseCatalog: () => ({ ...mocks.query, refetch: mocks.refetch }),
  useCreateAgentGrant: () => ({ mutateAsync: mocks.create, isPending: false }),
  useUsers: () => ({ data: [{ id: 'user-2', displayName: '同事' }], isLoading: false })
}));
import { AgentGrantCreatePanel } from './AgentGrantCreatePanel';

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
    expect(screen.getByText(/实际执行仍受发起人权限和企业资源策略约束/)).toBeTruthy();
  });
});
