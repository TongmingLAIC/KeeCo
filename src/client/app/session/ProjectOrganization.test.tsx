import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ProjectNavigation } from './ProjectNavigation';
import { PinnedSessions } from './PinnedSessions';
import { ApiError } from '@keeco/shared/api';
import { PROJECT_DRAG_TYPE, SESSION_DRAG_TYPE } from './sessionOrganization';
import {
  loadSessionDraft,
  saveSessionDraft,
  saveSessionAttachmentRefs,
  loadSessionAttachmentRefs
} from './sessionDraft';
const viewport = vi.hoisted(() => ({ compact: false }));
vi.mock('../../shared/hooks/useCompactViewport', () => ({
  useCompactViewport: () => viewport.compact
}));
const api = vi.hoisted(() => ({
  list: vi.fn(),
  sessions: vi.fn(),
  pages: vi.fn(),
  detail: vi.fn(),
  assign: vi.fn(),
  changed: vi.fn()
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { id: 'owner', tenantId: 'personal' } })
}));
vi.mock('@keeco/plugins/projects/client/projectApi', () => ({
  listProjects: api.list,
  listProjectSessions: api.sessions,
  assignSessionProject: api.assign,
  announceProjectsChanged: api.changed,
  projectManagementHref: (id: string) => '/projects?project=' + id,
  projectHref: (id: string) => '/session?project=' + id
}));
vi.mock('./projectSessionQueries', async (original) => ({
  ...(await original<typeof import('./projectSessionQueries')>()),
  readProjectSessionPage: async (query: { projectIds: string[] }) => {
    const supplied = await api.pages(query);
    if (supplied) return supplied;
    const pages = await Promise.all(
      query.projectIds.map(async (projectId) => ({ projectId, ...(await api.sessions(projectId)) }))
    );
    return {
      ok: true,
      sessions: pages
        .flatMap((page) =>
          page.sessions.map((session: object) => ({ ...session, projectId: page.projectId }))
        )
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    };
  }
}));
vi.mock('./sessionApi', () => ({ getSessionDetail: api.detail }));
const projects = ['a', 'b'].map((id) => ({
  id,
  name: `项目${id}`,
  lifecycle: 'active',
  revision: 1,
  updatedAt: id === 'a' ? '2026-10-10' : '2026-10-09'
}));
function transfer(type: string, id: string, identity = 'personal:owner') {
  return {
    types: [type],
    getData: (key: string) => (key === type ? JSON.stringify({ id, identity }) : ''),
    dropEffect: ''
  };
}
beforeEach(() => {
  api.list.mockResolvedValue({ available: true, projects });
  api.sessions.mockResolvedValue({ sessions: [] });
  api.detail.mockResolvedValue({
    session: { id: 'old', title: '很早的会话', revision: 12, projectId: null, lifecycle: 'open' }
  });
  api.assign.mockResolvedValue({});
});
afterEach(() => {
  cleanup();
  viewport.compact = false;
  localStorage.clear();
  vi.resetAllMocks();
});
function nav() {
  return render(
    <MemoryRouter>
      <ProjectNavigation onOpen={() => {}} />
    </MemoryRouter>
  );
}
it('unifies host-confirmed folder groups and lists every member session by activity', async () => {
  localStorage.setItem(
    'keeco.project.navigation.personal:owner',
    JSON.stringify({ expanded: ['a'] })
  );
  api.list.mockResolvedValue({
    available: true,
    projects: projects.map((project) => ({ ...project, navigationGroupId: 'a' }))
  });
  api.sessions.mockImplementation(async (id: string) => ({
    sessions: [
      {
        id: `session-${id}`,
        title: `会话${id}`,
        lifecycle: 'open',
        revision: 1,
        updatedAt: id === 'b' ? '2026-10-22' : '2026-10-21'
      }
    ]
  }));
  nav();
  await screen.findByRole('link', { name: '会话b' });
  expect(
    [...document.querySelectorAll('.sess-project-tree-name')].map((node) => node.textContent)
  ).toEqual(['项目a']);
  expect(
    [...document.querySelectorAll('.sess-history-entry')].map(
      (node) => node.querySelector('.sess-history-line > span')?.textContent
    )
  ).toEqual(['会话b', '会话a']);
  expect(api.pages).toHaveBeenCalledWith({ projectIds: ['a', 'b'] });
  expect(api.assign).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '项目a 的更多操作' }));
  const related = await screen.findByText('同目录的项目');
  fireEvent.mouseEnter(related);
  fireEvent.click(await screen.findByRole('menuitem', { name: '项目b' }));
  expect(screen.queryByRole('alert')).toBeNull();
});
it('never infers grouping from duplicate project names or client paths', async () => {
  api.list.mockResolvedValue({
    available: true,
    projects: projects.map((project) => ({
      ...project,
      name: 'existing-project',
      localFolder: { path: '/same' }
    }))
  });
  nav();
  await waitFor(() =>
    expect(screen.getAllByRole('button', { name: 'existing-project' })).toHaveLength(2)
  );
});
it('does not reassign a session dropped into its own folder group', async () => {
  api.list.mockResolvedValue({
    available: true,
    projects: projects.map((project) => ({ ...project, navigationGroupId: 'a' }))
  });
  api.detail.mockResolvedValue({
    session: { id: 'old', title: '已有会话', projectId: 'b', revision: 1, lifecycle: 'open' }
  });
  nav();
  const row = (await screen.findByRole('button', { name: '项目a' })).closest(
    '.sess-project-tree-row'
  )!;
  fireEvent.drop(row, { dataTransfer: transfer(SESSION_DRAG_TYPE, 'old') });
  await waitFor(() => expect(api.detail).toHaveBeenCalledWith('old'));
  expect(api.assign).not.toHaveBeenCalled();
});
it('finds a grouped member by its name and restores member pins and active expansion', async () => {
  localStorage.setItem(
    'keeco.project.navigation.personal:owner',
    JSON.stringify({ pinned: ['b'], collapsed: ['b'] })
  );
  api.list.mockResolvedValue({
    available: true,
    projects: projects.map((project) => ({ ...project, navigationGroupId: 'a' }))
  });
  api.sessions.mockImplementation(async (id: string) => ({
    sessions: [
      {
        id: `session-${id}`,
        title: `会话${id}`,
        lifecycle: 'open',
        revision: 1,
        updatedAt: '2026-10-22'
      }
    ]
  }));
  render(
    <MemoryRouter>
      <ProjectNavigation onOpen={() => {}} activeProjectId="b" activeId="session-b" />
    </MemoryRouter>
  );
  const child = await screen.findByRole('link', { name: '会话b' });
  expect(child.getAttribute('aria-current')).toBe('page');
  const activeRow = child
    .closest('.sess-project-tree-item')
    ?.querySelector('.sess-project-tree-row');
  expect(activeRow?.hasAttribute('data-active-session')).toBe(true);
  expect(activeRow?.hasAttribute('data-selected')).toBe(false);
  const pinned = within(screen.getByRole('region', { name: '置顶项目' }));
  const projectButton = pinned.getByRole('button', { name: '项目a' });
  expect(pinned.getByRole('link', { name: '会话b' })).toBe(child);
  expect(projectButton.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getAllByRole('button', { name: '项目a' })).toHaveLength(1);

  fireEvent.click(projectButton);
  // Folding leaves children mounted only for the collapse ease; wait out the
  // unmount before re-expanding.
  await waitFor(() => expect(pinned.queryByRole('link', { name: '会话b' })).toBeNull());
  fireEvent.click(projectButton);
  expect(await pinned.findByRole('link', { name: '会话b' })).toBeTruthy();
});
it('reports a grouped member load failure instead of silently showing an incomplete group', async () => {
  localStorage.setItem(
    'keeco.project.navigation.personal:owner',
    JSON.stringify({ expanded: ['a'] })
  );
  api.list.mockResolvedValue({
    available: true,
    projects: projects.map((project) => ({ ...project, navigationGroupId: 'a' }))
  });
  api.sessions.mockImplementation(async (id: string) => {
    if (id === 'b') throw new Error('目录会话读取失败');
    return { sessions: [] };
  });
  nav();
  expect((await screen.findByRole('alert')).textContent).toContain('目录会话读取失败');
  expect(screen.queryByText('暂无会话')).toBeNull();
});
it('closes a project whose sessions are denied instead of offering a pointless retry', async () => {
  localStorage.setItem(
    'keeco.project.navigation.personal:owner',
    JSON.stringify({ expanded: ['a', 'b'] })
  );
  api.sessions.mockImplementation(async () => {
    throw new ApiError(403, 'forbidden');
  });
  nav();
  const summary = await screen.findByText('有 2 项内容加载失败');
  const alert = screen.getByRole('alert');
  fireEvent.click(summary);
  expect(within(alert).getByText('项目a 的会话')).toBeTruthy();
  expect(within(alert).getByText('项目b 的会话')).toBeTruthy();
  expect(within(alert).getAllByText('无法查看此项目的会话')).toHaveLength(2);
  expect(within(alert).queryByRole('button', { name: '重试' })).toBeNull();
  expect(screen.queryByText('暂无会话')).toBeNull();
});
it('withdraws read failures for collapsed projects and retries only the expanded project', async () => {
  localStorage.setItem(
    'keeco.project.navigation.personal:owner',
    JSON.stringify({ expanded: ['a', 'b'] })
  );
  api.sessions.mockRejectedValue(new Error('暂时无法连接'));
  nav();
  await screen.findByText('有 2 项内容加载失败');
  fireEvent.click(screen.getByRole('button', { name: '项目a' }));
  await waitFor(() => expect(screen.queryByText('项目a 的会话')).toBeNull());
  expect(within(screen.getByRole('alert')).getByText('项目b 的会话')).toBeTruthy();
  api.sessions.mockClear().mockResolvedValue({ sessions: [] });
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(api.sessions.mock.calls.map(([id]) => id)).toEqual(['b']);
});

