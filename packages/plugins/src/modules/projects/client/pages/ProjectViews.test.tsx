import { SessionDirectoryProvider } from '../../../../../../../src/client/app/plugins/SessionDirectoryProvider';
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within
} from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import type { ProjectView } from '@keeco/contracts';
import { ApiError } from '@keeco/shared/api';
const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  get: vi.fn(),
  sessions: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  assign: vi.fn(),
  detail: vi.fn(),
  materials: vi.fn(),
  addMaterial: vi.fn(),
  removeMaterial: vi.fn(),
  documentFiles: vi.fn(),
  filesList: vi.fn(),
  fileRead: vi.fn(),
  workspace: vi.fn(),
  workspaceDiff: vi.fn(),
  workspaceLog: vi.fn(),
  send: vi.fn(),
  navigate: vi.fn(),
  deletePreview: vi.fn(),
  remove: vi.fn(),
  location: { search: '?project=project-a' }
}));
vi.mock('../api/projectMemory', () => ({
  projectMemoryApi: {
    read: vi
      .fn()
      .mockResolvedValue({ memory: { text: '' }, revision: 0, enabled: true, updatedAt: null })
  }
}));
vi.mock('../session/projectSessionQueries', async (original) => ({
  ...(await original<typeof import('../session/projectSessionQueries')>()),
  readProjectSessionPage: async (query: { projectIds: string[] }) => {
    const result = await mocks.sessions();
    return {
      ok: true,
      ...result,
      sessions: result.sessions.map((session: object) => ({
        ...session,
        projectId: query.projectIds[0]
      }))
    };
  }
}));
vi.mock('../projectApi', async (original) => ({
  ...(await original<typeof import('../projectApi')>()),
  listProjects: mocks.list,
  getProject: mocks.get,
  listProjectSessions: mocks.sessions,
  createProject: mocks.create,
  updateProject: mocks.update,
  assignSessionProject: mocks.assign,
  listProjectMaterials: mocks.materials,
  addProjectMaterial: mocks.addMaterial,
  removeProjectMaterial: mocks.removeMaterial,
  listDocumentFiles: mocks.documentFiles,
  listProjectFiles: mocks.filesList,
  readProjectFile: mocks.fileRead,
  getProjectWorkspace: mocks.workspace,
  getProjectWorkspaceDiff: mocks.workspaceDiff,
  getProjectWorkspaceLog: mocks.workspaceLog,
  getProjectDeletePreview: mocks.deletePreview,
  deleteProject: mocks.remove
}));
vi.mock('react-router-dom', async (original) => ({
  ...(await original<typeof import('react-router-dom')>()),
  useLocation: () => mocks.location,
  useNavigate: () => mocks.navigate
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { id: 'owner', tenantId: 'personal' } })
}));
vi.mock('../../../../../../../src/client/app/session/sessionApi', () => ({
  getSessionDetail: mocks.detail,
  getSessionItems: vi.fn(),
  getSessionForkOrigin: vi.fn(),
  streamSessionEvents: vi.fn(),
  archiveSession: vi.fn(),
  renameSession: vi.fn(),
  sessionControl: vi.fn()
}));
vi.mock('../../../../../../../src/client/app/session/submission', () => ({
  sendSessionInput: mocks.send,
  presentSessionSubmissionError: () => '发送失败',
  AcceptedSessionSubmissionError: class extends Error {}
}));
import {
  ProjectFiles,
  ProjectDetails,
  ProjectWorkspacePanel,
  ProjectAssignment
} from './ProjectViews';
import { ProjectNavigation as View } from '../navigation/ProjectNavigation';
import { withNavigationHost } from '../../../../../../../src/client/app/plugins/SessionNavigationHost';
const ProjectNavigation = withNavigationHost(View);
import { useSessionView } from '../../../../../../../src/client/app/session/useSessionView';
import {
  saveSessionDraft,
  loadSessionDraft
} from '../../../../../../../src/client/app/session/sessionDraft';
import { ProjectActionsMenu } from '../session/ProjectActionsMenu';
import { ConfigProvider } from '@keeco/components/basic';
import { MobileShellProvider, MobileShellTopBar } from '@keeco/components/mobile/MobileShell';
const project: ProjectView = {
  id: 'project-a',
  name: '个人产品',
  description: '调研和实现',
  lifecycle: 'active',
  revision: 1,
  sessionCount: 0,
  createdAt: '2026-10-09T00:00:00Z',
  updatedAt: '2026-10-09T00:00:00Z'
};

