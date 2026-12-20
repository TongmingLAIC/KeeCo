import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ProjectNavigation } from './ProjectNavigation';
import { SessionActivityProvider, type ActiveSessionActivity } from './SessionActivityIndicator';

const projectApiMock = vi.hoisted(() => ({
  listProjects: vi.fn(),
  chooseProjectFolder: vi.fn(),
  createProject: vi.fn(),
  createFolderProject: vi.fn(),
  resolveDefaultWorkspace: vi.fn(),
  announceProjectsChanged: vi.fn()
}));
const readPageMock = vi.hoisted(() => ({ readProjectSessionPage: vi.fn() }));
const listSessions = vi.hoisted(() => vi.fn());
vi.mock('./sessionApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./sessionApi')>()),
  listSessions
}));
vi.mock('@keeco/plugins/projects/client/projectApi', () => ({
  listProjects: projectApiMock.listProjects,
  projectManagementHref: (id: string) => '/projects?project=' + id,
  projectHref: (id: string) => `/session?project=${id}`,
  chooseProjectFolder: projectApiMock.chooseProjectFolder,
  createProject: projectApiMock.createProject,
  createFolderProject: projectApiMock.createFolderProject,
  resolveDefaultWorkspace: projectApiMock.resolveDefaultWorkspace,
  announceProjectsChanged: projectApiMock.announceProjectsChanged
}));
vi.mock('./projectSessionQueries', () => ({
  readProjectSessionPage: readPageMock.readProjectSessionPage,
  ProjectSessionReadError: class extends Error {
    constructor(
      readonly code: string,
      message: string
    ) {
      super(message);
    }
  }
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ status: 'authenticated', user: { id: 'test', tenantId: 'test' } })
}));
vi.mock('../../shared/hooks/useCompactViewport', () => ({ useCompactViewport: () => false }));

/** This jsdom harness exposes no localStorage global; preferences read through a stub. */
const storage = new Map<string, string>();
beforeEach(() => {
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
    clear: () => storage.clear()
  });
});
afterEach(() => {
  cleanup();
  storage.clear();
  vi.unstubAllGlobals();
  projectApiMock.listProjects.mockReset();
  projectApiMock.chooseProjectFolder.mockReset();
  projectApiMock.createProject.mockReset();
  projectApiMock.createFolderProject.mockReset();
  projectApiMock.resolveDefaultWorkspace.mockReset();
  projectApiMock.announceProjectsChanged.mockReset();
  readPageMock.readProjectSessionPage.mockReset();
  listSessions.mockReset();
});

const project = {
  id: 'proj-1',
  name: '示例项目',
  description: '',
  lifecycle: 'active' as const,
  revision: 1,
  sessionCount: 6,
  createdAt: '2026-11-01',
  updatedAt: '2026-11-01'
};

function entry(id: string, title: string) {
  return {
    id,
    projectId: 'proj-1',
    title,
    lifecycle: 'open',
    revision: 1,
    updatedAt: '2026-11-01'
  };
}

function page(sessions: unknown[], nextCursor?: string) {
  return { ok: true as const, sessions, nextCursor };
}

function mount(reload: number) {
  return render(
    <MemoryRouter>
      <ProjectNavigation onOpen={() => {}} reload={reload} />
    </MemoryRouter>
  );
}

function LocationProbe() {
  const { pathname, search } = useLocation();
  return (
    <output role="status" aria-label="地址">
      {pathname + search}
    </output>
  );
}

it('shows one loading notice for expanded projects until the visible reads finish', async () => {
  const otherProject = { ...project, id: 'proj-2', name: '另一项目' };
  storage.set(
    'keeco.project.navigation.test:test',
    JSON.stringify({ expanded: [project.id, otherProject.id] })
  );
  projectApiMock.listProjects.mockResolvedValue({
    available: true,
    projects: [project, otherProject]
  });
  let resolveFirst!: (result: ReturnType<typeof page>) => void;
  let resolveSecond!: (result: ReturnType<typeof page>) => void;
  const first = new Promise<ReturnType<typeof page>>((resolve) => (resolveFirst = resolve));
  const second = new Promise<ReturnType<typeof page>>((resolve) => (resolveSecond = resolve));
  readPageMock.readProjectSessionPage.mockImplementation(({ projectIds }) =>
    projectIds.includes(project.id) ? first : second
  );
  mount(0);

  await screen.findByRole('button', { name: otherProject.name });
  expect(readPageMock.readProjectSessionPage).toHaveBeenCalledTimes(2);
  expect(screen.getAllByRole('status').map((status) => status.textContent)).toEqual(['读取中…']);

  await act(async () => resolveFirst(page([entry('s1', '会话一')])));
  expect(screen.getByRole('link', { name: '会话一' })).toBeTruthy();
  expect(screen.getByRole('status').textContent).toBe('读取中…');

  fireEvent.click(screen.getByRole('button', { name: '另一项目' }));
  expect(screen.queryByRole('status')).toBeNull();
  await act(async () => resolveSecond(page([])));
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getByRole('link', { name: '会话一' })).toBeTruthy();
});