it('drops a session into a project with a fresh revision without touching its draft or attachments', async () => {
  saveSessionDraft('owner', 'session:old', '未发送的内容');
  const refs = [
    { fileId: 'uploaded-file', name: '说明.txt', mimeType: 'text/plain', sizeBytes: 10 }
  ];
  saveSessionAttachmentRefs('owner', 'session:old', refs);
  nav();
  const row = (await screen.findByRole('button', { name: '项目a' })).closest(
    '.sess-project-tree-row'
  )!;
  fireEvent.drop(row, { dataTransfer: transfer(SESSION_DRAG_TYPE, 'old') });
  await waitFor(() => expect(api.assign).toHaveBeenCalledWith('old', 'a', 12));
  expect(screen.queryByText('会话已归入「项目a」')).toBeNull();
  expect(loadSessionDraft('owner', 'session:old')).toBe('未发送的内容');
  expect(loadSessionAttachmentRefs('owner', 'session:old')).toEqual(refs);
});
it('retains project section collapse across rerenders', async () => {
  const view = nav();
  await screen.findByRole('button', { name: '项目a' });
  const toggle = screen.getByRole('button', { name: '全部项目' });
  fireEvent.click(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByRole('button', { name: '项目a' })).toBeNull();
  fireEvent.click(toggle);
  expect(screen.getByRole('button', { name: '项目a' })).toBeTruthy();
  fireEvent.click(toggle);
  view.rerender(
    <MemoryRouter>
      <ProjectNavigation onOpen={() => {}} />
    </MemoryRouter>
  );
  expect(screen.queryByRole('button', { name: '项目a' })).toBeNull();
});
it('ignores files and another account’s drag and explains rejected assignments', async () => {
  api.assign.mockRejectedValue(new Error('当前任务未结束'));
  nav();
  const row = (await screen.findByRole('button', { name: '项目a' })).closest(
    '.sess-project-tree-row'
  )!;
  fireEvent.drop(row, { dataTransfer: transfer(SESSION_DRAG_TYPE, 'old', 'another:owner') });
  fireEvent.drop(row, { dataTransfer: { types: ['Files'], getData: () => '' } });
  expect(api.detail).not.toHaveBeenCalled();
  fireEvent.drop(row, { dataTransfer: transfer(SESSION_DRAG_TYPE, 'old') });
  expect((await screen.findByRole('alert')).textContent).toContain('当前任务未结束');
  expect(api.changed).not.toHaveBeenCalled();
});
it('persists project drag order and restores it when the sidebar remounts', async () => {
  const fixture = nav();
  const row = (await screen.findByRole('button', { name: '项目a' })).closest(
    '.sess-project-tree-row'
  )!;
  fireEvent.drop(row, { dataTransfer: transfer(PROJECT_DRAG_TYPE, 'b') });
  expect(
    JSON.parse(localStorage.getItem('keeco.project.navigation.personal:owner')!)
  ).toMatchObject({ sort: 'manual', order: ['b', 'a'] });
  fixture.unmount();
  nav();
  await screen.findByRole('button', { name: '项目b' });
  const names = [...document.querySelectorAll('.sess-project-tree-name')].map(
    (node) => node.textContent
  );
  expect(names).toEqual(['项目b', '项目a']);
  expect(api.assign).not.toHaveBeenCalled();
});
it('supports keyboard-accessible project move commands', async () => {
  nav();
  fireEvent.click(await screen.findByRole('button', { name: '项目b 的更多操作' }));
  const reorder = await screen.findByText('调整项目顺序');
  fireEvent.mouseEnter(reorder);
  fireEvent.click(await screen.findByRole('menuitem', { name: '上移项目' }));
  expect(
    [...document.querySelectorAll('.sess-project-tree-name')].map((node) => node.textContent)
  ).toEqual(['项目b', '项目a']);
});
it('resolves pinned sessions outside the recent page and retains pins after a read failure', async () => {
  localStorage.setItem('keeco.session.pins.personal:owner', JSON.stringify(['old']));
  const fixture = render(
    <MemoryRouter>
      <PinnedSessions activeId="old" reload={0} onOpen={() => {}} />
    </MemoryRouter>
  );
  const pin = await screen.findByRole('link', { name: '很早的会话' });
  expect(pin.getAttribute('aria-current')).toBe('page');
  api.detail.mockRejectedValue(new Error('offline'));
  fixture.rerender(
    <MemoryRouter>
      <PinnedSessions activeId="old" reload={1} onOpen={() => {}} />
    </MemoryRouter>
  );
  await screen.findByText(/会话暂不可用/);
  expect(JSON.parse(localStorage.getItem('keeco.session.pins.personal:owner')!)).toEqual(['old']);
  // The failed pin stays listed in place; its unpin control sits beside it.
  fireEvent.click(
    within(screen.getByRole('region', { name: '置顶会话' })).getByRole('button', {
      name: '取消置顶'
    })
  );
  expect(screen.queryByRole('region', { name: '置顶会话' })).toBeNull();
});

