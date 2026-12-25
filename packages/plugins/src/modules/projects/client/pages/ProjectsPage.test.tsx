import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { Activity } from 'react';
import { Link, MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ProjectView } from '@keeco/contracts';
import { PageErrorBoundary } from '@keeco/components/basic/PageErrorBoundary';
import { ApiError } from '@keeco/shared/api/errors';
import { MOBILE_FORM_QUERY } from '@keeco/shared/hooks/useMobileForm';
import { RouteReturnProvider } from '@keeco/shared/hooks/useRouteReturn';
import {
  MobileShellActionBar,
  MobileShellProvider,
  MobileShellTopBar
} from '@keeco/components/mobile/MobileShell';
import * as nativeTransport from '@keeco/shared/api/mobileNativeTransport';
import * as officeApi from '@keeco/plugins/documents/client/api/office';
import { renderWithApplicationUI } from '../../../../../../../src/client/app/test/applicationUI';
import { WorkspaceMainTabsProvider } from '@keeco/shared/pluginUI/workspaceMainTabs';
import ProjectsPage from './ProjectsPage';

const render = renderWithApplicationUI(['keeco.memory']);
const api = vi.hoisted(() => ({
  list: vi.fn(),
  get: vi.fn(),
  sessions: vi.fn(),
  memory: vi.fn(),
  materials: vi.fn(),
  agenda: vi.fn(),
  todos: vi.fn(),
  choose: vi.fn(),
  create: vi.fn(),
  createFolder: vi.fn()
}));
vi.mock('@keeco/shared/auth/useSignedIn', () => ({ useSignedIn: () => true }));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({
    status: 'authenticated',
    user: { id: 'owner', tenantId: 'local', accountId: 'account' }
  })
}));
vi.mock('@keeco/plugins/todos/client/HomeTodos', () => ({ useHomeTodos: api.todos }));
vi.mock('@keeco/plugins/agenda/client', () => ({ useMeetingAgendaProject: api.agenda }));
vi.mock('../projectApi', async (original) => ({
  ...(await original<typeof import('../projectApi')>()),
  listProjects: api.list,
  getProject: api.get,
  listProjectMaterials: api.materials,
  listProjectSessions: api.sessions,
  chooseProjectFolder: api.choose,
  createProject: api.create,
  createFolderProject: api.createFolder
}));
vi.mock('../api/projectMemory', () => ({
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
  api.agenda.mockReset();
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
  return (
    <output
      aria-label="地址"
      data-origin={location.state?.sessionReturnTo}
      data-memory-back={location.state?.fromMemoryCatalog}
    >
      {location.pathname + location.search}
    </output>
  );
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

it('discovers the project tab for the current account and preserves its deep link', async () => {
  api.agenda.mockImplementation((id, subject) =>
    id === 'project-0' && subject === 'account'
      ? {
          key: 'agenda',
          label: '日程',
          content: <section aria-label="插件日程">会议安排</section>
        }
      : undefined
  );
  mount('/projects?project=project-0&tab=agenda');
  await screen.findByRole('region', { name: '插件日程' });
  expect(screen.getByRole('tab', { name: '日程', selected: true })).toBeTruthy();
  fireEvent.click(screen.getByRole('tab', { name: '会话' }));
  expect(screen.queryByRole('region', { name: '插件日程' })).toBeNull();
  fireEvent.click(screen.getByRole('tab', { name: '日程' }));
  expect(screen.getByLabelText('地址').textContent).toBe('/projects?project=project-0&tab=agenda');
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

it('dates each project by both creation and last update on the desktop list', async () => {
  // The mobile banner and the project settings header keep 创建于 and 更新于;
  // the desktop card must not drop the creation date for the update alone.
  mount();
  await screen.findByRole('link', { name: '项目 0 的会话' });
  const card = screen.getByRole('link', { name: '项目 0 的会话' }).closest('li')!;
  const times = [...card.querySelectorAll('time')];
  expect(times.map((time) => time.getAttribute('datetime'))).toEqual(['2026-11-01', '2026-11-10']);
  expect(times[0]?.textContent).toBe('创建于 2026-11-01 08:00:00');
  expect(times[1]?.textContent).toBe('更新于 2026-11-10 08:00:00');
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

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const mobileProject = {
  ...projects[0]!,
  id: '01a12573-73a9-759e-8dfd-1510ea567fd4',
  sessionCount: 1
};
function mountMobile(entry = '/projects') {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === MOBILE_FORM_QUERY,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn()
  }));
  vi.spyOn(nativeTransport, 'hasMobileNativeCarrier').mockReturnValue(true);
  api.list.mockResolvedValue({ available: true, projects: [mobileProject, projects[11]] });
  api.get.mockResolvedValue({ project: mobileProject });
  api.todos.mockReturnValue({
    isSuccess: true,
    data: {
      pages: [
        {
          todos: [
            {
              id: 'todo-a',
              details: { projectId: mobileProject.id },
              completed: true,
              title: '本项目待办'
            },
            {
              id: 'todo-b',
              details: { projectId: 'other' },
              completed: false,
              title: '其他项目待办'
            },
            {
              id: 'todo-c',
              details: { projectId: mobileProject.id, status: 'cancelled' },
              completed: false,
              title: '已取消待办'
            }
          ]
        }
      ]
    }
  });
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <RouteReturnProvider>
        <MobileShellProvider>
          <MobileShellTopBar title="KeeCo" />
          <Link to={'/projects?project=' + mobileProject.id}>最近项目</Link>
          <ProjectsSurface />
          <MobileShellActionBar />
        </MobileShellProvider>
      </RouteReturnProvider>
      <Location />
    </MemoryRouter>
  );
}

it('returns from a project opened on the phone home page to the grouped sessions', async () => {
  mountMobile('/?homeView=grouped');
  fireEvent.click(screen.getByRole('link', { name: '最近项目' }));
  await screen.findByRole('heading', { name: '项目空间' });
  expect(screen.getByRole('link', { name: '全部项目' }).getAttribute('href')).toBe('/projects');
  api.materials.mockResolvedValue({ materials: [] });
  fireEvent.click(screen.getByRole('button', { name: '项目文件' }));
  fireEvent.click(await screen.findByRole('button', { name: '项目空间' }));
  await screen.findByRole('heading', { name: '项目空间' });
  fireEvent.click(screen.getByRole('button', { name: '返回首页' }));
  expect(screen.getByRole('status', { name: '地址' }).textContent).toBe('/?homeView=grouped');
});

it('returns to the filtered project list and offers a direct way home on the phone', async () => {
  mountMobile();
  const header = within(screen.getByRole('banner'));
  expect(screen.getByRole('button', { name: '新建项目' })).toBeTruthy();
  const rows = within(await screen.findByRole('list', { name: '全部项目' }));
  expect(rows.queryByText('项目 11')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '查看归档' }));
  expect(rows.getByText('项目 11')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '进行中' }));
  fireEvent.change(screen.getByRole('textbox', { name: '搜索项目' }), {
    target: { value: '项目 0' }
  });
  fireEvent.click(rows.getByRole('link', { name: /项目 0/ }));
  await header.findByRole('heading', { name: '项目空间' });
  expect(api.sessions).toHaveBeenCalledWith(mobileProject.id);
  expect(screen.getByRole('button', { name: '新会话' })).toBeTruthy();
  fireEvent.click(header.getByRole('button', { name: '全部项目' }));
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: '搜索项目' }).value).toBe('项目 0');
  fireEvent.click(header.getByRole('button', { name: '返回首页' }));
  expect(screen.getByRole('status', { name: '地址' }).textContent).toBe('/');
});

