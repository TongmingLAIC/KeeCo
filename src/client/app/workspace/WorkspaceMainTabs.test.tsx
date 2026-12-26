import { fireEvent, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { useState, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, expect, it, vi } from 'vitest';
import type { ProjectView } from '@keeco/contracts';
import { ApiError } from '@keeco/shared/api';
import { renderWithApplicationUI } from '../test/applicationUI';
import {
  WorkspaceMainTabView,
  WorkspaceMainTabsProvider,
  useWorkspaceActiveMainTab,
  useWorkspaceMainTabHost,
  useWorkspaceMainTabs
} from './WorkspaceMainTabs';
import { SessionTabs } from '../session/SessionTabs';
import { useWorkspaceTabs, type SessionTab } from './useWorkspaceTabs';
import { ProjectSessionEntry } from '@keeco/plugins/projects/client/session/ProjectSessionEntry';
import { writeWorkspaceLayout } from './workspaceTabStorage';
import ProjectsPage from '@keeco/plugins/projects/client/pages/ProjectsPage';

const render = renderWithApplicationUI([]);
const api = vi.hoisted(() => ({
  list: vi.fn(),
  get: vi.fn(),
  sessions: vi.fn(),
  memory: vi.fn(),
  filesList: vi.fn()
}));
vi.mock('@keeco/shared/auth/useSignedIn', () => ({ useSignedIn: () => true }));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({
    status: 'authenticated',
    user: { id: 'owner', accountId: 'owner', tenantId: 'local' }
  })
}));
vi.mock('@keeco/plugins/agenda/client', () => ({ useMeetingAgendaProject: () => undefined }));
vi.mock('@keeco/plugins/projects/client/projectApi', async (original) => ({
  ...(await original<typeof import('@keeco/plugins/projects/client/projectApi')>()),
  listProjects: api.list,
  getProject: api.get,
  listProjectSessions: api.sessions,
  listProjectFiles: api.filesList
}));
vi.mock('@keeco/plugins/projects/client/api/projectMemory', () => ({
  projectMemoryApi: { read: api.memory }
}));
vi.mock('../pages/usePluginUpdates', () => ({
  usePluginUpdates: () => ({ data: { packageKeys: [] } })
}));
// The session under test is the resident agent's home session: its host may
// open the KeeBot main tab; other sessions' hosts drop the request.
vi.mock('../session/residentHomeSession', () => ({
  useKeeHomeSession: () => ({ homeSessionId: 'one', residentStatus: 'active' })
}));
vi.mock('../pages/PluginLibraryPage', () => ({
  PluginLibraryPage: () => <div>插件目录面板</div>
}));

const project: ProjectView = {
  id: 'project-a',
  name: '个人产品',
  description: '',
  lifecycle: 'active',
  revision: 1,
  sessionCount: 0,
  createdAt: '2026-12-01',
  updatedAt: '2026-12-01'
};

function Address() {
  const location = useLocation();
  return <output aria-label="地址">{location.pathname + location.search}</output>;
}

/** The session side of the host: real tab strip plus the request consumer. */
function SessionHost({
  persist = false,
  sessionId = 'one'
}: {
  persist?: boolean;
  sessionId?: string;
}) {
  const tabs = useWorkspaceTabs('test:main-tabs', persist);
  // Mirrors SessionPage's derived read for the rail highlight channel.
  const selected = tabs.tabs.find((tab) => tab.key === tabs.active);
  const activeMainTab =
    selected &&
    (selected.kind === 'market' ||
      selected.kind === 'materials' ||
      selected.kind === 'project-details' ||
      selected.kind === 'kee')
      ? selected.kind
      : null;
  useWorkspaceMainTabHost({ ...tabs, activeMainTab, foreground: true, sessionId });
  return (
    <SessionTabs
      scopeToken={tabs.scopeToken}
      tabs={tabs.topTabs}
      active={tabs.topActive}
      full={false}
      onSelect={tabs.select}
      onClose={tabs.close}
      onHide={() => {}}
      renderTab={(tab) =>
        tab.kind === 'market' || tab.kind === 'project-details' || tab.kind === 'kee' ? (
          <WorkspaceMainTabView
            tab={tab}
            onCategoryChange={(category) =>
              tabs.patchTab(tab.key, (item) =>
                item.kind === 'market' ? { ...item, category } : item
              )
            }
            onDetailsTabChange={(next) =>
              tabs.patchTab(tab.key, (item) =>
                item.kind === 'project-details' ? { ...item, tab: next } : item
              )
            }
            onMaterialsSectionChange={(section) =>
              tabs.patchTab(tab.key, (item) =>
                item.kind === 'materials' ? { ...item, section } : item
              )
            }
            onKeeViewChange={(view) =>
              tabs.patchTab(tab.key, (item) => (item.kind === 'kee' ? { ...item, view } : item))
            }
            onUnavailable={() => tabs.close(tab.key)}
          />
        ) : null
      }
      documentPane={null}
    />
  );
}

