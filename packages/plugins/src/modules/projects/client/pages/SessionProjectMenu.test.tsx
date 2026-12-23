import { SessionDirectoryProvider } from '../../../../../../../src/client/app/plugins/SessionDirectoryProvider';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect, type ReactNode } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MobileSessionActions, SessionProjectMenu } from './SessionProjectMenu';
function LocationProbe({ onPath }: { onPath: (path: string) => void }) {
  const location = useLocation();
  useEffect(() => {
    onPath(location.pathname);
  }, [location.pathname, onPath]);
  return null;
}
function wrap(children: ReactNode, initialPath = '/session/other') {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <SessionDirectoryProvider>{children}</SessionDirectoryProvider>
      <LocationProbe onPath={(path) => (currentPath = path)} />
    </MemoryRouter>
  );
}
let currentPath = '';
const api = vi.hoisted(() => ({
  list: vi.fn(),
  assign: vi.fn(),
  detail: vi.fn(),
  rename: vi.fn(),
  remove: vi.fn(),
  create: vi.fn(),
  changed: vi.fn()
}));
vi.mock('../projectApi', () => ({
  listProjects: api.list,
  assignSessionProject: api.assign,
  createProject: api.create,
  announceProjectsChanged: api.changed
}));
vi.mock('../../../../../../../src/client/app/session/sessionApi', () => ({
  getSessionDetail: api.detail,
  renameSession: api.rename,
  deleteSession: api.remove
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { id: 'owner', tenantId: 'personal' } })
}));
vi.mock('@keeco/shared/api', () => ({ createClientIdempotencyKey: () => 'request-key' }));
beforeEach(() => {
  api.list.mockResolvedValue({
    available: true,
    projects: [
      { id: 'target', name: '产品发布', lifecycle: 'active' },
      { id: 'archived', name: '归档项目', lifecycle: 'archived' }
    ]
  });
  api.detail.mockResolvedValue({ session: { id: 'session', revision: 7 } });
  api.assign.mockResolvedValue({});
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  currentPath = '';
  vi.resetAllMocks();
});
function show(projectId?: string, initialPath = '/session/other') {
  wrap(
    <SessionProjectMenu session={{ id: 'session', title: '整理方案', projectId }}>
      <a href="/session/session">整理方案</a>
    </SessionProjectMenu>,
    initialPath
  );
}
function showMobile(projectId?: string | null) {
  const actions = { onClose: vi.fn(), onSelect: vi.fn(), onDelete: vi.fn(), onChanged: vi.fn() };
  wrap(
    <MobileSessionActions session={{ id: 'session', title: '整理方案', projectId }} {...actions} />
  );
  return actions;
}

it.each([
  ['多选会话', 'onSelect'],
  ['删除会话', 'onDelete']
] as const)(
  'hands %s back to the mobile list without reading or mutating the session',
  async (name, action) => {
    const actions = showMobile(null);
    fireEvent.click(await screen.findByRole('menuitem', { name }));
    expect(actions[action]).toHaveBeenCalledOnce();
    expect(actions.onClose).not.toHaveBeenCalled();
    expect(api.detail).not.toHaveBeenCalled();
    expect(api.remove).not.toHaveBeenCalled();
  }
);

it('pins a mobile history row locally and closes the action sheet', async () => {
  const actions = showMobile(null);
  fireEvent.click(await screen.findByRole('menuitem', { name: '置顶会话' }));
  expect(JSON.parse(localStorage.getItem('keeco.session.pins.personal:owner')!)).toEqual([
    'session'
  ]);
  expect(actions.onClose).toHaveBeenCalledOnce();
  expect(api.detail).not.toHaveBeenCalled();
});

it('uses the mobile search result’s actual project and rechecks it before removal', async () => {
  api.detail.mockResolvedValue({ session: { id: 'session', projectId: 'original', revision: 4 } });
  const actions = showMobile();
  fireEvent.click(await screen.findByRole('menuitem', { name: '移出项目' }));
  expect(api.detail).toHaveBeenCalledOnce();
  fireEvent.click(await screen.findByRole('button', { name: '移出项目' }));
  await waitFor(() => expect(actions.onChanged).toHaveBeenCalledOnce());
  expect(api.detail).toHaveBeenCalledTimes(2);
  expect(api.assign).toHaveBeenCalledWith('session', null, 4);
  expect(actions.onClose).toHaveBeenCalledOnce();
});

it('does not infer a missing project if a search detail lookup failed', async () => {
  api.detail.mockRejectedValue(new Error('会话读取失败'));
  showMobile();
  await screen.findByText('会话读取失败');
  expect(screen.queryByText('添加到项目')).toBeNull();
  expect(screen.queryByText('移出项目')).toBeNull();
  expect(api.assign).not.toHaveBeenCalled();
});