it('scopes mobile progress and todo links to the project, with the project as the conversation origin', async () => {
  const href = '/projects?project=' + mobileProject.id;
  mountMobile(href);
  await screen.findByRole('link', { name: /项目讨论/ });
  expect(screen.getByRole('progressbar').getAttribute('max')).toBe('1');
  fireEvent.click(screen.getByRole('button', { name: '待办' }));
  const todo = await screen.findByRole('link', { name: /本项目待办/ });
  expect(todo.getAttribute('href')).toBe('/?homeView=todos&todoId=todo-a');
  expect(screen.queryByText('其他项目待办')).toBeNull();
  expect(screen.queryByText('已取消待办')).toBeNull();
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape', keyCode: 27 });
  await waitFor(() => expect(screen.queryByText('本项目待办')).toBeNull());
  fireEvent.click(screen.getByRole('link', { name: /项目讨论/ }));
  expect(screen.getByRole('status', { name: '地址' }).dataset.origin).toBe(href);
});

it('opens the native memory panel from project actions and keeps the scoped document return path', async () => {
  const project = '/projects?q=report&status=active&project=' + mobileProject.id;
  mountMobile(project);
  fireEvent.click(await screen.findByRole('button', { name: '项目操作' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '记忆' }));
  await screen.findByRole('heading', { name: '项目约定' });
  const location = screen.getByRole('status', { name: '地址' });
  expect(location.textContent).toBe(project + '&tab=memory');
  expect(api.memory).toHaveBeenCalledWith(mobileProject.id, { signal: expect.any(AbortSignal) });
  expect(screen.queryByRole('button', { name: '编辑记忆' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '查看记忆' }));
  expect(location.textContent).toBe('/memory/personal?section=project&scope=' + mobileProject.id);
  expect(location.dataset.memoryBack).toBe('true');
});