it('shows the project name once in the mobile header with its return and action controls', async () => {
  const { container } = render(
    <MemoryRouter>
      <MobileShellProvider>
        <MobileShellTopBar title="项目" />
        <ProjectDetails projectId={project.id} backHref="/projects?status=active" />
      </MobileShellProvider>
    </MemoryRouter>
  );
  const header = within(container.querySelector<HTMLElement>('.keeco-mobile-top-bar')!);
  expect(await header.findByRole('heading', { name: project.name })).toBeTruthy();
  expect(screen.getAllByRole('heading', { name: project.name })).toHaveLength(1);
  expect(header.getByRole('button', { name: '项目操作' })).toBeTruthy();
  fireEvent.click(header.getByRole('button', { name: '全部项目' }));
  expect(mocks.navigate).toHaveBeenCalledWith('/projects?status=active');
});
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  mocks.location.search = '?project=project-a';
  mocks.list.mockResolvedValue({ available: true, projects: [project] });
  mocks.get.mockResolvedValue({ project });
  mocks.sessions.mockResolvedValue({ sessions: [] });
  mocks.materials.mockResolvedValue({ materials: [] });
  mocks.addMaterial.mockResolvedValue({ updated: true });
  mocks.removeMaterial.mockResolvedValue({ updated: true });
  mocks.documentFiles.mockResolvedValue({
    data: [
      {
        id: 'document-b',
        name: '需求说明.md',
        kind: 'document' as const,
        mediaType: 'text/markdown',
        sizeBytes: 128,
        version: 3,
        updatedAt: '2026-10-09T00:00:00Z'
      }
    ]
  });
  mocks.create.mockResolvedValue({ project });
  mocks.update.mockImplementation(async (_p, changes) => ({
    project: { ...project, ...changes, revision: 2 }
  }));
  mocks.filesList.mockResolvedValue({ prefix: '', entries: [], truncated: false });
  mocks.fileRead.mockResolvedValue({
    file: {
      path: 'README.md',
      version: 1,
      digest: 'sha256:0',
      sizeBytes: 12,
      updatedAt: '2026-10-09T00:00:00Z',
      lifecycle: 'alive'
    },
    formatClass: 'text',
    offset: 0,
    text: '',
    totalCharacters: 0,
    nextOffset: null
  });
  mocks.workspace.mockResolvedValue({
    state: null,
    status: { branch: null, dirtyFiles: 0, entries: [], entriesTruncated: false, exitCode: null }
  });
  mocks.workspaceDiff.mockResolvedValue({
    exitCode: 0,
    patch: '',
    truncated: false,
    totalBytes: 0
  });
  mocks.workspaceLog.mockResolvedValue({ exitCode: 0, entries: [] });
  mocks.send.mockResolvedValue({ sessionId: 'accepted-session', disposition: 'scheduled' });
});
it('creates through the backend and navigates using the returned authoritative ID', async () => {
  render(
    <MemoryRouter>
      <ProjectNavigation onOpen={() => {}} />
    </MemoryRouter>
  );
  fireEvent.click(await screen.findByRole('button', { name: '新建项目' }));
  fireEvent.change(screen.getByLabelText('项目名称'), { target: { value: '个人产品' } });
  fireEvent.click(screen.getByRole('button', { name: '创建项目' }));
  await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/projects?project=project-a'));
  expect(mocks.create).toHaveBeenCalledOnce();
  expect(mocks.create.mock.calls[0]![0]).toMatchObject({
    name: '个人产品',
    commandKey: expect.any(String)
  });
  expect(mocks.create.mock.calls[0]![0]).not.toHaveProperty('id');
});
it('reports archive/restore availability and rejects silent success on a stale update', async () => {
  mocks.location.search = '?project=project-a&tab=settings';
  const availability = vi.fn();
  render(
    <MemoryRouter>
      <ProjectDetails projectId={project.id} onAvailability={availability} />
    </MemoryRouter>
  );
  const archive = await screen.findByRole('button', { name: '归档' });
  expect(archive.classList.contains('ant-btn-variant-outlined')).toBe(true);
  expect(
    screen.getByRole('button', { name: '编辑' }).classList.contains('ant-btn-variant-outlined')
  ).toBe(true);
  mocks.get.mockResolvedValue({ project: { ...project, lifecycle: 'archived', revision: 2 } });
  fireEvent.click(archive);
  expect(mocks.update).not.toHaveBeenCalled();
  const confirm = await screen.findByRole('button', { name: '确认' });
  expect(confirm.classList.contains('ant-btn-variant-solid')).toBe(true);
  fireEvent.click(confirm);
  await screen.findByText('项目已归档，历史会话仍然保留。恢复后可以继续工作。');
  expect(availability).toHaveBeenLastCalledWith(false);
  mocks.update.mockRejectedValueOnce(new Error('项目已变化，请刷新后重试。'));
  fireEvent.click(screen.getByRole('button', { name: '恢复' }));
  await screen.findAllByText('项目已变化，请刷新后重试。');
  expect(availability).toHaveBeenLastCalledWith(false);
});
it('requires confirmation in the project menu and leaves the project intact on cancel', async () => {
  render(
    <ConfigProvider theme={{ token: { motion: false } }}>
      <MemoryRouter>
        <ProjectActionsMenu
          project={project}
          pinned={false}
          onPin={() => {}}
          beforeNavigate={() => true}
          onOpen={() => {}}
        >
          {(trigger) => <div>{trigger}</div>}
        </ProjectActionsMenu>
      </MemoryRouter>
    </ConfigProvider>
  );
  const openArchive = async () => {
    fireEvent.click(screen.getByRole('button', { name: '个人产品 的更多操作' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '归档项目' }));
  };
  await openArchive();
  expect(mocks.update).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(mocks.update).not.toHaveBeenCalled();
  await openArchive();
  fireEvent.click(await screen.findByRole('button', { name: '归档项目' }));
  await waitFor(() =>
    expect(mocks.update).toHaveBeenCalledWith(project, { lifecycle: 'archived' })
  );
});
it('adds and removes pinned materials and surfaces revised sources honestly', async () => {
  const material = {
    id: 'material-1',
    projectId: project.id,
    kind: 'document' as const,
    documentId: 'document-b',
    title: '需求说明.md',
    format: 'markdown',
    pinnedVersion: 3,
    pinnedDigest: 'sha256:' + '0'.repeat(64),
    lifecycle: 'active' as const,
    source: 'current' as const,
    currentVersion: 3,
    addedAt: '2026-10-09T00:00:00Z',
    removedAt: null
  };
  mocks.materials.mockResolvedValue({ materials: [material] });
  render(
    <MemoryRouter>
      <SessionDirectoryProvider>
        <ProjectDetails projectId={project.id} onAvailability={() => {}} />
      </SessionDirectoryProvider>
    </MemoryRouter>
  );
  fireEvent.click(await screen.findByRole('tab', { name: '文件' }));
  fireEvent.click(await screen.findByRole('button', { name: '文件操作' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '管理项目参考' }));
  expect(
    await within(screen.getByRole('dialog', { name: '管理项目参考' })).findByText('需求说明.md')
  ).toBeTruthy();
  expect(screen.getByText(/markdown · 固定 v3 · 当前版本/)).toBeTruthy();
  // The pinned time is separate durable state; a reviewer needs to see when the
  // reference was added, not only which version it pins.
  expect(screen.getByText('加入于 2026/10/9')).toBeTruthy();
  // A revised source keeps the pinned version and says so — no silent swap.
  mocks.materials.mockResolvedValue({
    materials: [{ ...material, source: 'revised', currentVersion: 4 }]
  });
  fireEvent.click(screen.getByRole('button', { name: '移除引用' }));
  expect(mocks.removeMaterial).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: /确\s*认/ }));
  await waitFor(() => expect(mocks.removeMaterial).toHaveBeenCalledWith(project.id, 'material-1'));
  await screen.findByText(/markdown · 固定 v3 · 已有新版本/);
  // "revised" alone does not say what the newer version is; the host returns
  // currentVersion, so the label must name it instead of leaving the reader to
  // hunt for the head revision elsewhere.
  expect(screen.getByText(/已有新版本 v4/)).toBeTruthy();
  // Adding opens the real file workspace picker and pins the chosen document.
  mocks.materials.mockResolvedValue({ materials: [] });
  fireEvent.click(screen.getByRole('button', { name: '引用文档' }));
  const option = await within(screen.getByRole('dialog', { name: '添加项目参考' })).findByRole(
    'button',
    { name: /需求说明\.md/ }
  );
  fireEvent.click(option);
  expect(mocks.addMaterial).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '选用此版本' }));
  await waitFor(() => expect(mocks.addMaterial).toHaveBeenCalledOnce());
  expect(mocks.addMaterial.mock.calls[0]![0]).toBe(project.id);
  expect(mocks.addMaterial.mock.calls[0]![1]).toBe('document-b');
  expect(mocks.addMaterial.mock.calls[0]![2]).toEqual(expect.any(String));
});
it('disables moving a running session and removes an idle session with the latest revision', async () => {
  mocks.detail.mockResolvedValue({ session: { projectId: project.id, revision: 9 } });
  const changed = vi.fn();
  const { rerender } = render(
    <MemoryRouter>
      <SessionDirectoryProvider>
        <ProjectAssignment
          sessionId="session"
          projectId={project.id}
          revision={3}
          disabled
          onChanged={changed}
        />
      </SessionDirectoryProvider>
    </MemoryRouter>
  );
  const select = await screen.findByRole('button', { name: '移动会话' });
  expect((select as HTMLButtonElement).disabled).toBe(true);
  rerender(
    <MemoryRouter>
      <SessionDirectoryProvider>
        <ProjectAssignment
          sessionId="session"
          projectId={project.id}
          revision={3}
          disabled={false}
          onChanged={changed}
        />
      </SessionDirectoryProvider>
    </MemoryRouter>
  );
  mocks.assign.mockResolvedValue({ updated: true });
  fireEvent.click(screen.getByRole('button', { name: '移出项目' }));
  fireEvent.click((await screen.findAllByRole('button', { name: '移出项目' })).at(-1)!);
  await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith('session', null, 9));
  expect(changed).toHaveBeenCalledOnce();
});
it('keeps project drafts and send credentials separate and removes project query after first accept', async () => {
  saveSessionDraft('owner', 'new', '普通会话');
  saveSessionDraft('owner', 'project:project-a', '项目 A');
  saveSessionDraft('owner', 'project:project-b', '项目 B');
  expect(loadSessionDraft('owner', 'project:project-a')).toBe('项目 A');
  expect(loadSessionDraft('owner', 'new')).toBe('普通会话');
  const { result } = renderHook(() => useSessionView(null));
  await act(async () => {
    await result.current.submit({ text: '继续项目', attachments: [] });
  });
  expect(mocks.send).toHaveBeenCalledWith(
    'owner:project:project-a',
    expect.objectContaining({ projectId: 'project-a', text: '继续项目' })
  );
  expect(mocks.navigate).toHaveBeenCalledWith('/session/accepted-session', {
    replace: true,
    state: {
      workspaceContinuation: {
        from: 'personal:owner:session:project:project-a',
        to: 'personal:owner:session:accepted-session'
      }
    }
  });
});
it('browses project files one level at a time and reads paginated text', async () => {
  mocks.filesList.mockImplementation(async (_project, prefix) => ({
    prefix,
    entries:
      prefix === 'src'
        ? [{ name: 'app.ts', kind: 'file', sizeBytes: 26, version: 1 }]
        : [
            { name: 'src', kind: 'directory', version: null, sizeBytes: null },
            { name: 'README.md', kind: 'file', version: 2, sizeBytes: 18 }
          ],
    truncated: false
  }));
  render(
    <MemoryRouter>
      <ProjectFiles projectId="project-a" />
    </MemoryRouter>
  );
  fireEvent.click(await within(screen.getByRole('list', { name: '文件列表' })).findByText('src'));
  await waitFor(() =>
    expect(mocks.filesList).toHaveBeenCalledWith(
      'project-a',
      'src',
      undefined,
      expect.any(AbortSignal)
    )
  );
  const firstPage = {
    file: {
      path: 'src/app.ts',
      version: 1,
      digest: 'sha256:1',
      sizeBytes: 26,
      updatedAt: '2026-10-09T00:00:00Z',
      lifecycle: 'alive'
    },
    formatClass: 'text',
    offset: 0,
    text: 'export const ',
    totalCharacters: 23,
    nextOffset: 13
  };
  mocks.fileRead.mockResolvedValueOnce(firstPage).mockResolvedValueOnce({
    ...firstPage,
    offset: 13,
    text: 'value = 1;',
    nextOffset: null
  });
  fireEvent.click(
    await within(screen.getByRole('list', { name: '文件列表' })).findByText('app.ts')
  );
  expect(
    (await screen.findByRole('region', { name: 'src/app.ts 源码' })).querySelector('code')
      ?.textContent
  ).toBe('export const value = 1;');
  expect(mocks.fileRead).toHaveBeenCalledTimes(2);
  expect(mocks.fileRead).toHaveBeenNthCalledWith(
    1,
    'project-a',
    'src/app.ts',
    0,
    undefined,
    expect.any(AbortSignal)
  );
  expect(mocks.fileRead).toHaveBeenNthCalledWith(
    2,
    'project-a',
    'src/app.ts',
    13,
    firstPage.file.version,
    expect.any(AbortSignal)
  );
});
it('shows workspace branch, dirty count and last command, with diff and history readback', async () => {
  mocks.workspace.mockResolvedValue({
    state: {
      branch: 'main',
      dirtyFiles: 2,
      lastCommand: { command: 'npm test', exitCode: 0, at: '2026-10-09T00:00:00Z' },
      updatedAt: '2026-10-09T00:00:00Z'
    },
    status: { branch: 'main', dirtyFiles: 2, entries: [], entriesTruncated: false, exitCode: 0 }
  });
  mocks.workspaceDiff.mockResolvedValue({
    exitCode: 0,
    patch: '+export const value = 2;',
    truncated: false,
    totalBytes: 24
  });
  mocks.workspaceLog.mockResolvedValue({ exitCode: 0, entries: ['a1b2c3d 更新 value'] });
  render(
    <MemoryRouter>
      <ProjectWorkspacePanel projectId="project-a" />
    </MemoryRouter>
  );
  expect(await screen.findByText(/最近命令 npm test（exit 0）/)).toBeTruthy();
  // The recorded command carries the time it ran; without it the panel only
  // says which command last ran, not when.
  expect(document.querySelector('time[datetime="2026-10-09T00:00:00Z"]')).not.toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '查看差异' }));
  expect(await screen.findByText('+export const value = 2;')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /提交历史/ }));
  await screen.findByText('a1b2c3d 更新 value');
  expect(mocks.workspace).toHaveBeenCalledWith('project-a');
});
it('gives the workspace panel its own changes tab instead of burying it under files', async () => {
  mocks.location.search = '?project=project-a&tab=changes';
  render(
    <MemoryRouter>
      <SessionDirectoryProvider>
        <ProjectDetails projectId={project.id} onAvailability={() => {}} />
      </SessionDirectoryProvider>
    </MemoryRouter>
  );
  await screen.findByRole('region', { name: '执行工作区' });
  expect(mocks.workspace).toHaveBeenCalledWith('project-a');
  fireEvent.click(screen.getByRole('tab', { name: '文件' }));
  await screen.findByRole('button', { name: '新建' });
  expect(screen.queryByRole('region', { name: '执行工作区' })).toBeNull();
});
it('reports an unconfigured workspace honestly instead of fake controls', async () => {
  const { ApiError } = await import('@keeco/shared/api');
  mocks.workspace.mockRejectedValue(new ApiError(503, '未配置项目执行工作区目录'));
  render(
    <MemoryRouter>
      <ProjectWorkspacePanel projectId="project-a" />
    </MemoryRouter>
  );
  expect(await screen.findByText(/项目执行目录未配置，暂不能运行程序或使用 Git。/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: '查看差异' })).toBeNull();
});