it('opens a project context menu and pinned project menu without navigating', async () => {
  nav();
  const project = await screen.findByRole('button', { name: '项目a' });
  fireEvent.contextMenu(project);
  await screen.findByRole('menuitem', { name: '重命名项目' });
  fireEvent.click(screen.getByRole('menuitem', { name: '置顶项目' }));
  const pinned = within(screen.getByRole('region', { name: '置顶项目' }));
  fireEvent.keyDown(pinned.getByRole('button', { name: '项目a' }), { key: 'F10', shiftKey: true });
  fireEvent.click(await screen.findByRole('menuitem', { name: '取消置顶' }));
  expect(screen.queryByRole('region', { name: '置顶项目' })).toBeNull();
});

it('opens mobile projects in place and keeps the authoritative new-session destination', async () => {
  viewport.compact = true;
  nav();
  const project = await screen.findByRole('button', { name: '项目a' });
  expect(project.getAttribute('aria-expanded')).toBe('false');
  expect(api.sessions).not.toHaveBeenCalled();
  fireEvent.click(project);
  await waitFor(() => expect(api.pages).toHaveBeenCalledWith({ projectIds: ['a'] }));
  expect(project.getAttribute('aria-expanded')).toBe('true');
  const item = project.closest('.sess-project-tree-item')!;
  await waitFor(() => expect(item.querySelector('.sess-project-children')).toBeNull());
  expect(screen.getByRole('link', { name: '在 项目a 中新建会话' }).getAttribute('href')).toBe(
    '/session?project=a&compose=1'
  );
  fireEvent.click(project);
  expect(project.getAttribute('aria-expanded')).toBe('false');
});

