// @vitest-environment jsdom

import { App } from 'antd';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const { navigate, tableProps, agentState } = vi.hoisted(() => ({
  navigate: vi.fn(),
  tableProps: { current: undefined as AgentTableProps | undefined },
  agentState: {
    sourceKind: 'git',
    canManage: true,
    denied: false,
    release: {} as Record<string, unknown>
  }
}));

interface AgentTableColumn {
  key?: string;
  disable?: boolean;
  fixed?: 'left' | 'right';
  render?: (dom: unknown, item: { id: string; name: string }) => ReactNode;
}

interface AgentTableProps {
  columns?: AgentTableColumn[];
  columnsStateKey?: string;
  dataSource?: Array<{ id: string; name: string }>;
  onRow?: (item: { id: string; name: string }) => { onClick?: () => void };
}

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<typeof import('react-router-dom')>('react-router-dom');
  return {
    ...actual,
    useNavigate: () => navigate
  };
});

vi.mock('@keeco/shared/auth', async (original) => ({
  ...(await original<typeof import('@keeco/shared/auth')>()),
  useCan: () => agentState.canManage
}));

vi.mock('@keeco/shared/menu/consoleRoutes', async () => {
  const actual = await vi.importActual<typeof import('@keeco/shared/menu/consoleRoutes')>(
    '@keeco/shared/menu/consoleRoutes'
  );
  return {
    ...actual,
    useAdminRouteQuery: () => ({
      tid: 'tenant-1',
      team: '',
      request: '',
      span: '',
      section: '',
      host: ''
    })
  };
});

vi.mock('@keeco/shared/hooks', () => ({
  useAgents: () => ({
    data: [
      {
        id: 'agent-1',
        name: 'OpenClaw',
        description: '',
        sourceKind: agentState.sourceKind,
        ...agentState.release,
        version: 1
      }
    ],
    error: null,
    isLoading: false,
    refetch: vi.fn()
  }),
  useAgentReleaseCatalog: () => ({ data: [], error: null, isLoading: false }),
  useTenantAgentGrants: () => ({ data: [], error: null, isLoading: false })
}));
vi.mock('@keeco/plugins/agents/client/hooks/catalog', async (original) => ({
  ...(await original<typeof import('@keeco/plugins/agents/client/hooks/catalog')>()),
  useAgents: () => ({
    data: [
      {
        id: 'agent-1',
        name: 'OpenClaw',
        description: '',
        sourceKind: agentState.sourceKind,
        ...agentState.release,
        version: 1
      }
    ],
    error: null,
    isLoading: false,
    refetch: vi.fn()
  }),
  useAgentReleaseCatalog: () => ({ data: [], error: null, isLoading: false }),
  useTenantAgentGrants: () => ({ data: [], error: null, isLoading: false })
}));
vi.mock('@keeco/plugins/authoring/client/hooks/agentLifecycle', async (original) => ({
  ...(await original<typeof import('@keeco/plugins/authoring/client/hooks/agentLifecycle')>()),
  useAgents: () => ({
    data: [
      {
        id: 'agent-1',
        name: 'OpenClaw',
        description: '',
        sourceKind: agentState.sourceKind,
        ...agentState.release,
        version: 1
      }
    ],
    error: agentState.denied ? { status: 403, message: 'Forbidden' } : null,
    isLoading: false,
    refetch: vi.fn()
  }),
  useAgentReleaseCatalog: () => ({ data: [], error: null, isLoading: false }),
  useTenantAgentGrants: () => ({ data: [], error: null, isLoading: false })
}));

vi.mock('./agents/components/AgentGrantCreatePanel', () => ({
  AgentGrantCreatePanel: () => <div>首次授权表单</div>
}));

vi.mock('@keeco/components/advanced', async () => {
  const actual = await vi.importActual<typeof import('@keeco/components/advanced')>(
    '@keeco/components/advanced'
  );
  return {
    ...actual,
    DataProTable: (props: AgentTableProps) => {
      tableProps.current = props;
      const item = props.dataSource?.[0];
      if (!item) return null;
      const row = props.onRow?.(item);
      const name = props.columns
        ?.find((column) => column.key === 'name')
        ?.render?.(undefined, item);
      const actions = props.columns
        ?.find((column) => column.key === 'actions')
        ?.render?.(undefined, item);
      return (
        <div data-testid="agent-row" onClick={row?.onClick}>
          {name}
          {actions}
        </div>
      );
    }
  };
});