it('keeps the first manual expansion loading notice inside its project row', async () => {
  const otherProject = { ...project, id: 'proj-2', name: '另一项目' };
  storage.set(
    'keeco.project.navigation.test:test',
    JSON.stringify({ collapsed: [project.id], expanded: [otherProject.id] })
  );
  projectApiMock.listProjects.mockResolvedValue({
    available: true,
    projects: [project, otherProject]
  });
  let release!: (result: ReturnType<typeof page>) => void;
  readPageMock.readProjectSessionPage
    .mockResolvedValueOnce(
      page([{ ...entry('other', '另一项目的会话'), projectId: otherProject.id }])
    )
    .mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
  mount(0);

  const otherSession = await screen.findByRole('link', { name: '另一项目的会话' });
  expect(screen.queryByRole('status')).toBeNull();
  const toggle = screen.getByRole('button', { name: '示例项目' });
  const row = toggle.closest<HTMLElement>('.sess-project-tree-row')!;
  fireEvent.click(toggle);

  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(within(row).getByRole('status').textContent).toBe('读取会话…');
  expect(screen.getAllByRole('status')).toHaveLength(1);
  expect(screen.getByRole('link', { name: '另一项目的会话' })).toBe(otherSession);

  await act(async () => release(page([entry('s1', '会话一')])));
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getByRole('link', { name: '会话一' })).toBeTruthy();
});

it('uses distinct project icons for expanded and collapsed rows', async () => {
  projectApiMock.listProjects.mockResolvedValue({ available: true, projects: [project] });
  readPageMock.readProjectSessionPage.mockResolvedValue(page([entry('s1', '会话一')]));
  storage.set('keeco.project.navigation.test:test', JSON.stringify({}));
  mount(0);

  const projectButton = await screen.findByRole('button', { name: '示例项目' });
  expect(projectButton.className).toContain('ant-btn-text');
  const projectSymbol = () => projectButton.querySelector('svg.keeco-project-icon');
  // Inactive projects start closed; opening one loads and shows its sessions.
  expect(projectButton.getAttribute('aria-expanded')).toBe('false');
  expect(projectSymbol()?.getAttribute('data-state')).toBe('collapsed');

  fireEvent.click(projectButton);
  expect(await screen.findByText('会话一')).toBeTruthy();
  expect(projectButton.getAttribute('aria-expanded')).toBe('true');
  expect(projectSymbol()?.getAttribute('data-state')).toBe('expanded');

  fireEvent.click(projectButton);
  expect(projectButton.getAttribute('aria-expanded')).toBe('false');
  expect(projectSymbol()?.getAttribute('data-state')).toBe('collapsed');
});

it('expands only the active project by default and keeps a manual opening persisted', async () => {
  storage.clear();
  const otherProject = { ...project, id: 'proj-2', name: '另一项目' };
  projectApiMock.listProjects.mockResolvedValue({
    available: true,
    projects: [project, otherProject]
  });
  readPageMock.readProjectSessionPage.mockResolvedValue(page([entry('s1', '会话一')]));
  const view = mount(0);

  // Neither project is on the active route: both rows rest closed, no eager reads.
  await screen.findByRole('button', { name: '另一项目' });
  expect(readPageMock.readProjectSessionPage).not.toHaveBeenCalled();
  expect(
    screen
      .getByRole('button', { name: '示例项目' })
      .getAttribute('aria-expanded')
  ).toBe('false');

  fireEvent.click(screen.getByRole('button', { name: '示例项目' }));
  expect(await screen.findByText('会话一')).toBeTruthy();
  expect(JSON.parse(storage.get('keeco.project.navigation.test:test')!).expanded).toEqual([
    project.id
  ]);

  // The user-opened project stays open on the next mount.
  view.unmount();
  mount(0);
  expect(await screen.findByText('会话一')).toBeTruthy();
});