it.each([401, 403])(
  'clears project session titles on HTTP %s without removing the project',
  async (status) => {
    mocks.sessions.mockResolvedValue({
      sessions: [
        {
          id: 'child',
          title: '受保护的项目会话',
          lifecycle: 'open',
          revision: 1,
          updatedAt: '2026-10-10T01:00:00Z'
        }
      ]
    });
    const view = render(
      <MemoryRouter>
        <ProjectNavigation onOpen={() => {}} activeId="child" reload={0} />
      </MemoryRouter>
    );
    await screen.findByRole('link', { name: '受保护的项目会话' });
    mocks.sessions.mockRejectedValue(new ApiError(status, '会话读取已拒绝'));
    view.rerender(
      <MemoryRouter>
        <ProjectNavigation onOpen={() => {}} activeId="child" reload={1} />
      </MemoryRouter>
    );
    await screen.findByText('无法查看此项目的会话');
    expect(screen.queryByRole('link', { name: '受保护的项目会话' })).toBeNull();
    expect(screen.getByRole('button', { name: '个人产品' })).toBeTruthy();
    mocks.sessions.mockResolvedValue({
      sessions: [
        {
          id: 'child',
          title: '重新授权的会话',
          lifecycle: 'open',
          revision: 2,
          updatedAt: '2026-10-10T01:00:00Z'
        }
      ]
    });
    view.rerender(
      <MemoryRouter>
        <ProjectNavigation onOpen={() => {}} activeId="child" reload={2} />
      </MemoryRouter>
    );
    await screen.findByRole('link', { name: '重新授权的会话' });
  }
);

