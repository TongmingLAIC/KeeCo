import { fireEvent, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import type { ProjectView } from '@keeco/contracts';
import { ApiError } from '@keeco/shared/api';
import { renderWithApplicationUI } from '../test/applicationUI';
import { ToolPanel, ToolPanelProvider, useToolPanel } from './ToolPanel';
import { ProjectSessionEntry } from '../session/ProjectSessionEntry';
import ProjectsPage from '../session/ProjectsPage';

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

function Probe({ action }: { action: 'project' | 'market' }) {
  const panel = useToolPanel();
  return (
    <button
      type="button"
      onClick={() =>
        action === 'project' ? panel?.openProjects('project-a', 'sessions') : panel?.openMarket()
      }
    >
      {action === 'project' ? '打开项目面板' : '打开市场面板'}
    </button>
  );
}

function mount(initialEntry = '/session/one') {
  return render(
    <ToolPanelProvider>
      <MemoryRouter initialEntries={[initialEntry]}>
        <Probe action="project" />
        <Probe action="market" />
        <ToolPanel />
        <Address />
      </MemoryRouter>
    </ToolPanelProvider>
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
  fireEvent.click(screen.getByRole('button', { name: '打开项目面板' }));
  expect(await screen.findByRole('heading', { name: '个人产品' })).toBeTruthy();
  expect(screen.getByRole('tab', { name: '项目详情' }).getAttribute('aria-selected')).toBe('true');
  expect(screen.getByText('还没有项目会话')).toBeTruthy();
  // The conversation route stays untouched; the panel docks beside it.
  expect(screen.getByRole('status', { name: '地址' }).textContent).toBe('/session/one');
});

it('closes the project tab once the project is gone instead of retrying the dead API', async () => {
  mount('/session/one');
  api.get.mockRejectedValue(new ApiError(404, '项目不存在'));
  fireEvent.click(screen.getByRole('button', { name: '打开项目面板' }));
  await screen.findByRole('tab', { name: '项目详情' });
  // One authoritative 404 retires the tab; no silent retry storm follows.
  await waitFor(() => expect(screen.queryByRole('tab', { name: '项目详情' })).toBeNull());
  expect(api.get).toHaveBeenCalledTimes(1);
});

it('keeps main tabs side by side and collapses after the last tab closes', async () => {
  mount();
  fireEvent.click(screen.getByRole('button', { name: '打开项目面板' }));
  await screen.findByRole('heading', { name: '个人产品' });
  fireEvent.click(screen.getByRole('button', { name: '打开市场面板' }));
  // The market tab renders the real catalog with its horizontal category row.
  expect(await screen.findByText('插件目录面板')).toBeTruthy();
  expect(screen.getByRole('tab', { name: '能力市场' }).getAttribute('aria-selected')).toBe('true');
  expect(screen.getByRole('tab', { name: '插件' })).toBeTruthy();
  // Category tabs steer the tab's private router, never the conversation route.
  fireEvent.click(screen.getByRole('tab', { name: '技能' }));
  expect(screen.getByRole('tab', { name: '技能' }).getAttribute('aria-selected')).toBe('true');
  expect(screen.getByRole('status', { name: '地址' }).textContent).toBe('/session/one');
  // Closing acts on the active tab only.
  fireEvent.click(screen.getByRole('button', { name: '关闭能力市场' }));
  expect(screen.queryByRole('tab', { name: '能力市场' })).toBeNull();
  expect(screen.getByRole('tab', { name: '项目详情' })).toBeTruthy();
  // Switching back remounts the panel body; the details reload asynchronously.
  fireEvent.click(screen.getByRole('tab', { name: '项目详情' }));
  expect(await screen.findByRole('heading', { name: '个人产品' })).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: '关闭项目详情' }));
  const strip = screen.getByRole('button', { name: '展开工具面板' });
  expect(strip.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(strip);
  // Expanding with no tabs keeps the panel usable: an empty state offers the
  // main tabs; the projects entry resumes the last viewed project.
  expect(screen.getByRole('button', { name: '收起工具面板' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '项目详情' }));
  expect(await screen.findByRole('heading', { name: '个人产品' })).toBeTruthy();
  expect(screen.getByRole('tab', { name: '项目详情' }).getAttribute('aria-selected')).toBe('true');
});