it('reuses the rename dialog and announces a completed mobile rename', async () => {
  api.rename.mockResolvedValue({ title: '新版方案', revision: 8 });
  const actions = showMobile(null);
  fireEvent.click(await screen.findByRole('menuitem', { name: '重命名会话' }));
  fireEvent.change(await screen.findByLabelText('会话名称'), { target: { value: '新版方案' } });
  fireEvent.click(screen.getByRole('button', { name: /^保\s*存$/ }));
  await waitFor(() => expect(actions.onChanged).toHaveBeenCalledOnce());
  expect(api.rename).toHaveBeenCalledWith('session', { title: '新版方案', expectedRevision: 7 });
  expect(actions.onClose).toHaveBeenCalledOnce();
});

it('adds an ungrouped session through its context menu using a fresh revision', async () => {
  show();
  fireEvent.contextMenu(screen.getByRole('link', { name: '整理方案' }));
  expect(screen.queryByText('多选会话')).toBeNull();
  fireEvent.click(await screen.findByText('添加到项目'));
  fireEvent.click(await screen.findByRole('button', { name: '产品发布' }));
  fireEvent.click(await screen.findByRole('button', { name: /^移\s*动$/ }));
  await waitFor(() => expect(api.assign).toHaveBeenCalledWith('session', 'target', 7));
  expect(api.changed).toHaveBeenCalledOnce();
  expect(screen.queryByRole('link', { name: '整理方案' })).not.toBeNull();
});
it('offers moving and removal for grouped sessions through the visible more action', async () => {
  api.detail.mockResolvedValue({ session: { id: 'session', projectId: 'original', revision: 7 } });
  show('original');
  fireEvent.click(screen.getByRole('button', { name: '整理方案 的更多操作' }));
  await screen.findByText('移动到其他项目');
  fireEvent.click(screen.getByText('移出项目'));
  fireEvent.click(await screen.findByRole('button', { name: '移出项目' }));
  await waitFor(() => expect(api.assign).toHaveBeenCalledWith('session', null, 7));
});

it('pins and unpins consistently across duplicate entries without navigating', async () => {
  show();
  fireEvent.click(screen.getByRole('button', { name: '整理方案 的更多操作' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '置顶会话' }));
  expect(JSON.parse(localStorage.getItem('keeco.session.pins.personal:owner')!)).toEqual([
    'session'
  ]);
  fireEvent.click(screen.getByRole('button', { name: '整理方案 的更多操作' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '取消置顶' }));
  expect(JSON.parse(localStorage.getItem('keeco.session.pins.personal:owner')!)).toEqual([]);
  expect(api.assign).not.toHaveBeenCalled();
});