it('nests sessions in the project tree and collapsing does not navigate', async () => {
  const onOpen = vi.fn();
  mocks.sessions.mockResolvedValue({
    sessions: [
      {
        id: 'child',
        title: '项目中的会话',
        lifecycle: 'open',
        revision: 1,
        updatedAt: '2026-10-10T01:00:00Z'
      }
    ]
  });
  render(
    <MemoryRouter>
      <ProjectNavigation onOpen={onOpen} activeId="child" />
    </MemoryRouter>
  );
  const child = await screen.findByRole('link', { name: '项目中的会话' });
  expect(child.getAttribute('aria-current')).toBe('page');
  const projectButton = screen.getByRole('button', { name: '个人产品' });
  fireEvent.click(projectButton);
  expect(screen.queryByRole('link', { name: '项目中的会话' })).toBeNull();
  fireEvent.click(projectButton);
  expect(await screen.findByRole('link', { name: '项目中的会话' })).toBeTruthy();
  expect(mocks.navigate).not.toHaveBeenCalled();
  expect(onOpen).not.toHaveBeenCalled();
  expect(screen.getByRole('link', { name: '在 个人产品 中新建会话' }).getAttribute('href')).toBe(
    '/session?project=project-a&compose=1'
  );
});
it('keeps file and environment queries lazy in project management', async () => {
  render(
    <MemoryRouter>
      <SessionDirectoryProvider>
        <ProjectDetails projectId={project.id} onAvailability={() => {}} />
      </SessionDirectoryProvider>
    </MemoryRouter>
  );
  await screen.findByRole('tab', { name: '会话' });
  expect(mocks.filesList).not.toHaveBeenCalled();
  expect(mocks.workspace).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole('tab', { name: '文件' }));
  await waitFor(() => expect(mocks.filesList).toHaveBeenCalled());
});