it('keeps an incomplete page available for explicit retry and appends without losing earlier rows', async () => {
  localStorage.setItem(
    'keeco.project.navigation.personal:owner',
    JSON.stringify({ expanded: ['a'] })
  );
  api.list.mockResolvedValue({ available: true, projects: [projects[0]] });
  const cursor = { id: 'cursor', updatedAt: '2026-10-29T01:00:00Z' };
  api.pages.mockResolvedValueOnce({
    ok: true,
    sessions: [
      {
        id: 'first',
        projectId: 'a',
        title: '第一条会话',
        lifecycle: 'open',
        revision: 1,
        updatedAt: cursor.updatedAt
      }
    ],
    nextCursor: cursor
  });
  api.pages.mockRejectedValueOnce(new Error('临时读取失败'));
  api.pages.mockResolvedValueOnce({
    ok: true,
    sessions: [
      {
        id: 'last',
        projectId: 'a',
        title: '后续会话',
        lifecycle: 'open',
        revision: 1,
        updatedAt: cursor.updatedAt
      }
    ]
  });
  nav();
  await screen.findByRole('link', { name: '第一条会话' });
  fireEvent.click(screen.getByRole('button', { name: '显示更多会话' }));
  await screen.findByText('临时读取失败');
  expect(screen.getByRole('link', { name: '第一条会话' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await screen.findByRole('link', { name: '后续会话' });
  expect(screen.getByRole('link', { name: '第一条会话' })).toBeTruthy();
  expect(api.pages.mock.calls.slice(1).map((call) => call[0])).toEqual([
    { projectIds: ['a'], before: cursor },
    { projectIds: ['a'], before: cursor }
  ]);
  expect(screen.queryByRole('button', { name: '显示更多会话' })).toBeNull();
});
it('folds a project row through the spanning toggle: same hit area as the hover fill, inert during the ease', async () => {
  localStorage.setItem(
    'keeco.project.navigation.personal:owner',
    JSON.stringify({ expanded: ['a'] })
  );
  api.sessions.mockImplementation(async (id: string) => ({
    sessions: [
      {
        id: `session-${id}`,
        title: `会话${id}`,
        lifecycle: 'open',
        revision: 1,
        updatedAt: '2026-10-21'
      }
    ]
  }));
  nav();
  const toggle = await screen.findByRole('button', { name: '项目a' });
  await screen.findByRole('link', { name: '会话a' });
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(toggle.querySelector('.sess-project-tree-chevron')).toBeTruthy();
  const item = toggle.closest('.sess-project-tree-item')!;
  const wrapper = () => item.querySelector<HTMLElement>('.sess-project-children')!;
  const clip = (): HTMLElement | null =>
    wrapper()?.querySelector<HTMLElement>('.sess-project-children-clip') ?? null;
  expect(wrapper()?.hasAttribute('data-open')).toBe(true);
  expect(clip()?.hasAttribute('inert')).toBe(false);

  vi.useFakeTimers();
  try {
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(wrapper()?.hasAttribute('data-open')).toBe(false);
    // Children stay mounted for the collapse ease but leave the interactive tree.
    expect(clip()?.hasAttribute('inert')).toBe(true);
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(item.querySelector('.sess-project-children')).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(wrapper()?.hasAttribute('data-open')).toBe(true);
    expect(clip()?.hasAttribute('inert')).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it('declares the fold affordances in styles: toggle-scoped hover, grid ease, chevron rotation', () => {
  const css = readFileSync(resolve(process.cwd(), 'app/session/projects.css'), 'utf8');
  // Hover fill follows the toggle hit area, never the bare row or selected block.
  expect(css).toContain(':has(.sess-project-tree-name:is(:hover, :focus-visible))');
  expect(css).not.toContain('.sess-project-tree-row:hover {');
  // Parent rows with an active child get a weak bar without competing with selected rows.
  expect(css).toContain('.sess-project-tree-row[data-active-session]');
  // Resting and hover states stay neutral; selection owns the primary soft block.
  expect(css).toContain('color-mix(in srgb, var(--keeco-color-text-body) 8%, transparent)');
  // Two-way fold: grid track eases 0fr↔1fr and the chevron rotates 90° when open.
  expect(css).toContain('grid-template-rows: 0fr');
  expect(css).toContain('.sess-project-children[data-open]');
  expect(css).toContain(".sess-project-tree-name[aria-expanded='true'] .sess-project-tree-chevron");
  expect(css).toContain('rotate: 90deg');
  expect(css).toContain('transition: grid-template-rows 180ms ease-out');
  expect(css).toContain('@media (prefers-reduced-motion: no-preference)');
});