it('resizes through keyboard and pointer gestures and persists open state and width', async () => {
  localStorage.setItem('keeco.session.toolpanel-open', '1');
  localStorage.setItem('keeco.session.toolpanel-width', '360');
  localStorage.setItem(
    'keeco.session.toolpanel-tabs',
    JSON.stringify({ tabs: ['projects'], active: 'projects', projectId: 'project-a' })
  );
  mount('/session/one');
  const panel = await screen.findByRole('complementary', { name: '工具面板' });
  expect(panel.getAttribute('data-open')).toBe('true');
  expect(await screen.findByRole('heading', { name: '个人产品' })).toBeTruthy();
  const separator = screen.getByRole('separator', { name: '调整工具面板宽度' });
  fireEvent.keyDown(separator, { key: 'ArrowLeft' });
  expect(panel.style.width).toBe('384px');
  expect(localStorage.getItem('keeco.session.toolpanel-width')).toBe('384');
  fireEvent.keyDown(separator, { key: 'ArrowRight' });
  expect(panel.style.width).toBe('360px');
  fireEvent.keyDown(separator, { key: 'Home' });
  expect(panel.style.width).toBe('260px');

  Object.assign(separator, {
    setPointerCapture: vi.fn(),
    hasPointerCapture: () => true,
    releasePointerCapture: vi.fn()
  });
  vi.stubGlobal('PointerEvent', MouseEvent);
  fireEvent.pointerDown(separator, { button: 0, clientX: 800 });
  fireEvent.pointerMove(separator, { clientX: 650 });
  expect(panel.style.width).toBe('410px');
  fireEvent.pointerUp(separator);
  expect(localStorage.getItem('keeco.session.toolpanel-width')).toBe('410');
  fireEvent.dblClick(separator);
  expect(panel.style.width).toBe('260px');
  expect(localStorage.getItem('keeco.session.toolpanel-width')).toBeNull();
});

it('maps project deep links into the panel and keeps the conversation route', async () => {
  render(
    <ToolPanelProvider>
      <MemoryRouter initialEntries={['/session?project=project-a&tab=files']}>
        <ProjectSessionEntry>
          <div>会话页</div>
        </ProjectSessionEntry>
        <ToolPanel />
        <Address />
      </MemoryRouter>
    </ToolPanelProvider>
  );
  expect(await screen.findByText('未关联文件夹')).toBeTruthy();
  expect(screen.getByRole('status', { name: '地址' }).textContent).toBe(
    '/session?project=project-a&tab=files'
  );
  expect(screen.getByRole('tab', { name: '项目详情' }).getAttribute('aria-selected')).toBe('true');
});

it('keeps compose conversations and resource handoffs outside the panel', async () => {
  const compose = render(
    <ToolPanelProvider>
      <MemoryRouter initialEntries={['/session?project=project-a&compose=1']}>
        <ProjectSessionEntry>
          <div>会话页</div>
        </ProjectSessionEntry>
        <ToolPanel />
      </MemoryRouter>
    </ToolPanelProvider>
  );
  await waitFor(() => expect(compose.container.textContent).toContain('会话页'));
  expect(screen.queryByRole('separator', { name: '调整工具面板宽度' })).toBeNull();
  expect(screen.queryByRole('heading', { name: '个人产品' })).toBeNull();
});

it('hands legacy /projects deep links to the session window with their parameters', async () => {
  render(
    <ToolPanelProvider>
      <MemoryRouter initialEntries={['/projects?project=project-a&tab=memory']}>
        <ProjectsPage />
        <Address />
      </MemoryRouter>
    </ToolPanelProvider>
  );
  await waitFor(() =>
    expect(screen.getByRole('status', { name: '地址' }).textContent).toBe(
      '/session?project=project-a&tab=memory'
    )
  );
  expect(screen.queryByRole('heading', { name: '个人产品' })).toBeNull();
});