it('keeps a failed session request distinct from an empty project and retries', async () => {
  mocks.sessions.mockRejectedValueOnce(new Error('会话暂不可用'));
  render(
    <MemoryRouter>
      <SessionDirectoryProvider>
        <ProjectDetails projectId={project.id} onAvailability={() => {}} />
      </SessionDirectoryProvider>
    </MemoryRouter>
  );
  await screen.findByText('会话暂不可用');
  expect(screen.queryByText('还没有项目会话')).toBeNull();
  mocks.sessions.mockResolvedValueOnce({
    sessions: [{ id: 'restored', title: '恢复的会话', lifecycle: 'open', updatedAt: '2026-10-25' }]
  });
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await screen.findByRole('link', { name: /恢复的会话/ });
  expect(screen.queryByText('会话暂不可用')).toBeNull();
});

it('shows all sessions in recency order without moving their ownership', async () => {
  mocks.sessions.mockResolvedValue({
    sessions: Array.from({ length: 6 }, (_, index) => ({
      id: `session-${index}`,
      title: `讨论 ${index}`,
      lifecycle: 'open',
      updatedAt: `2026-10-${10 + index}`
    }))
  });
  render(
    <MemoryRouter>
      <SessionDirectoryProvider>
        <ProjectDetails projectId={project.id} onAvailability={() => {}} />
      </SessionDirectoryProvider>
    </MemoryRouter>
  );
  await screen.findByRole('link', { name: /讨论 5/ });
  expect(screen.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual([
    '/session/session-5',
    '/session/session-4',
    '/session/session-3',
    '/session/session-2',
    '/session/session-1',
    '/session/session-0'
  ]);
  expect(screen.getAllByRole('link')).toHaveLength(6);
  expect(mocks.assign).not.toHaveBeenCalled();
});

it('opens project creation from the standard empty-catalog action', async () => {
  mocks.list.mockResolvedValue({ available: true, projects: [] });
  render(
    <MemoryRouter>
      <ProjectNavigation onOpen={() => {}} />
    </MemoryRouter>
  );
  const first = await screen.findByRole('button', { name: '新建项目' });
  fireEvent.click(first);
  await screen.findByLabelText('项目名称');
});

it('explains unavailable projects instead of removing the entire section', async () => {
  mocks.list.mockResolvedValue({ available: false, projects: [] });
  render(
    <MemoryRouter>
      <ProjectNavigation onOpen={() => {}} />
    </MemoryRouter>
  );
  await screen.findByText('项目暂不可用，请重试。');
  expect((screen.getByRole('button', { name: '新建项目' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();
});

it('refreshes project home sessions after a sidebar assignment changes', async () => {
  mocks.location.search = '?project=project-a&tab=sessions';
  mocks.sessions.mockResolvedValue({
    sessions: [
      { id: 'child', title: '移动前会话', lifecycle: 'open', revision: 1, updatedAt: '2026-10-10' }
    ]
  });
  render(
    <MemoryRouter>
      <SessionDirectoryProvider>
        <ProjectDetails projectId={project.id} onAvailability={() => {}} />
      </SessionDirectoryProvider>
    </MemoryRouter>
  );
  await screen.findByRole('link', { name: /移动前会话/ });
  mocks.sessions.mockResolvedValue({ sessions: [] });
  act(() => window.dispatchEvent(new Event('keeco-projects-changed')));
  await waitFor(() => expect(screen.queryByRole('link', { name: /移动前会话/ })).toBeNull());
  await screen.findByRole('heading', { name: '还没有项目会话' });
});

it('keeps the home-page move dialog mounted when inline creation refreshes the project catalog', async () => {
  mocks.location.search = '?project=project-a&tab=sessions';
  mocks.sessions.mockResolvedValue({
    sessions: [{ id: 'session', title: '项目讨论', updatedAt: '2026-10-10', lifecycle: 'open' }]
  });
  mocks.detail.mockResolvedValue({ session: { projectId: project.id, revision: 10 } });
  mocks.create.mockResolvedValue({ project: { ...project, id: 'target', name: '新目标' } });
  mocks.assign.mockRejectedValueOnce(new Error('移动失败，请重试')).mockResolvedValueOnce({});
  render(
    <MemoryRouter>
      <SessionDirectoryProvider>
        <ProjectDetails projectId={project.id} onAvailability={() => {}} />
      </SessionDirectoryProvider>
    </MemoryRouter>
  );
  fireEvent.contextMenu(await screen.findByRole('link', { name: /项目讨论/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '移动到其他项目' }));
  const create = await screen.findByRole('button', { name: '新建项目并移动' });
  await waitFor(() => expect((create as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(create);
  fireEvent.change(await screen.findByLabelText('项目名称'), { target: { value: '新目标' } });
  mocks.list.mockResolvedValue({
    available: true,
    projects: [project, { ...project, id: 'target', name: '新目标' }]
  });
  fireEvent.click(screen.getByRole('button', { name: '创建项目' }));
  // Creation lands on the confirm step; the move only happens on its action.
  expect(await screen.findByText('目标项目')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /^移\s*动$/ }));
  await screen.findByText('移动失败，请重试');
  // The leaving loading icon adds "loading" to the accessible name, so match by substring.
  // In test env, antd Button clears innerLoading in useEffect; wait until ant-btn-loading clears so click is not dropped.
  await waitFor(() =>
    expect(screen.getByRole('button', { name: /移\s*动/ }).className).not.toContain(
      'ant-btn-loading'
    )
  );
  fireEvent.click(screen.getByRole('button', { name: /移\s*动/ }));
  await waitFor(() => expect(mocks.assign).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(mocks.create).toHaveBeenCalledOnce();
  expect(mocks.assign).toHaveBeenLastCalledWith('session', 'target', 10);
});

it('keeps session filtering when switching between sessions and memory', async () => {
  mocks.sessions.mockResolvedValue({
    sessions: [
      { id: 'archived', title: '旧会话', lifecycle: 'archived', updatedAt: '2026-10-10' },
      { id: 'current', title: '当前讨论', lifecycle: 'open', updatedAt: '2026-10-11' }
    ]
  });
  render(
    <MemoryRouter>
      <SessionDirectoryProvider>
        <ProjectDetails projectId={project.id} onAvailability={() => {}} />
      </SessionDirectoryProvider>
    </MemoryRouter>
  );
  await screen.findByRole('link', { name: /当前讨论/ });
  expect(screen.getByRole('tablist')).toBeTruthy();
  expect(mocks.materials).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole('textbox', { name: '搜索项目会话' }), {
    target: { value: '当前讨论' }
  });
  expect(screen.getAllByRole('link')).toHaveLength(1);
  fireEvent.click(screen.getByRole('tab', { name: '记忆' }));
  fireEvent.click(screen.getByRole('tab', { name: '会话' }));
  expect((screen.getByRole('textbox', { name: '搜索项目会话' }) as HTMLInputElement).value).toBe(
    '当前讨论'
  );
  expect(screen.getAllByRole('link')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: '新建会话' }));
  expect(mocks.navigate).toHaveBeenLastCalledWith('/session?project=project-a&compose=1');
});

it('shows the authoritative folder and opens its files, ignoring external source paths', async () => {
  mocks.get.mockResolvedValue({
    project: {
      ...project,
      localFolder: { path: '/code/actual' },
      externalAgent: { provider: 'codex', projectPath: '/source/elsewhere' }
    }
  });
  render(
    <MemoryRouter>
      <SessionDirectoryProvider>
        <ProjectDetails projectId={project.id} onAvailability={() => {}} />
      </SessionDirectoryProvider>
    </MemoryRouter>
  );
  const heading = (await screen.findByRole('heading', { name: project.name })).closest('header')!;
  expect(within(heading).getByText('/code/actual')).toBeTruthy();
  fireEvent.click(within(heading).getByRole('tab', { name: '文件' }));
  expect(within(heading).queryByText('/code/actual')).toBeNull();
  const address = within(screen.getByRole('navigation', { name: '文件夹路径' }));
  expect(address.getByRole('button', { name: 'actual' }).getAttribute('title')).toBe(
    '/code/actual'
  );
  expect(screen.queryByText('/source/elsewhere')).toBeNull();
  expect(screen.getByRole('tab', { name: '文件' }).getAttribute('aria-selected')).toBe('true');
  await waitFor(() =>
    expect(mocks.filesList).toHaveBeenCalledWith(project.id, '', undefined, expect.any(AbortSignal))
  );
});

it('shows the project session count and last update in its detail header', async () => {
  mocks.get.mockResolvedValue({ project: { ...project, sessionCount: 7 } });
  render(
    <MemoryRouter>
      <SessionDirectoryProvider>
        <ProjectDetails projectId={project.id} onAvailability={() => {}} />
      </SessionDirectoryProvider>
    </MemoryRouter>
  );
  const heading = (await screen.findByRole('heading', { name: project.name })).closest('header')!;
  expect(within(heading).getByText('7 个会话')).toBeTruthy();
  expect(within(heading).getByText(/更新于/)).toBeTruthy();
});

it('dates when the project was created, not only when it last changed', async () => {
  mocks.location.search = '?project=project-a&tab=settings';
  mocks.get.mockResolvedValue({
    project: {
      ...project,
      createdAt: '2026-10-01T00:00:00Z',
      updatedAt: '2026-10-09T00:00:00Z'
    }
  });
  render(
    <MemoryRouter>
      <ProjectDetails projectId={project.id} onAvailability={() => {}} />
    </MemoryRouter>
  );
  // The header dates only the last update; the project read also returns
  // createdAt, which the settings view must not drop.
  expect(await screen.findByText(/创建于/)).toBeTruthy();
});

it('does not infer folder access from an imported agent path', async () => {
  mocks.get.mockResolvedValue({
    project: {
      ...project,
      externalAgent: { provider: 'codex', projectPath: '/source/only' }
    }
  });
  render(
    <MemoryRouter>
      <SessionDirectoryProvider>
        <ProjectDetails projectId={project.id} onAvailability={() => {}} />
      </SessionDirectoryProvider>
    </MemoryRouter>
  );
  fireEvent.click(await screen.findByRole('tab', { name: '文件' }));
  const address = within(await screen.findByRole('navigation', { name: '文件夹路径' }));
  expect(address.getByRole('button', { name: '项目文件' })).toBeTruthy();
  expect(screen.queryByText('/source/only')).toBeNull();
  expect(screen.queryByRole('button', { name: '项目设置' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '项目操作' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '项目设置' }));
  expect(await screen.findByRole('heading', { name: '项目设置' })).toBeTruthy();
  expect(mocks.navigate).toHaveBeenLastCalledWith('/projects?project=project-a&tab=settings');
});

it('keeps legacy material links in Files and disables reference changes for archived projects', async () => {
  mocks.location.search = '?project=project-a&tab=materials';
  mocks.get.mockResolvedValue({ project: { ...project, lifecycle: 'archived' } });
  mocks.materials.mockResolvedValue({
    materials: [
      {
        id: 'reference',
        projectId: project.id,
        kind: 'document',
        documentId: 'document',
        title: '归档参考.md',
        format: 'markdown',
        pinnedVersion: 2,
        pinnedDigest: 'sha256:a',
        lifecycle: 'active',
        source: 'current',
        currentVersion: 2,
        addedAt: '',
        removedAt: null
      }
    ]
  });
  render(
    <MemoryRouter>
      <SessionDirectoryProvider>
        <ProjectDetails projectId={project.id} onAvailability={() => {}} />
      </SessionDirectoryProvider>
    </MemoryRouter>
  );
  await screen.findByLabelText('归档参考.md', { selector: 'button' });
  expect(screen.queryByRole('button', { name: '新建文件' })).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: '文件操作' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '管理项目参考' }));
  expect(screen.queryByRole('tab', { name: '资料' })).toBeNull();
  expect(screen.getByRole('tab', { name: '会话' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '引用文档' })).toBeNull();
  expect(
    ((await screen.findByRole('button', { name: '移除引用' })) as HTMLButtonElement).disabled
  ).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '移除引用' }));
  expect(mocks.removeMaterial).not.toHaveBeenCalled();
});