function Probe({ action }: { action: 'project' | 'market' | 'kee' }) {
  const mainTabs = useWorkspaceMainTabs();
  return (
    <button
      type="button"
      onClick={() =>
        action === 'project'
          ? mainTabs?.openProject('project-a', 'sessions')
          : action === 'kee'
            ? mainTabs?.openKee('overview')
            : mainTabs?.openMarket()
      }
    >
      {action === 'project' ? '打开项目标签' : action === 'kee' ? '打开 Kee 标签' : '打开市场标签'}
    </button>
  );
}

function RailProbe() {
  const activeMainTab = useWorkspaceActiveMainTab();
  return <output aria-label="激活主标签">{activeMainTab ?? ''}</output>;
}

/** ProjectSessionEntry's resident-binding read runs on the app QueryClient in production. */
function WithQueryClient({ children }: { children: ReactNode }) {
  const [client] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
  );
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function mount(initialEntry = '/session/one', persist = false) {
  return render(
    <WorkspaceMainTabsProvider>
      <MemoryRouter initialEntries={[initialEntry]}>
        <Probe action="project" />
        <Probe action="market" />
        <Probe action="kee" />
        <SessionHost persist={persist} />
        <RailProbe />
        <Address />
      </MemoryRouter>
    </WorkspaceMainTabsProvider>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  api.list.mockResolvedValue({ available: true, projects: [project] });
  api.get.mockResolvedValue({ project });
  api.sessions.mockResolvedValue({ sessions: [] });
  api.filesList.mockResolvedValue({ prefix: '', entries: [], truncated: false });
  api.memory.mockResolvedValue({
    memory: { text: '' },
    enabled: true,
    revision: 1,
    updatedAt: null
  });
});

it('opens the project details main tab in place without leaving the conversation', async () => {
  mount('/session/one');
  expect(screen.getByRole('status', { name: '地址' }).textContent).toBe('/session/one');
  fireEvent.click(screen.getByRole('button', { name: '打开项目标签' }));
  expect(await screen.findByRole('heading', { name: '个人产品' })).toBeTruthy();
  expect(screen.getByRole('tab', { name: '项目详情' }).getAttribute('aria-selected')).toBe('true');
  expect(screen.getByText('还没有项目会话')).toBeTruthy();
  // The conversation route stays untouched; the tab opens beside it.
  expect(screen.getByRole('status', { name: '地址' }).textContent).toBe('/session/one');
});

it('opens the KeeBot main tab in place and re-opens stay one tab beside the conversation', async () => {
  mount('/session/one');
  fireEvent.click(screen.getByRole('button', { name: '打开 Kee 标签' }));
  await screen.findByRole('tab', { name: 'KeeBot' });
  expect(screen.getByRole('tab', { name: 'KeeBot' }).getAttribute('aria-selected')).toBe('true');
  expect(screen.getByRole('status', { name: '激活主标签' }).textContent).toBe('kee');
  // The conversation route stays untouched; the tab opens beside it.
  expect(screen.getByRole('status', { name: '地址' }).textContent).toBe('/session/one');
  // A repeat open re-targets the same single tab instead of stacking another.
  fireEvent.click(screen.getByRole('button', { name: '打开 Kee 标签' }));
  expect(screen.getAllByRole('tab', { name: 'KeeBot' })).toHaveLength(1);
});

it('never opens the KeeBot main tab in a session that is not its home window', () => {
  const other = render(
    <WorkspaceMainTabsProvider>
      <MemoryRouter initialEntries={['/session/other']}>
        <Probe action="kee" />
        <SessionHost sessionId="other" />
        <Address />
      </MemoryRouter>
    </WorkspaceMainTabsProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: '打开 Kee 标签' }));
  // The request stays pending for the home session's host instead of landing
  // in this session's strip.
  expect(screen.queryByRole('tab', { name: 'KeeBot' })).toBeNull();
  other.unmount();
});

it('closes the project tab once the project is gone instead of retrying the dead API', async () => {
  mount('/session/one');
  api.get.mockRejectedValue(new ApiError(404, '项目不存在'));
  fireEvent.click(screen.getByRole('button', { name: '打开项目标签' }));
  await screen.findByRole('tab', { name: '项目详情' });
  // One authoritative 404 retires the tab; no silent retry storm follows.
  await waitFor(() => expect(screen.queryByRole('tab', { name: '项目详情' })).toBeNull());
  expect(api.get).toHaveBeenCalledTimes(1);
});