it('shows live activity on a collapsed project and returns it to session rows on expansion', async () => {
  const related = { ...project, id: 'proj-2', navigationGroupId: project.id };
  const running = entry('running', '运行中的会话');
  const waiting = { ...entry('waiting', '等待确认的会话'), projectId: related.id };
  storage.set('keeco.project.navigation.test:test', JSON.stringify({ collapsed: [project.id] }));
  projectApiMock.listProjects.mockResolvedValue({ available: true, projects: [project, related] });
  readPageMock.readProjectSessionPage.mockResolvedValue(page([running, waiting]));
  listSessions
    .mockResolvedValueOnce({
      sessions: [{ ...running, liveRun: { status: 'running' } }],
      nextCursor: 'more'
    })
    .mockResolvedValueOnce({ sessions: [{ ...waiting, liveRun: { status: 'waiting' } }] });
  const tree = (active: ActiveSessionActivity | null = null) => (
    <MemoryRouter>
      <SessionActivityProvider active={active} enabled>
        <ProjectNavigation onOpen={() => {}} />
      </SessionActivityProvider>
    </MemoryRouter>
  );
  const view = render(tree());

  const toggle = await screen.findByRole('button', { name: project.name, description: '等你确认' });
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(within(toggle).getByRole('img', { name: '等你确认' })).toBeTruthy();
  expect(readPageMock.readProjectSessionPage).not.toHaveBeenCalled();

  fireEvent.click(toggle);
  const runningLink = await screen.findByRole('link', { name: /运行中的会话/ });
  expect(within(runningLink).getByRole('img', { name: '进行中' })).toBeTruthy();
  expect(within(toggle).queryByRole('img', { name: '等你确认' })).toBeNull();

  fireEvent.click(toggle);
  view.rerender(tree({ id: waiting.id, projectId: related.id, activity: null }));
  expect(screen.getByRole('button', { name: project.name, description: '进行中' })).toBe(toggle);
  // Folding keeps children mounted only for the collapse ease (inert, clipped);
  // the rows leave the tree once the transition settles.
  await waitFor(() => expect(screen.queryByRole('link', { name: /运行中的会话/ })).toBeNull());

  listSessions.mockResolvedValue({
    sessions: [
      { ...running, projectId: null, liveRun: { status: 'running' } },
      { ...waiting, liveRun: { status: 'waiting' } }
    ]
  });
  await act(async () => fireEvent(document, new Event('visibilitychange')));
  expect(toggle.hasAttribute('aria-describedby')).toBe(false);
  expect(within(toggle).queryByRole('img', { name: '进行中' })).toBeNull();
});

it('keeps the full preview name and distinguishes the project mark from the folder path', async () => {
  const name = '用于确认长项目名称可以在右侧项目预览中完整查看的示例项目';
  const projectPath = '/workspace/example';
  projectApiMock.listProjects.mockResolvedValue({
    available: true,
    projects: [{ ...project, name, externalAgent: { provider: 'codex', projectPath } }]
  });
  readPageMock.readProjectSessionPage.mockResolvedValue(page([]));
  mount(0);

  fireEvent.mouseEnter(await screen.findByRole('button', { name }));
  const source = await screen.findByRole('group', { name: '来源：Codex' });
  const heading = source.closest<HTMLElement>('.sess-project-preview-heading')!;
  expect(within(heading).getByTitle(name).textContent).toBe(name);
  expect(heading.querySelector('svg.keeco-project-icon')).toBeTruthy();
  expect(within(heading).getByTitle('Codex')).toBeTruthy();
  expect(screen.queryByText('Codex')).toBeNull();
  expect(
    screen.getByText(projectPath).parentElement?.querySelector('svg.lucide-folder')
  ).toBeTruthy();
});

it('keeps loaded project sessions and their pagination button steady across reloads', async () => {
  projectApiMock.listProjects.mockResolvedValue({
    available: true,
    projects: [project],
    localFoldersAvailable: false
  });
  let release!: () => void;
  storage.set('keeco.project.navigation.test:test', JSON.stringify({ expanded: [project.id] }));
  readPageMock.readProjectSessionPage
    .mockResolvedValueOnce(
      page(
        [
          entry('s1', '会话一'),
          entry('s2', '会话二'),
          entry('s3', '会话三'),
          entry('s4', '会话四'),
          entry('s5', '会话五'),
          entry('s6', '会话六')
        ],
        'cursor-1'
      )
    )
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve(
              page([
                entry('s2', '会话二'),
                entry('s3', '会话三'),
                entry('s4', '会话四'),
                entry('s5', '会话五'),
                entry('s6', '会话六'),
                entry('s7', '会话七')
              ])
            );
        })
    );
  const view = mount(0);
  expect(await screen.findByText('会话五')).toBeTruthy();
  expect(screen.getByText('显示更多会话')).toBeTruthy();

  view.rerender(
    <MemoryRouter>
      <ProjectNavigation onOpen={() => {}} reload={1} />
    </MemoryRouter>
  );
  // The refetch is still in flight: the rendered sessions and the pagination
  // button must hold steady instead of flipping to "正在读取会话…".
  expect(screen.getByText('会话五')).toBeTruthy();
  expect(screen.getByText('显示更多会话')).toBeTruthy();
  expect(screen.queryByText('正在读取会话…')).toBeNull();
  expect(screen.queryByText('读取会话…')).toBeNull();
  expect(readPageMock.readProjectSessionPage).toHaveBeenCalledTimes(2);

  release();
  // The refetched page swaps in behind the same limit window: 会话六 becomes
  // visible without any loading row having flashed in between.
  expect(await screen.findByText('会话六')).toBeTruthy();
  expect(screen.getByText('显示更多会话')).toBeTruthy();
});