it('deletes only after the typed project name matches and reports the removal scope', async () => {
  mocks.location.search = '?project=project-a&tab=settings';
  mocks.get.mockResolvedValue({ project });
  mocks.deletePreview.mockResolvedValue({
    sessions: 3,
    attachments: 7,
    workspaceFolder: null
  });
  mocks.remove.mockResolvedValue({ removed: true, workspaceDirectory: null });
  render(
    <MemoryRouter>
      <ProjectDetails projectId={project.id} />
    </MemoryRouter>
  );
  fireEvent.click(await screen.findByRole('button', { name: '删除' }));
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('将删除 3 个会话');
  within(dialog).getByText('将清除 7 条附件记录');
  expect(within(dialog).queryByText(/工作区目录将从磁盘删除/)).toBeNull();
  const confirm = within(dialog).getByRole('button', {
    name: '删除'
  }) as HTMLButtonElement;
  expect(confirm.disabled).toBe(true);
  fireEvent.change(within(dialog).getByLabelText('输入项目名称确认删除'), {
    target: { value: '个人产' }
  });
  expect(confirm.disabled).toBe(true);
  fireEvent.change(within(dialog).getByLabelText('输入项目名称确认删除'), {
    target: { value: '个人产品' }
  });
  expect(confirm.disabled).toBe(false);
  fireEvent.click(confirm);
  await waitFor(() => expect(mocks.remove).toHaveBeenCalledWith('project-a', 1));
  await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/projects'));
});

