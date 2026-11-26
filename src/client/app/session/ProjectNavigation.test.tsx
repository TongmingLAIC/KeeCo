import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ProjectNavigation } from './ProjectNavigation';

const projectApiMock = vi.hoisted(() => ({ listProjects: vi.fn() }));
const readPageMock = vi.hoisted(() => ({ readProjectSessionPage: vi.fn() }));
vi.mock('@keeco/plugins/projects/client/projectApi', () => ({
  listProjects: projectApiMock.listProjects,
  projectManagementHref: (id: string) => '/projects?project=' + id,
  projectHref: (id: string) => `/session?project=${id}`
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
  readPageMock.readProjectSessionPage.mockReset();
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

it('uses distinct project icons for expanded and collapsed rows', async () => {
  projectApiMock.listProjects.mockResolvedValue({ available: true, projects: [project] });
  readPageMock.readProjectSessionPage.mockResolvedValue(page([entry('s1', '会话一')]));
  mount(0);

  expect(await screen.findByText('会话一')).toBeTruthy();
  const projectLink = screen.getByRole('link', { name: '示例项目' });
  const projectSymbol = () => projectLink.querySelector('svg.keeco-project-icon');
  expect(projectSymbol()?.getAttribute('data-state')).toBe('expanded');
  fireEvent.click(screen.getByRole('button', { name: '收起项目 示例项目' }));
  expect(
    screen.getByRole('button', { name: '展开项目 示例项目' }).getAttribute('aria-expanded')
  ).toBe('false');
  expect(projectSymbol()?.getAttribute('data-state')).toBe('collapsed');

  fireEvent.click(screen.getByRole('button', { name: '展开项目 示例项目' }));
  expect(await screen.findByText('会话一')).toBeTruthy();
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

  fireEvent.mouseEnter(await screen.findByRole('link', { name }));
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