it('keeps main tabs side by side and closes each through the strip', async () => {
  mount('/session/one');
  fireEvent.click(screen.getByRole('button', { name: '打开项目标签' }));
  await screen.findByRole('heading', { name: '个人产品' });
  fireEvent.click(screen.getByRole('button', { name: '打开市场标签' })); // The market tab renders the real catalog with its horizontal category row.
  expect(await screen.findByText('插件目录面板')).toBeTruthy();
  expect(screen.getByRole('tab', { name: '能力市场' }).getAttribute('aria-selected')).toBe('true');
  expect(screen.getByRole('tab', { name: '插件' })).toBeTruthy();
  // Category tabs steer the tab's private router, never the conversation route.
  fireEvent.click(screen.getByRole('tab', { name: '技能' }));
  expect(screen.getByRole('tab', { name: '技能' }).getAttribute('aria-selected')).toBe('true');
  expect(screen.getByRole('status', { name: '地址' }).textContent).toBe('/session/one');
  // The strip close acts on its own tab only.
  fireEvent.click(screen.getByRole('button', { name: '关闭标签页：能力市场' }));
  expect(screen.queryByRole('tab', { name: '能力市场' })).toBeNull();
  expect(screen.getByRole('tab', { name: '项目详情' })).toBeTruthy();
  // Switching back remounts the tab body; the details reload asynchronously.
  fireEvent.click(screen.getByRole('tab', { name: '项目详情' }));
  expect(await screen.findByRole('heading', { name: '个人产品' })).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: '关闭标签页：项目详情' }));
  // With no main tabs left the strip retires and the conversation stands alone.
  expect(screen.queryByRole('tab', { name: '项目详情' })).toBeNull();
  expect(screen.queryByRole('tab', { name: '能力市场' })).toBeNull();
  // Reopening resumes the last viewed project.
  fireEvent.click(screen.getByRole('button', { name: '打开项目标签' }));
  expect(await screen.findByRole('heading', { name: '个人产品' })).toBeTruthy();
  expect(screen.getByRole('tab', { name: '项目详情' }).getAttribute('aria-selected')).toBe('true');
});

it('publishes the foreground main tab for the rail and clears it when the tab leaves', async () => {
  mount('/session/one');
  expect(screen.getByLabelText('激活主标签').textContent).toBe('');
  fireEvent.click(screen.getByRole('button', { name: '打开市场标签' }));
  await screen.findByText('插件目录面板');
  expect(screen.getByLabelText('激活主标签').textContent).toBe('market');
  fireEvent.click(screen.getByRole('button', { name: '关闭标签页：能力市场' }));
  await waitFor(() => expect(screen.getByLabelText('激活主标签').textContent).toBe(''));
});

it('restores a persisted market tab through the workspace layout storage', async () => {
  writeWorkspaceLayout('test:main-tabs', {
    tabs: [{ key: 'market', kind: 'market', title: '能力市场', category: 'skills' }],
    active: 'market',
    full: false
  });
  mount('/session/one', true);
  expect(screen.getByRole('tab', { name: '能力市场' }).getAttribute('aria-selected')).toBe('true');
  expect(await screen.findByText('插件目录面板')).toBeTruthy();
});

it('maps project deep links into the main tab and keeps the conversation route', async () => {
  render(
    <WithQueryClient>
      <WorkspaceMainTabsProvider>
        <MemoryRouter initialEntries={['/session?project=project-a&tab=files']}>
          <ProjectSessionEntry>
            <SessionHost />
          </ProjectSessionEntry>
          <Address />
        </MemoryRouter>
      </WorkspaceMainTabsProvider>
    </WithQueryClient>
  );
  expect(await screen.findByRole('button', { name: '创建默认工作区' })).toBeTruthy();
  expect(screen.getByRole('status', { name: '地址' }).textContent).toBe(
    '/session?project=project-a&tab=files'
  );
  expect(screen.getByRole('tab', { name: '项目详情' }).getAttribute('aria-selected')).toBe('true');
});

it('maps a market deep link into the market main tab with its category and seed', async () => {
  render(
    <WithQueryClient>
      <WorkspaceMainTabsProvider>
        <MemoryRouter initialEntries={['/session?market=skills&from=assistant']}>
          <ProjectSessionEntry>
            <SessionHost />
          </ProjectSessionEntry>
          <Address />
        </MemoryRouter>
      </WorkspaceMainTabsProvider>
    </WithQueryClient>
  );
  expect(await screen.findByText('插件目录面板')).toBeTruthy();
  expect(screen.getByRole('tab', { name: '能力市场' }).getAttribute('aria-selected')).toBe('true');
  expect(screen.getByRole('status', { name: '地址' }).textContent).toBe(
    '/session?market=skills&from=assistant'
  );
});

