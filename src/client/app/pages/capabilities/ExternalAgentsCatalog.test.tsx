import { RouteReturnProvider } from '@keeco/shared/hooks/useRouteReturn';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ConfigProvider } from 'antd';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ExternalAgentAvailability } from '@keeco/contracts';
vi.mock('@keeco/plugins/projects/client/projectApi', async (original) => ({
  ...(await original<typeof import('@keeco/plugins/projects/client/projectApi')>()),
  listProjects: async () => ({ projects: [], available: true })
}));
import {
  ExternalAgentsCatalog,
  matchesExternalAgent,
  useExternalAgentDirectory
} from './ExternalAgentsCatalog';

const mocks = vi.hoisted(() => ({
  inventory: {
    data: undefined as unknown,
    loading: false,
    settled: true,
    error: undefined as string | undefined
  },
  execution: {
    data: undefined as unknown,
    loading: false,
    settled: true,
    error: undefined as string | undefined
  },
  refresh: vi.fn(),
  library: vi.fn(),
  readSwitch: vi.fn(),
  setSwitch: vi.fn()
}));
vi.mock('@keeco/plugins/external-agents/client/hooks/useExternalAgents', () => ({
  useExternalAgents: (enabled: boolean, view?: string) => ({
    ...(view === 'installation'
      ? mocks.inventory
      : enabled
        ? mocks.execution
        : { data: undefined, loading: false, settled: true }),
    refresh: mocks.refresh
  })
}));
vi.mock('@keeco/shared/hooks', () => ({ useSelfModels: () => ({ data: [] }) }));
vi.mock('@keeco/shared/api/client', () => ({
  apiGet: (path: string, options?: unknown) =>
    (path.endsWith('/library') ? mocks.library : mocks.readSwitch)(path, options),
  apiCommand: mocks.setSwitch
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { kind: 'local-owner', ownerId: 'owner' } })
}));
const codex: ExternalAgentAvailability = {
  provider: 'codex',
  name: 'Codex',
  aliases: ['codex'],
  installed: true,
  available: false,
  state: 'connection-required',
  authentication: 'not-checked',
  message: '',
  installationUrl: 'https://example.com/codex',
  connectionProtocol: 'Codex App Server'
};
const kimi: ExternalAgentAvailability = {
  ...codex,
  provider: 'kimi-work',
  name: 'Kimi Work',
  aliases: ['kimi'],
  state: 'unsupported',
  connectionProtocol: undefined
};
function Location() {
  const location = useLocation();
  return <output aria-label="navigation">{JSON.stringify(location)}</output>;
}
function AgentDirectory({
  search,
  installedOnly,
  management
}: {
  search: string;
  installedOnly: boolean;
  management: boolean;
}) {
  const location = useLocation();
  const directory = useExternalAgentDirectory(
    true,
    new URLSearchParams(location.search).has('external')
  );
  if (!directory) throw new Error('Missing external agent directory fixture');
  const agents = directory.records?.filter(
    (agent) => (!installedOnly || agent.installed) && matchesExternalAgent(agent, search)
  );
  return (
    <ExternalAgentsCatalog
      directory={directory}
      agents={agents}
      context={(pluginFocus) => ({ pluginFocus, pluginScroll: 0 })}
      management={management || location.pathname === '/settings/capabilities/agents'}
    />
  );
}
function mount({
  path = '/market/agents',
  search = '',
  installedOnly = false,
  management = false
} = {}) {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <ConfigProvider theme={{ token: { motion: false } }}>
        <MemoryRouter initialEntries={[path]}>
          <RouteReturnProvider>
            <AgentDirectory search={search} installedOnly={installedOnly} management={management} />
            <Location />
          </RouteReturnProvider>
        </MemoryRouter>
      </ConfigProvider>
    </QueryClientProvider>
  );
}
async function menu(name = 'Codex') {
  fireEvent.click(screen.getByRole('button', { name: `${name}的更多操作` }));
  return screen.findByRole('menu');
}
beforeEach(() => {
  mocks.inventory.data = { agents: [codex, kimi] };
  mocks.inventory.error = undefined;
  mocks.execution.data = {
    agents: [{ ...codex, available: true, state: 'available', authentication: 'signed-in' }, kimi]
  };
  mocks.execution.error = undefined;
  mocks.refresh.mockResolvedValue(undefined);
  mocks.readSwitch.mockResolvedValue({ enabled: true, revision: 1 });
  mocks.library.mockResolvedValue({
    state: 'ready',
    projects: [{ path: '/native', name: 'Native project' }],
    sessions: [
      {
        externalRef: 'first',
        title: 'Original session',
        projectPath: '/native',
        updatedAt: '2026-07-01T10:00:00.000Z'
      },
      { externalRef: 'second', title: 'Other session', projectPath: null, updatedAt: null }
    ],
    resumeSupported: false,
    truncated: false
  });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('browses without management controls, opens a detail, and uses the shared session entry', async () => {
  mount();
  expect(screen.getByText('已安装 · 未检查连接')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '检查连接' })).toBeNull();
  expect(mocks.setSwitch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('link', { name: /Codex.*已安装/ }));
  expect(await screen.findByRole('heading', { name: 'Codex' })).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('tab')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '立即试用' }));
  await waitFor(() =>
    expect(screen.getByLabelText('navigation').textContent).toContain('external:codex')
  );
  expect(mocks.library).not.toHaveBeenCalled();
  expect(mocks.setSwitch).not.toHaveBeenCalled();
});
it('labels catalog states with the external agent vocabulary and per-state tags', () => {
  mocks.execution.data = undefined;
  mocks.inventory.data = {
    agents: [
      { ...codex, provider: 'zcode', name: 'ZCode', state: 'disabled' as const },
      {
        ...codex,
        provider: 'workbuddy',
        name: 'WorkBuddy',
        installed: false,
        state: 'not-installed' as const
      }
    ]
  };
  mount();
  expect(screen.getByText('未启动').getAttribute('data-state')).toBe('disabled');
  expect(screen.getByText('未安装').getAttribute('data-state')).toBe('not-installed');
});
it('links to specific agent settings and preserves the detail return path', () => {
  mount({ path: '/market/agents?section=installed&search=Codex&external=codex' });
  expect(screen.getByRole('heading', { name: 'Codex' })).toBeTruthy();
  const detail = screen.getByLabelText('navigation').textContent;
  fireEvent.click(screen.getByRole('button', { name: '管理' }));
  const location = JSON.parse(screen.getByLabelText('navigation').textContent!);
  expect(location.pathname).toBe('/settings/capabilities/agents');
  expect(new URLSearchParams(location.search).get('external')).toBe('codex');
  expect(new URLSearchParams(location.search).get('returnTo')).toContain('search=Codex');
  fireEvent.click(screen.getByRole('button', { name: '查看详情' }));
  expect(screen.getByLabelText('navigation').textContent).toBe(detail);
  expect(mocks.setSwitch).not.toHaveBeenCalled();
});
it('keeps native-only history on the selected agent page and loads it without writing', async () => {
  mount();
  const actions = await menu('Kimi Work');
  expect(
    within(actions).getByRole('menuitem', { name: '开始会话' }).getAttribute('aria-disabled')
  ).toBe('true');
  fireEvent.click(within(actions).getByRole('menuitem', { name: '查看项目与会话' }));
  expect(await screen.findByRole('heading', { name: 'Kimi Work 的项目与会话' })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: 'Kimi Work' })).toBeNull();
  const project = await screen.findByRole('button', { name: 'Native project，1 个会话' });
  expect(project.getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByText('Original session')).toBeNull();
  fireEvent.click(project);
  expect(await screen.findByText('Original session')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '未归入项目，1 个会话' }));
  expect(project.getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByText('Original session')).toBeNull();
  expect(screen.getByText('Other session')).toBeTruthy();
  expect(screen.getByLabelText('navigation').textContent).toContain(
    'external=kimi-work&tab=history'
  );
  expect(mocks.library).toHaveBeenCalledExactlyOnceWith(
    '/api/v1/external-agents/kimi-work/library',
    expect.objectContaining({ signal: expect.any(AbortSignal) })
  );
  expect(mocks.setSwitch).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: /在 KeeCo 中继续/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '返回' }));
  expect(await screen.findByRole('link', { name: /Kimi Work/ })).toBeTruthy();
  expect(screen.getByLabelText('navigation').textContent).not.toContain('tab=history');
});
it('shows when each native session was last updated', async () => {
  mount();
  fireEvent.click(within(await menu()).getByRole('menuitem', { name: '查看项目与会话' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Native project，1 个会话' }));
  await screen.findByText('Original session');
  // The library session carries updatedAt from the source app; the row would
  // otherwise show only the title and look undated.
  expect(document.querySelector('time[datetime="2026-07-01T10:00:00.000Z"]')).not.toBeNull();
});
it('keeps a failed history load actionable on the agent page', async () => {
  mocks.library.mockRejectedValue(new Error('offline'));
  mount();
  fireEvent.click(within(await menu()).getByRole('menuitem', { name: '查看项目与会话' }));
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.getByLabelText('navigation').textContent).toContain('/market/agents');
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await waitFor(() => expect(mocks.library).toHaveBeenCalledTimes(2));
});
it('opens only the selected native session using the KeeCo ID returned by the host', async () => {
  const sessionId = '019ad914-217a-7000-8000-000000000012';
  mocks.library.mockResolvedValue({
    state: 'ready',
    projects: [{ path: '/native', name: 'Native project' }],
    sessions: [
      { externalRef: 'first', title: 'Original session', projectPath: '/native' },
      { externalRef: 'second', title: 'Other session', projectPath: '/native' }
    ],
    resumeSupported: true,
    truncated: false
  });
  mocks.setSwitch.mockResolvedValue({ sessionId });
  mount({ path: '/market/agents?external=codex' });
  fireEvent.click(screen.getByRole('button', { name: '查看项目与会话' }));
  expect(await screen.findByRole('heading', { name: 'Codex 的项目与会话' })).toBeTruthy();
  fireEvent.click(await screen.findByRole('button', { name: 'Native project，2 个会话' }));
  const action = await screen.findByRole('button', { name: '在 KeeCo 中继续 Other session' });
  expect(mocks.setSwitch).not.toHaveBeenCalled();
  fireEvent.click(action);
  await waitFor(() =>
    expect(screen.getByLabelText('navigation').textContent).toContain(`/session/${sessionId}`)
  );
  expect(mocks.setSwitch).toHaveBeenCalledExactlyOnceWith(
    '/api/v1/external-agents/codex/library/continue',
    { nativeRef: 'second' }
  );
});
it('returns from a directly opened library page to the agent detail', async () => {
  mount({ path: '/market/agents?search=Codex&external=codex&tab=history' });
  expect(await screen.findByRole('heading', { name: 'Codex 的项目与会话' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '返回' }));
  expect(await screen.findByRole('heading', { name: 'Codex' })).toBeTruthy();
  expect(screen.getByLabelText('navigation').textContent).toContain('search=Codex&external=codex');
});
it('filters the real inventory and does not infer a protocol for a history-only provider', () => {
  mount({ search: 'kimi', installedOnly: true });
  expect(screen.getByText('Kimi Work')).toBeTruthy();
  expect(screen.queryByText('Codex')).toBeNull();
  expect(screen.getByText('本机')).toBeTruthy();
});
it('shows unsupported hosts without inventing an available agent', () => {
  mocks.inventory.data = undefined;
  mount();
  expect(screen.getByText('当前服务未提供桌面外部智能体运行能力。')).toBeTruthy();
  expect(screen.queryByText('Codex')).toBeNull();
});

it('switches the selected agent as a whole', async () => {
  mocks.readSwitch.mockResolvedValue({ enabled: false, revision: 2 });
  mount({ path: '/settings/capabilities/agents?external=codex', management: true });
  const control = await screen.findByRole('switch', { name: '启用智能体' });
  await waitFor(() => expect((control as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(control);
  await waitFor(() =>
    expect(mocks.setSwitch).toHaveBeenCalledWith('/api/v1/external-agents/codex/enabled', {
      enabled: true,
      revision: 2
    })
  );
  expect(mocks.library).not.toHaveBeenCalled();
  expect(screen.queryByRole('region', { name: '访问权限' })).toBeNull();
});
