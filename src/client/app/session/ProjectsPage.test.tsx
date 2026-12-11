import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { Activity } from 'react';
import { Link, MemoryRouter, useLocation } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import type { ProjectView } from '@keeco/contracts';
import { PageErrorBoundary } from '@keeco/components/basic/PageErrorBoundary';
import { ApiError } from '@keeco/shared/api/errors';
import { renderWithApplicationUI } from '../test/applicationUI';
import { WorkspaceMainTabsProvider } from '../workspace/WorkspaceMainTabs';
import ProjectsPage from './ProjectsPage';

const render = renderWithApplicationUI(['keeco.memory']);
const api = vi.hoisted(() => ({
  list: vi.fn(),
  get: vi.fn(),
  sessions: vi.fn(),
  memory: vi.fn(),
  choose: vi.fn(),
  create: vi.fn(),
  createFolder: vi.fn()
}));
vi.mock('@keeco/shared/auth/useSignedIn', () => ({ useSignedIn: () => true }));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ status: 'authenticated', user: { id: 'owner', tenantId: 'local' } })
}));
vi.mock('@keeco/plugins/agenda/client', () => ({ useMeetingAgendaProject: () => undefined }));
vi.mock('@keeco/plugins/projects/client/projectApi', async (original) => ({
  ...(await original<typeof import('@keeco/plugins/projects/client/projectApi')>()),
  listProjects: api.list,
  getProject: api.get,
  listProjectSessions: api.sessions,
  chooseProjectFolder: api.choose,
  createProject: api.create,
  createFolderProject: api.createFolder
}));
vi.mock('@keeco/plugins/projects/client/api/projectMemory', () => ({
  projectMemoryApi: { read: api.memory }
}));

const projects: ProjectView[] = Array.from({ length: 12 }, (_, index) => ({
  id: `project-${index}`,
  name: `项目 ${index}`,
  description: '',
  lifecycle: index === 11 ? 'archived' : 'active',
  revision: 1,
  sessionCount: index,
  createdAt: '2026-11-01',
  updatedAt: `2026-11-${index + 10}`
}));
beforeEach(() => {
  vi.clearAllMocks();
  api.list.mockResolvedValue({ available: true, projects });
  api.get.mockImplementation(async (id) => ({
    project: projects.find((project) => project.id === id)
  }));
  api.sessions.mockResolvedValue({
    sessions: [
      {
        id: 'session-a',
        title: '项目讨论',
        lifecycle: 'open',
        revision: 1,
        updatedAt: '2026-11-22'
      }
    ]
  });
  api.memory.mockResolvedValue({
    memory: { text: '# 项目约定' },
    enabled: true,
    revision: 1,
    updatedAt: null
  });
});
function Location() {
  const location = useLocation();
  return <output aria-label="地址">{location.pathname + location.search}</output>;
}
function ProjectsSurface() {
  const { key, pathname } = useLocation();
  const active = pathname === '/projects';
  return (
    <div hidden={!active}>
      <Activity mode={active ? 'visible' : 'hidden'}>
        <PageErrorBoundary resetKey={key}>
          <ProjectsPage />
        </PageErrorBoundary>
      </Activity>
    </div>
  );
}
function mount(entry = '/projects') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Link to="/">主页</Link>
      <Link to={entry}>项目导航</Link>
      <ProjectsSurface />
      <Location />
    </MemoryRouter>
  );
}

it('keeps project controls during the first read and keeps rows on return until access is denied', async () => {
  let finishInitial!: () => void;
  const firstRead = new Promise<void>((resolve) => {
    finishInitial = resolve;
  });
  api.list.mockImplementationOnce(async () => {
    await firstRead;
    return { available: true, projects };
  });
  mount('/projects?status=active&q=项目+0');
  expect(screen.getByRole('heading', { name: '项目' })).toBeTruthy();
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: '搜索项目' }).value).toBe('项目 0');
  expect(screen.getByText('正在读取项目…')).toBeTruthy();

  await act(async () => finishInitial());
  const row = screen.getByRole('link', { name: '项目 0 的会话' });
  fireEvent.click(screen.getByRole('link', { name: '主页' }));
  let rejectRefresh!: (error: Error) => void;
  api.list.mockReturnValueOnce(
    new Promise((_, reject) => {
      rejectRefresh = reject;
    })
  );
  fireEvent.click(screen.getByRole('link', { name: '项目导航' }));
  await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
  expect(screen.getByRole('link', { name: '项目 0 的会话' })).toBe(row);
  expect(screen.getByRole('button', { name: '进行中', pressed: true })).toBeTruthy();

  rejectRefresh(new ApiError(403, '项目访问权限已失效'));
  expect((await screen.findByRole('alert')).textContent).toContain('项目访问权限已失效');
  expect(screen.queryByRole('link', { name: '项目 0 的会话' })).toBeNull();
});