it('opens a native sidebar memory deep link and returns to the same project after a denied read', async () => {
  api.memory.mockRejectedValueOnce(new ApiError(403, '记忆访问权限已失效'));
  const project = '/projects?project=' + mobileProject.id;
  mountMobile(project + '&tab=memory');
  expect(await screen.findByText('记忆访问权限已失效')).toBeTruthy();
  expect(screen.queryByRole('link', { name: /项目讨论/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '项目空间' }));
  expect(await screen.findByRole('link', { name: /项目讨论/ })).toBeTruthy();
  expect(screen.getByRole('status', { name: '地址' }).textContent).toBe(project + '&tab=sessions');
});

it('previews only active pinned references without offering workspace or mutation actions on the native host', async () => {
  const inspect = vi.spyOn(officeApi, 'invokeOffice').mockResolvedValue({
    documentId: 'doc-a',
    version: 4,
    digest: 'a'.repeat(64),
    result: { inspect: { text: '第四版正文' } }
  });
  api.materials.mockResolvedValue({
    materials: [
      {
        id: 'ref-a',
        documentId: 'doc-a',
        pinnedDigest: 'sha256:' + 'a'.repeat(64),
        title: '验收要求.md',
        source: 'revised',
        format: 'markdown',
        pinnedVersion: 4,
        lifecycle: 'active'
      },
      { id: 'ref-b', title: '已移除文档', lifecycle: 'removed' },
      {
        id: 'ref-c',
        title: '已删除文档',
        lifecycle: 'active',
        source: 'missing',
        format: 'markdown',
        pinnedVersion: 1
      }
    ]
  });
  mountMobile('/projects?project=' + mobileProject.id);
  fireEvent.click(await screen.findByRole('button', { name: '项目文件' }));
  expect(await screen.findByText('验收要求.md')).toBeTruthy();
  expect(api.materials).toHaveBeenCalledWith(mobileProject.id);
  expect(screen.getByText(/固定 v4 · 已有新版本/)).toBeTruthy();
  expect(screen.queryByText('已移除文档')).toBeNull();
  expect(screen.queryByText('移除引用')).toBeNull();
  expect(screen.queryByText('变更')).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: /已删除文档/ }).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: /验收要求.md/ }));
  expect(await screen.findByText('第四版正文')).toBeTruthy();
  expect(inspect).toHaveBeenCalledWith(
    'inspect',
    { documentId: 'doc-a', targetVersion: 4 },
    undefined,
    expect.any(AbortSignal)
  );
  fireEvent.click(screen.getByRole('button', { name: '返回文件列表' }));
  await waitFor(() => expect(screen.queryByText('第四版正文')).toBeNull());
  fireEvent.click(screen.getByRole('button', { name: '项目空间' }));
  fireEvent.click(screen.getByRole('button', { name: '新会话' }));
  const location = screen.getByRole('status', { name: '地址' });
  expect(location.textContent).toBe('/session?project=' + mobileProject.id + '&compose=1');
  expect(location.dataset.origin).toBe('/projects?project=' + mobileProject.id);
});

it('rechecks access when opening a reference from the mobile sheet and keeps the list on return', async () => {
  const inspect = vi.spyOn(officeApi, 'invokeOffice');
  api.materials.mockResolvedValue({
    materials: [
      {
        id: 'ref-a',
        title: '需求.md',
        lifecycle: 'active',
        source: 'current',
        format: 'markdown',
        pinnedVersion: 1
      }
    ]
  });
  mountMobile('/projects?project=' + mobileProject.id);
  fireEvent.click(await screen.findByRole('button', { name: '参考' }));
  const reference = await screen.findByRole('button', { name: /需求.md/ });
  api.materials.mockResolvedValue({ materials: [] });
  fireEvent.click(reference);
  expect(await screen.findByText('此项目参考已移除或不可访问。')).toBeTruthy();
  expect(inspect).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '返回文件列表' }));
  expect(await screen.findByRole('dialog', { name: '项目参考' })).toBeTruthy();
  expect(await screen.findByText('尚未添加项目参考')).toBeTruthy();
  expect(screen.queryByText('需求.md')).toBeNull();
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