it('deletes from the project menu only after preview and typed-name confirmation', async () => {
  mocks.get.mockResolvedValue({ project });
  mocks.deletePreview.mockResolvedValue({
    sessions: 2,
    attachments: 0,
    workspaceFolder: 'D:/work/demo'
  });
  mocks.remove.mockResolvedValue({
    removed: true,
    workspaceDirectory: { path: 'D:/work/demo', removed: true }
  });
  render(
    <ConfigProvider theme={{ token: { motion: false } }}>
      <MemoryRouter>
        <ProjectActionsMenu
          project={project}
          pinned={false}
          onPin={() => {}}
          beforeNavigate={() => true}
          onOpen={() => {}}
        >
          {(trigger) => <div>{trigger}</div>}
        </ProjectActionsMenu>
      </MemoryRouter>
    </ConfigProvider>
  );
  const openDelete = async () => {
    fireEvent.click(screen.getByRole('button', { name: '个人产品 的更多操作' }));
    const item = await screen.findByRole('menuitem', { name: '删除项目' });
    expect(item.classList.contains('ant-dropdown-menu-item-danger')).toBe(true);
    fireEvent.click(item);
  };
  await openDelete();
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('将删除 2 个会话');
  within(dialog).getByText('工作区目录将从磁盘删除：D:/work/demo');
  fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(mocks.remove).not.toHaveBeenCalled();
  await openDelete();
  const confirmDialog = await screen.findByRole('dialog');
  const confirm = within(confirmDialog).getByRole('button', { name: '删除' }) as HTMLButtonElement;
  expect(confirm.disabled).toBe(true);
  fireEvent.change(within(confirmDialog).getByLabelText('输入项目名称确认删除'), {
    target: { value: '个人产品' }
  });
  expect(confirm.disabled).toBe(false);
  fireEvent.click(confirm);
  await waitFor(() => expect(mocks.remove).toHaveBeenCalledWith('project-a', 1));
  await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/projects'));
});