it('keeps compose conversations and resource handoffs outside the main tabs', async () => {
  const compose = render(
    <WithQueryClient>
      <WorkspaceMainTabsProvider>
        <MemoryRouter initialEntries={['/session?project=project-a&compose=1']}>
          <ProjectSessionEntry>
            <div>会话页</div>
          </ProjectSessionEntry>
        </MemoryRouter>
      </WorkspaceMainTabsProvider>
    </WithQueryClient>
  );
  await waitFor(() => expect(compose.container.textContent).toContain('会话页'));
  expect(screen.queryByRole('tab', { name: '项目详情' })).toBeNull();
});

it('hands legacy /projects deep links to the session window with their parameters', async () => {
  render(
    <WorkspaceMainTabsProvider>
      <MemoryRouter initialEntries={['/projects?project=project-a&tab=memory']}>
        <ProjectsPage />
        <Address />
      </MemoryRouter>
    </WorkspaceMainTabsProvider>
  );
  await waitFor(() =>
    expect(screen.getByRole('status', { name: '地址' }).textContent).toBe(
      '/session?project=project-a&tab=memory'
    )
  );
  expect(screen.queryByRole('heading', { name: '个人产品' })).toBeNull();
});

/** A parent that applies the patches the tab reports, plus a lagging stale one. */
function MarketTabHarness() {
  const [tab, setTab] = useState<Extract<SessionTab, { kind: 'market' }>>({
    key: 'market',
    kind: 'market',
    title: '能力市场',
    category: 'plugins',
    categoryVersion: 0
  });
  return (
    <>
      <button type="button" onClick={() => setTab((prev) => ({ ...prev, category: 'skills' }))}>
        应用滞后的技能补丁
      </button>
      <button
        type="button"
        onClick={() =>
          setTab((prev) => ({
            ...prev,
            category: 'mcp',
            categoryVersion: (prev.categoryVersion ?? 0) + 1
          }))
        }
      >
        请求打开 MCP
      </button>
      <WorkspaceMainTabView
        tab={tab}
        onCategoryChange={(category) => setTab((prev) => ({ ...prev, category }))}
        onDetailsTabChange={() => {}}
        onMaterialsSectionChange={() => {}}
        onKeeViewChange={() => {}}
        onUnavailable={() => {}}
      />
    </>
  );
}

it('keeps rapid alternating category clicks on the last clicked tab', async () => {
  mount('/session/one');
  fireEvent.click(screen.getByRole('button', { name: '打开市场标签' }));
  await screen.findByText('插件目录面板');
  for (const name of ['技能', 'MCP', '智能体']) {
    fireEvent.click(screen.getByRole('tab', { name }));
    expect(screen.getByRole('tab', { name }).getAttribute('aria-selected')).toBe('true');
  }
  expect(screen.getByRole('tab', { name: '智能体' }).getAttribute('aria-selected')).toBe('true');
  // The category lives in the tab's private router; the conversation route stays.
  expect(screen.getByRole('status', { name: '地址' }).textContent).toBe('/session/one');
});

it('never steers the market router on an echo of its own category report', async () => {
  render(<MarketTabHarness />);
  await screen.findByText('插件目录面板');
  fireEvent.click(screen.getByRole('tab', { name: '技能' }));
  expect(screen.getByRole('tab', { name: '技能' }).getAttribute('aria-selected')).toBe('true');
  fireEvent.click(screen.getByRole('tab', { name: '智能体' }));
  expect(screen.getByRole('tab', { name: '智能体' }).getAttribute('aria-selected')).toBe('true');
  // The stale 技能 report lands after the user already moved on (the queued
  // parent patch): it is an echo, not a request, and must not steer the router.
  fireEvent.click(screen.getByRole('button', { name: '应用滞后的技能补丁' }));
  expect(screen.getByRole('tab', { name: '智能体' }).getAttribute('aria-selected')).toBe('true');
  // A genuine external request still steers.
  fireEvent.click(screen.getByRole('button', { name: '请求打开 MCP' }));
  expect(screen.getByRole('tab', { name: 'MCP' }).getAttribute('aria-selected')).toBe('true');
  // Further echoes stay inert too.
  fireEvent.click(screen.getByRole('button', { name: '应用滞后的技能补丁' }));
  expect(screen.getByRole('tab', { name: 'MCP' }).getAttribute('aria-selected')).toBe('true');
});