it('renames with the fresh server revision and retains input after rejection', async () => {
  api.rename
    .mockRejectedValueOnce(new Error('会话已更新，请重试'))
    .mockResolvedValueOnce({ title: '新标题', revision: 8 });
  show();
  fireEvent.click(screen.getByRole('button', { name: '整理方案 的更多操作' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '重命名会话' }));
  fireEvent.change(await screen.findByLabelText('会话名称'), { target: { value: ' 新标题 ' } });
  fireEvent.click(screen.getByRole('button', { name: /保\s*存/ }));
  await screen.findByText('会话已更新，请重试');
  expect((screen.getByLabelText('会话名称') as HTMLInputElement).value).toBe(' 新标题 ');
  expect(api.changed).not.toHaveBeenCalled();
  const retry = screen.getByRole('button', { name: /保\s*存/ }) as HTMLButtonElement;
  await waitFor(() => {
    expect(retry.disabled).toBe(false);
    expect(retry.classList.contains('ant-btn-loading')).toBe(false);
  });
  fireEvent.click(retry);
  await waitFor(() => expect(api.changed).toHaveBeenCalledOnce());
  expect(api.rename).toHaveBeenLastCalledWith('session', { title: '新标题', expectedRevision: 7 });
});
it('retains the confirm step and explains a rejected move without claiming success', async () => {
  api.assign.mockRejectedValue(new Error('请等待当前任务与排队输入结束后再调整项目。'));
  show();
  fireEvent.keyDown(screen.getByRole('link'), { key: 'F10', shiftKey: true });
  fireEvent.click(await screen.findByText('添加到项目'));
  fireEvent.click(await screen.findByRole('button', { name: '产品发布' }));
  fireEvent.click(await screen.findByRole('button', { name: /^移\s*动$/ }));
  expect((await screen.findByRole('alert')).textContent).toContain('请等待当前任务');
  expect(api.changed).not.toHaveBeenCalled();
  expect(screen.getByText('目标项目')).toBeTruthy();
  // antd's leaving loading icon keeps announcing "loading" in the accessible
  // name, so match by substring the way the rename retry does.
  const confirm = await screen.findByRole('button', { name: /移\s*动/ });
  await waitFor(() => {
    expect((confirm as HTMLButtonElement).disabled).toBe(false);
    expect(confirm.classList.contains('ant-btn-loading')).toBe(false);
  });
  expect(screen.queryByRole('button', { name: '归档项目' })).toBeNull();
});
it('creates a project inline and confirms adding the selected session', async () => {
  api.list.mockResolvedValue({ available: true, projects: [] });
  api.create.mockResolvedValue({ project: { id: 'server-project', name: '新目标' } });
  show();
  fireEvent.click(screen.getByRole('button', { name: '整理方案 的更多操作' }));
  fireEvent.click(await screen.findByText('添加到项目'));
  const create = await screen.findByRole('button', { name: '新建项目并添加' });
  await waitFor(() => expect((create as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(create);
  fireEvent.change(await screen.findByLabelText('项目名称'), { target: { value: '新目标' } });
  fireEvent.click(screen.getByRole('button', { name: '创建项目' }));
  fireEvent.click(await screen.findByRole('button', { name: /^移\s*动$/ }));
  await waitFor(() => expect(api.assign).toHaveBeenCalledWith('session', 'server-project', 7));
});

it('moves between projects and removes without changing either draft or attachment references', async () => {
  const {
    saveSessionDraft,
    loadSessionDraft,
    saveSessionAttachmentRefs,
    loadSessionAttachmentRefs
  } = await import('../../../../../../../src/client/app/session/sessionDraft');
  const refs = [{ fileId: 'uploaded', name: '说明.txt', mimeType: 'text/plain', sizeBytes: 10 }];
  for (const scope of ['session:session', 'project:original', 'project:target'] as const) {
    saveSessionDraft('owner', scope, `草稿 ${scope}`);
    saveSessionAttachmentRefs('owner', scope, refs);
  }
  api.detail.mockResolvedValue({ session: { id: 'session', projectId: 'original', revision: 8 } });
  show('original');
  fireEvent.contextMenu(screen.getByRole('link'));
  fireEvent.click(await screen.findByRole('menuitem', { name: '移动到其他项目' }));
  fireEvent.click(await screen.findByRole('button', { name: '产品发布' }));
  fireEvent.click(await screen.findByRole('button', { name: /^移\s*动$/ }));
  await waitFor(() => expect(api.assign).toHaveBeenCalledWith('session', 'target', 8));
  cleanup();
  api.detail.mockResolvedValue({ session: { id: 'session', projectId: 'target', revision: 9 } });
  show('target');
  fireEvent.contextMenu(screen.getByRole('link'));
  fireEvent.click(await screen.findByRole('menuitem', { name: '移出项目' }));
  fireEvent.click(await screen.findByRole('button', { name: '移出项目' }));
  await waitFor(() => expect(api.assign).toHaveBeenCalledWith('session', null, 9));
  for (const scope of ['session:session', 'project:original', 'project:target'] as const) {
    expect(loadSessionDraft('owner', scope)).toBe(`草稿 ${scope}`);
    expect(loadSessionAttachmentRefs('owner', scope)).toEqual(refs);
  }
});

it('does not remove a session that was moved elsewhere since the menu opened', async () => {
  api.detail.mockResolvedValue({ session: { id: 'session', projectId: 'elsewhere', revision: 9 } });
  show('original');
  fireEvent.contextMenu(screen.getByRole('link'));
  fireEvent.click(await screen.findByRole('menuitem', { name: '移出项目' }));
  fireEvent.click(await screen.findByRole('button', { name: '移出项目' }));
  await screen.findByText('会话的项目归属已变化，请关闭后重新选择。');
  expect(api.assign).not.toHaveBeenCalled();
});

it('can cancel removal and blocks duplicate moves while saving', async () => {
  let finish!: () => void;
  api.assign.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      })
  );
  api.detail.mockResolvedValue({ session: { id: 'session', projectId: 'original', revision: 7 } });
  show('original');
  fireEvent.contextMenu(screen.getByRole('link'));
  fireEvent.click(await screen.findByRole('menuitem', { name: '移出项目' }));
  fireEvent.click(await screen.findByRole('button', { name: /取\s*消/ }));
  expect(api.assign).not.toHaveBeenCalled();
  fireEvent.contextMenu(screen.getByRole('link'));
  fireEvent.click(await screen.findByRole('menuitem', { name: '移动到其他项目' }));
  const target = await screen.findByRole('button', { name: '产品发布' });
  fireEvent.click(target);
  const move = await screen.findByRole('button', { name: /^移\s*动$/ });
  fireEvent.click(move);
  fireEvent.click(move);
  await waitFor(() => expect(api.assign).toHaveBeenCalledOnce());
  await waitFor(() =>
    expect((move as HTMLButtonElement).classList.contains('ant-btn-loading')).toBe(true)
  );
  expect((screen.getByRole('button', { name: /取\s*消/ }) as HTMLButtonElement).disabled).toBe(
    true
  );
  finish();
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it('deletes a session through the more menu after confirmation and refreshes lists', async () => {
  api.remove.mockResolvedValue({ lifecycle: 'tombstoned', revision: 8 });
  show();
  fireEvent.click(screen.getByRole('button', { name: '整理方案 的更多操作' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '删除会话' }));
  await screen.findByText(/删除后会话将从列表中消失/);
  fireEvent.click(screen.getByRole('button', { name: /^删\s*除$/ }));
  await waitFor(() => expect(api.remove).toHaveBeenCalledWith('session', 7));
  await waitFor(() => expect(api.changed).toHaveBeenCalledOnce());
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(api.assign).not.toHaveBeenCalled();
});

it('keeps the dialog open with the failure and retries with a fresh revision', async () => {
  api.remove
    .mockRejectedValueOnce(new Error('会话已更新，请重试'))
    .mockResolvedValueOnce({ lifecycle: 'tombstoned', revision: 9 });
  api.detail
    .mockResolvedValueOnce({ session: { id: 'session', revision: 7 } })
    .mockResolvedValueOnce({ session: { id: 'session', revision: 8 } });
  show();
  fireEvent.click(screen.getByRole('button', { name: '整理方案 的更多操作' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '删除会话' }));
  fireEvent.click(await screen.findByRole('button', { name: /^删\s*除$/ }));
  await screen.findByText('会话已更新，请重试');
  expect(api.remove).toHaveBeenCalledWith('session', 7);
  expect(api.changed).not.toHaveBeenCalled();
  const retry = screen.getByRole('button', { name: /删\s*除/ }) as HTMLButtonElement;
  await waitFor(() => {
    expect(retry.disabled).toBe(false);
    expect(retry.classList.contains('ant-btn-loading')).toBe(false);
  });
  fireEvent.click(retry);
  await waitFor(() => expect(api.remove).toHaveBeenLastCalledWith('session', 8));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it('unpins a deleted session so the pinned section drops it immediately', async () => {
  api.remove.mockResolvedValue({ lifecycle: 'tombstoned', revision: 8 });
  show();
  fireEvent.click(screen.getByRole('button', { name: '整理方案 的更多操作' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '置顶会话' }));
  expect(JSON.parse(localStorage.getItem('keeco.session.pins.personal:owner')!)).toEqual([
    'session'
  ]);
  fireEvent.click(screen.getByRole('button', { name: '整理方案 的更多操作' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '删除会话' }));
  fireEvent.click(await screen.findByRole('button', { name: /^删\s*除$/ }));
  await waitFor(() => expect(api.remove).toHaveBeenCalledWith('session', 7));
  expect(JSON.parse(localStorage.getItem('keeco.session.pins.personal:owner')!)).toEqual([]);
});

it('returns to the unselected start view when deleting the open session', async () => {
  api.remove.mockResolvedValue({ lifecycle: 'tombstoned', revision: 8 });
  show(undefined, '/session/session');
  fireEvent.click(screen.getByRole('button', { name: '整理方案 的更多操作' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '删除会话' }));
  fireEvent.click(await screen.findByRole('button', { name: /^删\s*除$/ }));
  await waitFor(() => expect(api.remove).toHaveBeenCalledWith('session', 7));
  await waitFor(() => expect(currentPath).toBe('/session'));
});

it('stays on the current page when deleting a session that is not open', async () => {
  api.remove.mockResolvedValue({ lifecycle: 'tombstoned', revision: 8 });
  show(undefined, '/session/other');
  fireEvent.click(screen.getByRole('button', { name: '整理方案 的更多操作' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '删除会话' }));
  fireEvent.click(await screen.findByRole('button', { name: /^删\s*除$/ }));
  await waitFor(() => expect(api.remove).toHaveBeenCalledWith('session', 7));
  expect(currentPath).toBe('/session/other');
});