it('shows a newly opened scheduled conversation in its already loaded project', async () => {
  projectApiMock.listProjects.mockResolvedValue({ available: true, projects: [project] });
  storage.set('keeco.project.navigation.test:test', JSON.stringify({ expanded: [project.id] }));
  const previous = entry('intro', '创建简报');
  readPageMock.readProjectSessionPage
    .mockResolvedValueOnce(page([previous]))
    .mockResolvedValueOnce(
      page([{ ...entry('scheduled', '工程日报'), scheduledTask: true }, previous])
    );
  const view = mount(0);
  expect(await screen.findByText('创建简报')).toBeTruthy();
  view.rerender(
    <MemoryRouter>
      <ProjectNavigation
        activeProjectId={project.id}
        activeId="scheduled"
        onOpen={() => {}}
        reload={0}
      />
    </MemoryRouter>
  );
  expect((await screen.findByRole('link', { name: '工程日报' })).getAttribute('aria-current')).toBe(
    'page'
  );
  expect(readPageMock.readProjectSessionPage).toHaveBeenCalledTimes(2);
});

it('moves a plain new project from the sidebar straight into its conversation composer', async () => {
  projectApiMock.listProjects.mockResolvedValue({ available: true, projects: [project] });
  projectApiMock.createProject.mockResolvedValue({
    project: { id: 'plain-project', name: '纯分组' }
  });
  readPageMock.readProjectSessionPage.mockResolvedValue(page([]));
  render(
    <MemoryRouter>
      <ProjectNavigation onOpen={() => {}} />
      <LocationProbe />
    </MemoryRouter>
  );
  await screen.findByText('示例项目');
  fireEvent.click(screen.getByRole('button', { name: '新建项目' }));
  fireEvent.change(await screen.findByRole('textbox', { name: '项目名称' }), {
    target: { value: '纯分组' }
  });
  fireEvent.click(screen.getByRole('button', { name: '创建项目' }));
  await waitFor(() =>
    expect(screen.getByRole('status', { name: '地址' }).textContent).toBe(
      '/session?project=plain-project&compose=1'
    )
  );
});

it('lands a folder-bound sidebar creation in the conversation with the files intent', async () => {
  projectApiMock.listProjects.mockResolvedValue({
    available: true,
    localFoldersAvailable: true,
    projects: [project]
  });
  projectApiMock.chooseProjectFolder.mockResolvedValue({
    selection: { token: 'host-selection', path: '/code/project', name: 'project' }
  });
  projectApiMock.resolveDefaultWorkspace.mockResolvedValue({
    root: 'D:\\KeeCoWorkspaces',
    source: 'd-drive',
    folderName: 'project'
  });
  projectApiMock.createFolderProject.mockResolvedValue({
    project: { id: 'server-project', name: 'project', localFolder: { path: '/code/project' } }
  });
  readPageMock.readProjectSessionPage.mockResolvedValue(page([]));
  render(
    <MemoryRouter>
      <ProjectNavigation onOpen={() => {}} />
      <LocationProbe />
    </MemoryRouter>
  );
  await screen.findByText('示例项目');
  fireEvent.click(screen.getByRole('button', { name: '新建项目' }));
  fireEvent.click(await screen.findByRole('button', { name: '添加文件夹' }));
  await screen.findByText('/code/project');
  fireEvent.click(screen.getByRole('button', { name: '创建项目' }));
  await waitFor(() =>
    expect(screen.getByRole('status', { name: '地址' }).textContent).toBe(
      '/session?project=server-project&compose=1&files=1'
    )
  );
});