import AgentCenterPage from './AgentCenterPage';

function renderAgentCenter(path = '/console/agent?tid=tenant-1') {
  render(
    <MemoryRouter initialEntries={[path]}>
      <App>
        <AgentCenterPage />
      </App>
    </MemoryRouter>
  );
}

beforeAll(() => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn()
  }));
  vi.stubGlobal(
    'ResizeObserver',
    class ResizeObserverMock {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
});

afterEach(() => {
  cleanup();
  navigate.mockClear();
  tableProps.current = undefined;
  agentState.sourceKind = 'git';
  agentState.canManage = true;
  agentState.denied = false;
  agentState.release = {};
});

describe('AgentCenterPage interactions', () => {
  it('无管理权限时不显示授权数据，也不能从深链接进入授权表单', async () => {
    agentState.canManage = false;
    renderAgentCenter('/console/agent?tid=tenant-1&grant=agent-1');
    expect(await screen.findByText('无权管理智能体授权')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '管理授权 · OpenClaw' })).toBeNull();
    expect(screen.queryByText('首次授权表单')).toBeNull();
    expect(tableProps.current?.columns?.some((column) => column.key === 'authorization')).toBe(
      false
    );
  });

  it('列表权限收回后隐藏缓存的智能体和深链接授权表单', async () => {
    agentState.denied = true;
    renderAgentCenter('/console/agent?tid=tenant-1&grant=agent-1');
    expect(await screen.findByText('智能体列表加载失败')).toBeTruthy();
    expect(screen.queryByText('OpenClaw')).toBeNull();
    expect(screen.queryByText('首次授权表单')).toBeNull();
  });

  it('shows when an agent was published in the grant summary, as the list row does', async () => {
    agentState.release = { releaseStatus: 'stable', publishedAt: '2026-11-10T01:02:00.000Z' };
    renderAgentCenter('/console/agent?tid=tenant-1&grant=agent-1');
    // The agent list's release cell dates the publication (publishedAt); the
    // grant summary of the same agent shows its release status but must not
    // drop when it was published.
    expect(await screen.findByText(/11月10日|11-10|2026-11-10/)).toBeTruthy();
  });

  it('无授权记录的原生智能体也能打开首次授权入口', async () => {
    agentState.sourceKind = 'native';
    renderAgentCenter();
    fireEvent.click(screen.getByRole('button', { name: '管理授权 · OpenClaw' }));
    expect(await screen.findByText('首次授权表单')).toBeTruthy();
  });

  it('固定操作列并在更多操作里打开该智能体的模型请求', async () => {
    renderAgentCenter();

    expect(tableProps.current?.columnsStateKey).toBe('tenant-agent-center-v2');
    expect(tableProps.current?.columns?.find((column) => column.key === 'actions')).toMatchObject({
      disable: true,
      fixed: 'right'
    });
    expect(screen.getByRole('button', { name: '管理授权 · OpenClaw' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: '查看模型请求' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '更多操作 · OpenClaw' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '查看模型请求' }));
    expect(navigate).toHaveBeenCalledWith('/console/traces?tid=tenant-1&agentId=agent-1');
  });

  it('用名称链接进入当前控制台对应来源的编辑页', () => {
    renderAgentCenter();
    expect(screen.getByRole('link', { name: 'OpenClaw' }).getAttribute('href')).toBe(
      '/console/agent/git-studio?tid=tenant-1&id=agent-1'
    );
  });

  it('直接显示已停用来源的名称', () => {
    agentState.sourceKind = 'oci';
    renderAgentCenter();
    expect(screen.getByText('OpenClaw')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'OpenClaw' })).toBeNull();
  });

  it('点击已发布智能体列表行不会进入 Studio', () => {
    renderAgentCenter();

    fireEvent.click(screen.getByTestId('agent-row'));

    expect(navigate).not.toHaveBeenCalled();
  });
});