it('keeps the project heading and tab bar visible while opening project memory', async () => {
  let finishRead!: () => void;
  const pending = new Promise<void>((resolve) => {
    finishRead = resolve;
  });
  api.memory.mockImplementationOnce(async () => {
    await pending;
    return { memory: { text: '# 项目约定' }, enabled: true, revision: 1, updatedAt: null };
  });
  mount('/projects?project=project-0&tab=sessions');
  await screen.findByRole('link', { name: /项目讨论/ });
  const tabs = screen.getByRole('tablist', { name: '项目详情' });
  const memory = screen.getByRole('tab', { name: '记忆' });
  fireEvent.click(memory);
  await waitFor(() => expect(api.memory).toHaveBeenCalledTimes(1));
  expect(screen.getByRole('tablist', { name: '项目详情' })).toBe(tabs);
  expect(screen.getByRole('tab', { name: '记忆', selected: true })).toBe(memory);
  expect(screen.getByRole('heading', { name: '项目 0' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '全部项目' })).toBeTruthy();

  finishRead();
  expect(await screen.findByRole('heading', { name: '项目约定' })).toBeTruthy();
});

it('lists every project including archived projects and uses its authoritative scope for memory', async () => {
  mount();
  await screen.findByRole('link', { name: '项目 11 的记忆' });
  expect(screen.getAllByRole('listitem')).toHaveLength(12);
  expect(api.sessions).not.toHaveBeenCalled();
  expect(api.memory).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('link', { name: '项目 11 的记忆' }));
  await screen.findByRole('heading', { name: '项目约定' });
  expect(api.memory).toHaveBeenCalledWith('project-11', { signal: expect.any(AbortSignal) });
  expect(screen.queryByRole('button', { name: '编辑记忆' })).toBeNull();
  expect(screen.queryByRole('button', { name: '新建会话' })).toBeNull();
  fireEvent.click(screen.getByRole('tab', { name: '会话' }));
  expect((screen.getByRole('button', { name: '新建会话' }) as HTMLButtonElement).disabled).toBe(
    true
  );
});

it('keeps search and status when visiting conversations and returning to the project list', async () => {
  mount();
  await screen.findByRole('link', { name: '项目 0 的会话' });
  fireEvent.click(screen.getByRole('button', { name: '进行中' }));
  fireEvent.change(screen.getByRole('textbox', { name: '搜索项目' }), {
    target: { value: '项目 0' }
  });
  expect(screen.getAllByRole('listitem')).toHaveLength(1);
  fireEvent.click(screen.getByRole('link', { name: '项目 0 的会话' }));
  expect((await screen.findByRole('link', { name: /项目讨论/ })).getAttribute('href')).toBe(
    '/session/session-a'
  );
  expect(api.sessions).toHaveBeenCalledWith('project-0');
  expect(api.memory).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '全部项目' }));
  expect((screen.getByRole('textbox', { name: '搜索项目' }) as HTMLInputElement).value).toBe(
    '项目 0'
  );
  expect(screen.getByRole('button', { name: '进行中' }).getAttribute('aria-pressed')).toBe('true');
});

it('returns to the filtered project list without retaining detail module parameters', async () => {
  mount(
    '/projects?q=项目+0&status=active&project=project-0&tab=memory&id=template-a&templateSearch=报告&templateFormat=docx'
  );
  await screen.findByRole('heading', { name: '项目约定' });
  fireEvent.click(screen.getByRole('button', { name: '全部项目' }));
  expect(screen.getByRole('status', { name: '地址' }).textContent).toBe(
    '/projects?q=%E9%A1%B9%E7%9B%AE+0&status=active'
  );
  expect(screen.getAllByRole('listitem')).toHaveLength(1);
});

it('offers retry after a catalog failure without showing a false empty state', async () => {
  api.list.mockRejectedValueOnce(new Error('项目读取失败'));
  mount();
  await screen.findByRole('alert');
  expect(screen.queryByText('暂无项目')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await screen.findByRole('link', { name: '项目 0 的会话' });
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
});

it('lands a plain new project in its conversation composer without a files intent', async () => {
  api.create.mockResolvedValue({ project: { id: 'plain-project', name: '纯分组' } });
  mount('/projects');
  fireEvent.click(await screen.findByRole('button', { name: '新建项目' }));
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

it('lands a folder-bound new project in its conversation with the files intent', async () => {
  api.list.mockResolvedValue({
    available: true,
    localFoldersAvailable: true,
    projects
  });
  api.choose.mockResolvedValue({
    selection: { token: 'host-selection', path: '/code/project', name: 'project' }
  });
  api.createFolder.mockResolvedValue({
    project: { id: 'server-project', name: 'project', localFolder: { path: '/code/project' } }
  });
  mount('/projects');
  fireEvent.click(await screen.findByRole('button', { name: '新建项目' }));
  fireEvent.click(await screen.findByRole('button', { name: '添加文件夹' }));
  await screen.findByText('/code/project');
  fireEvent.click(screen.getByRole('button', { name: '创建项目' }));
  await waitFor(() =>
    expect(screen.getByRole('status', { name: '地址' }).textContent).toBe(
      '/session?project=server-project&compose=1&files=1'
    )
  );
});

it('hands a legacy deep link to the session window when the dock panel host owns the page', async () => {
  render(
    <MemoryRouter initialEntries={['/projects?project=project-0&tab=memory']}>
      <WorkspaceMainTabsProvider>
        <ProjectsPage />
        <Location />
      </WorkspaceMainTabsProvider>
    </MemoryRouter>
  );
  await waitFor(() =>
    expect(screen.getByRole('status', { name: '地址' }).textContent).toBe(
      '/session?project=project-0&tab=memory'
    )
  );
  expect(screen.queryByRole('heading', { name: '项目' })).toBeNull();
});
