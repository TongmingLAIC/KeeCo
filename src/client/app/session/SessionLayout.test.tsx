import { useEffect, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  BrowserRouter,
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useOutletContext
} from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SessionLayout from './SessionLayout';
import { WorkspaceMobileNav } from '../workspace/WorkspaceMobileNav';
import { type SessionLayoutContext, useSharedSessionLayout } from './SessionLayoutContext';
import type { RemoteSessionGroup } from '../plugins/sessionPeers';
import { ApiError } from '@keeco/shared/api';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import {
  resetNativeRouteBackBaselineForTest,
  useNativeBackIntentController
} from '../../shared/hooks/useNativeBackIntent';
const appearance = vi.hoisted(() => ({ style: 'ios', compact: true }));
const historyData = vi.hoisted(() => ({
  title: '测试会话',
  scheduledTask: false,
  occurrences: [] as Array<{ id: string; scheduledAt: string; inputPreview?: string }>,
  waiting: [] as string[],
  reads: 0,
  error: null as Error | null,
  directoryAvailable: false,
  directoryReads: 0,
  remoteGroups: [] as RemoteSessionGroup[],
  nextCursor: undefined as string | undefined,
  pageCursors: [] as string[]
}));
vi.mock('@keeco/plugins/connections/client/usePeerSessionDirectory', () => ({
  usePeerSessionDirectory: () => ({
    available: true,
    enabled: true,
    data: { groups: historyData.remoteGroups }
  })
}));
vi.mock('@keeco/plugins/projects/client/projectApi', async (original) => ({
  ...(await original<typeof import('@keeco/plugins/projects/client/projectApi')>()),
  listProjects: async () => {
    historyData.directoryReads++;
    return { available: historyData.directoryAvailable, projects: [] };
  }
}));
vi.mock('../../shared/hooks/useMobileForm', () => ({
  useMobileForm: () => appearance.compact
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ status: 'authenticated', user: { id: 'test', tenantId: 'test' } })
}));
vi.mock('@keeco/shared/auth/authChallengeContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/auth/authChallengeContext')>();
  return { ...actual, useAuthChallenge: () => ({ requestLogin: vi.fn() }) };
});

vi.mock('./sessionApi', () => ({
  listSessions: async (options?: { runningOnly?: boolean; cursor?: string }) => {
    if (options?.runningOnly)
      return {
        sessions: historyData.waiting.map((id) => ({
          id,
          title: historyData.title,
          liveRun: { runId: id, status: 'waiting' }
        }))
      };
    if (options?.cursor) historyData.pageCursors.push(options.cursor);
    historyData.reads++;
    if (historyData.error) throw historyData.error;
    return {
      nextCursor: options?.cursor ? undefined : historyData.nextCursor,
      sessions: historyData.occurrences.length
        ? historyData.occurrences.map((run) => ({
            ...run,
            title: historyData.title,
            scheduledTask: true,
            scheduledTaskId: 'task-1',
            scheduledTaskName: historyData.title,
            updatedAt: '2026-11-18',
            lifecycle: 'open'
          }))
        : [
            {
              id: options?.cursor ?? 'one',
              title: historyData.title,
              scheduledTask: historyData.scheduledTask,
              updatedAt: '2026-10-04',
              lifecycle: 'open'
            }
          ]
    };
  }
}));
function Content() {
  const { toggleHistory, openProjectFiles, setProjectFilesOpener, reportWorkspaceOpen } =
    useOutletContext<SessionLayoutContext>();
  const [project, setProject] = useState('');
  useEffect(() => {
    setProjectFilesOpener?.((_id, name) => setProject(name));
    return () => setProjectFilesOpener?.(undefined);
  }, [setProjectFilesOpener]);
  return (
    <>
      <button onClick={() => openProjectFiles?.('project', '代码项目')}>浏览项目文件</button>
      {project && (
        <div role="tabpanel" aria-label="项目文件">
          {project}
        </div>
      )}
      <button onClick={toggleHistory}>打开历史</button>
      <button onClick={() => reportWorkspaceOpen?.(true)}>打开标签页</button>
      <button onClick={() => reportWorkspaceOpen?.(false)}>收起标签页</button>
      <textarea
        aria-label="局部编辑器"
        onKeyDown={(event) => {
          if ((event.ctrlKey || event.metaKey) && event.key === 'k') {
            event.preventDefault();
            event.stopPropagation();
          }
        }}
      />
    </>
  );
}
function Fixture({
  initialEntry = '/session',
  reconnect
}: { initialEntry?: string; reconnect?: () => void } = {}) {
  const content = (
    <>
      {reconnect && <LoadFailure primary title="会话连接已中断" onRetry={reconnect} />}
      <Content />
    </>
  );
  return (
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route element={<SessionLayout />}>
          <Route path="/session" element={content} />
          <Route path="/session/:id" element={content} />
        </Route>
      </Routes>
    </MemoryRouter>
  );
}

/** Mounts the real back-intent subscription once, as the workspace host does. */
function BackControllerProbe() {
  useNativeBackIntentController();
  return null;
}
afterEach(() => {
  cleanup();
  appearance.style = 'ios';
  appearance.compact = true;
  historyData.title = '测试会话';
  historyData.scheduledTask = false;
  historyData.occurrences = [];
  historyData.waiting = [];
  historyData.reads = 0;
  historyData.error = null;
  historyData.directoryAvailable = false;
  historyData.directoryReads = 0;
  historyData.remoteGroups = [];
  historyData.nextCursor = undefined;
  historyData.pageCursors = [];
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.removeItem('keeco.session.history-width');
  localStorage.removeItem('keeco.session.pins.test:test');
  backHarness.calls = [];
  backHarness.listeners = [];
});

it.each([false, true])(
  'shows one workspace notice and retries connection, history and projects together (compact=%s)',
  async (compact) => {
    appearance.compact = compact;
    historyData.error = new ApiError(503, 'unavailable');
    const reconnect = vi.fn();
    const view = render(<Fixture initialEntry="/session/one" />);
    const notice = await screen.findByRole('alert');
    expect(within(notice).getByText('部分内容暂时无法加载')).toBeTruthy();
    view.rerender(<Fixture initialEntry="/session/one" reconnect={reconnect} />);
    if (compact) fireEvent.click(screen.getByRole('button', { name: '打开历史' }));
    const sidebar = within(await screen.findByRole('navigation', { name: '会话历史' }));
    expect(screen.getAllByRole('alert')).toEqual([notice]);
    expect(sidebar.queryByRole('alert')).toBeNull();
    expect(within(notice).getByText('会话连接已中断')).toBeTruthy();
    expect(notice.querySelector('details')).toBeNull();
    expect(historyData.directoryReads).toBe(1);
    historyData.error = null;
    fireEvent.click(within(notice).getByRole('button', { name: '重试' }));
    expect(reconnect).toHaveBeenCalledOnce();
    const active = await sidebar.findByRole('link', { name: '测试会话' });
    expect(active.getAttribute('aria-current')).toBe('page');
    view.rerender(<Fixture initialEntry="/session/one" />);
    await within(notice).findByText('项目暂不可用，请重试。');
    historyData.directoryAvailable = true;
    fireEvent.click(within(notice).getByRole('button', { name: '重试' }));
    await sidebar.findByText('暂无项目');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(sidebar.getByRole('link', { name: '测试会话' })).toBe(active);
    expect(historyData.reads).toBe(2);
    expect(historyData.directoryReads).toBe(3);
  }
);

it.each([false, true])(
  'retries history pagination in place at its failed cursor (compact=%s)',
  async (compact) => {
    appearance.compact = compact;
    historyData.directoryAvailable = true;
    historyData.nextCursor = 'older';
    render(<Fixture initialEntry="/session/one" />);
    if (compact) fireEvent.click(screen.getByRole('button', { name: '打开历史' }));
    const active = await screen.findByRole('link', { name: '测试会话' });
    historyData.error = new ApiError(503, 'unavailable');
    fireEvent.click(screen.getByRole('button', { name: '显示更多会话' }));
    const sidebar = screen.getByRole('navigation', { name: '会话历史' });
    const notice = await within(sidebar).findByRole('alert');
    expect(active.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getAllByRole('alert')).toEqual([notice]);
    historyData.error = null;
    historyData.title = '较早的会话';
    fireEvent.click(within(notice).getByRole('button', { name: '重试' }));
    await screen.findByRole('link', { name: '较早的会话' });
    expect(screen.getByRole('link', { name: '测试会话' })).toBe(active);
    expect(historyData.pageCursors).toEqual(['older', 'older']);
    expect(historyData.directoryReads).toBe(1);
  }
);

it('keeps a pending history expansion across a refresh and uses its fresh cursor', async () => {
  appearance.compact = false;
  historyData.directoryAvailable = true;
  historyData.nextCursor = 'older';
  render(<Fixture initialEntry="/session/one" />);
  const active = await screen.findByRole('link', { name: '测试会话' });
  fireEvent.click(screen.getByRole('button', { name: '显示更多会话' }));
  historyData.nextCursor = 'fresh';
  act(() => window.dispatchEvent(new Event('focus')));
  await waitFor(() => expect(historyData.pageCursors).toEqual(['older', 'fresh']));
  const links = await screen.findAllByRole('link', { name: '测试会话' });
  expect(links).toHaveLength(2);
  expect(links[0]).toBe(active);
  expect(links[1]?.getAttribute('href')).toContain('/session/fresh');
  expect(screen.queryByRole('button', { name: '显示更多会话' })).toBeNull();
});

it('refreshes all expanded history pages and drops entries no longer returned', async () => {
  appearance.compact = false;
  historyData.directoryAvailable = true;
  historyData.nextCursor = 'older';
  render(<Fixture initialEntry="/session/one" />);
  await screen.findByRole('link', { name: '测试会话' });
  historyData.title = '较早的会话';
  fireEvent.click(screen.getByRole('button', { name: '显示更多会话' }));
  const older = await screen.findByRole('link', { name: '较早的会话' });
  historyData.title = '已更新';
  act(() => window.dispatchEvent(new Event('focus')));
  expect(await screen.findAllByRole('link', { name: '已更新' })).toHaveLength(2);
  expect(historyData.pageCursors).toEqual(['older', 'older']);
  expect(older.isConnected).toBe(true);
  historyData.nextCursor = undefined;
  act(() => window.dispatchEvent(new Event('keeco-session-metadata-changed')));
  await waitFor(() => expect(older.isConnected).toBe(false));
});

it.each([403, 404])(
  'clears inaccessible history on HTTP %s and restores it on successful reload',
  async (status) => {
    appearance.compact = false;
    historyData.directoryAvailable = true;
    render(<Fixture />);
    await screen.findByText('测试会话');
    historyData.error = new ApiError(status, 'unavailable');
    act(() => window.dispatchEvent(new Event('focus')));
    await screen.findByText('历史记录读取失败');
    expect(screen.queryByText('测试会话')).toBeNull();
    historyData.error = null;
    act(() => window.dispatchEvent(new Event('focus')));
    await screen.findByText('测试会话');
  }
);

it('distinguishes a silent refresh from a manual retry without replacing history or paging', async () => {
  appearance.compact = false;
  historyData.directoryAvailable = true;
  historyData.nextCursor = 'older';
  render(<Fixture />);
  const session = await screen.findByText('测试会话');
  historyData.error = new ApiError(503, 'unavailable');
  act(() => window.dispatchEvent(new Event('focus')));
  expect(screen.queryByText('正在读取会话…')).toBeNull();
  await screen.findByText('历史记录读取失败');
  expect(screen.getByText('测试会话')).toBe(session);
  historyData.error = null;
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(screen.getByText('正在读取会话…').closest('[role="status"]')).toBeTruthy();
  expect(screen.getByRole('button', { name: '显示更多会话' }).getAttribute('aria-busy')).toBe(
    'false'
  );
  expect(screen.getByText('测试会话')).toBe(session);
  await waitFor(() => expect(screen.queryByText('正在读取会话…')).toBeNull());
  expect(historyData.pageCursors).toEqual([]);
});

/** Fake native carrier driving the REAL back-intent receive path. */
const backHarness = vi.hoisted(() => ({
  calls: [] as Array<{ operation: string; payload: Record<string, unknown> | null }>,
  listeners: [] as Array<(event: unknown) => void>
}));

function installBackCarrier(changeHints = false): void {
  const carrier = {
    changeHints,
    request: (envelope: {
      key: string;
      operation: string;
      payload: Record<string, unknown> | null;
    }) => {
      if (envelope.operation === 'navigation.back.consume')
        backHarness.calls.push({ operation: envelope.operation, payload: envelope.payload });
      return Promise.resolve({
        kind: 'result',
        protocol: { major: 1, minor: 4 },
        key: envelope.key,
        result: { acknowledged: true }
      });
    },
    onEvent: (listener: (event: unknown) => void) => {
      backHarness.listeners.push(listener);
      return () => {
        const at = backHarness.listeners.indexOf(listener);
        if (at >= 0) backHarness.listeners.splice(at, 1);
      };
    }
  };
  vi.stubGlobal('__keecoNativeBridge', carrier);
}

/** One DISTINCT physical press = one FRESH host token (v1.4 issuedAt rides). */
function pushHardwareBack(requestId = 'nbk-0123456789abcdef'): void {
  for (const listener of [...backHarness.listeners]) {
    listener({ kind: 'navigation.back', requestId, issuedAt: Date.now() });
  }
}
it('reconciles a background generated title without remounting the editor', async () => {
  vi.useFakeTimers();
  appearance.compact = false;
  historyData.title = '新的会话';
  render(<Fixture />);
  await act(async () => {});
  expect(screen.getByRole('link', { name: '新的会话' })).toBeTruthy();
  const input = screen.getByRole('textbox', { name: '局部编辑器' }) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: '未发送草稿' } });
  historyData.title = '季度复盘计划';
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
  });
  expect(screen.getByRole('link', { name: '季度复盘计划' })).toBeTruthy();
  expect(screen.queryByRole('link', { name: '新的会话' })).toBeNull();
  expect(screen.getByRole('textbox', { name: '局部编辑器' })).toBe(input);
  expect(input.value).toBe('未发送草稿');
});
it('refreshes a placeholder on the native home when a session changes', async () => {
  vi.useFakeTimers();
  installBackCarrier(true);
  historyData.title = '新的会话';
  function Recent() {
    return <span>{useSharedSessionLayout()?.recentHistory?.sessions[0]?.title}</span>;
  }
  render(
    <MemoryRouter>
      <SessionLayout navigation={<span />}>
        <Recent />
      </SessionLayout>
    </MemoryRouter>
  );
  await act(async () => {});
  const reads = historyData.reads;
  expect(reads).toBeGreaterThan(0);
  historyData.title = '已生成的会话标题';
  for (const listener of backHarness.listeners) listener({ kind: 'session.preview' });
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(historyData.reads).toBe(reads);
  for (const listener of backHarness.listeners) listener({ kind: 'session.changed' });
  await act(async () => vi.advanceTimersByTimeAsync(250));
  expect(historyData.reads).toBe(reads + 1);
  expect(screen.getByText('已生成的会话标题')).toBeTruthy();
});
it('uses the mounted session title notification without polling its placeholder', async () => {
  function ActiveContent() {
    const { reportActiveSession, refreshHistory } = useOutletContext<SessionLayoutContext>();
    useEffect(() => {
      reportActiveSession?.({ id: 'one' });
      return () => reportActiveSession?.(null);
    }, [reportActiveSession]);
    return <button onClick={refreshHistory}>更新导航</button>;
  }
  vi.useFakeTimers();
  appearance.compact = false;
  historyData.title = '新的会话';
  render(
    <MemoryRouter initialEntries={['/session/one']}>
      <Routes>
        <Route element={<SessionLayout />}>
          <Route path="/session/:id" element={<ActiveContent />} />
        </Route>
      </Routes>
    </MemoryRouter>
  );
  await act(async () => {});
  const reads = historyData.reads;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(45_000);
  });
  expect(historyData.reads).toBe(reads);
  historyData.title = '来自事件的标题';
  fireEvent.click(screen.getByRole('button', { name: '更新导航' }));
  await act(async () => {});
  expect(screen.getByRole('link', { name: '来自事件的标题' })).toBeTruthy();
  expect(historyData.reads).toBe(reads + 1);
});
it('does not own a separate conversation search or Ctrl+K dialog', async () => {
  appearance.style = 'web';
  appearance.compact = false;
  render(<Fixture />);
  await screen.findByRole('link', { name: '测试会话' });
  fireEvent.keyDown(screen.getByRole('textbox', { name: '局部编辑器' }), {
    key: 'k',
    ctrlKey: true
  });
  expect(screen.queryByRole('dialog', { name: '搜索会话' })).toBeNull();
  fireEvent.keyDown(screen.getByText('打开历史'), { key: 'k', ctrlKey: true });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('button', { name: '搜索会话' })).toBeNull();
});
it('opens a fresh conversation on plain K from the sidebar surface, not from inputs', async () => {
  appearance.style = 'web';
  appearance.compact = false;
  const locationProbe = { where: '/session/one', state: undefined as unknown };
  function LocationProbe() {
    const location = useLocation();
    locationProbe.where = location.pathname;
    locationProbe.state = location.state;
    return null;
  }
  render(
    <MemoryRouter initialEntries={['/session/one']}>
      <Routes>
        <Route element={<SessionLayout />}>
          <Route
            path="/session"
            element={
              <>
                <Content />
                <LocationProbe />
              </>
            }
          />
          <Route path="/session/:id" element={<Content />} />
        </Route>
      </Routes>
    </MemoryRouter>
  );
  await screen.findByRole('link', { name: '测试会话' });
  // The shortcut remains available without a visible K badge.
  expect(
    screen.getByRole('link', { name: '新会话' }).querySelector('.sess-new-session-key')
  ).toBeNull();
  fireEvent.keyDown(screen.getByRole('textbox', { name: '局部编辑器' }), { key: 'k' });
  expect(locationProbe.where).toBe('/session/one');
  fireEvent.keyDown(screen.getByText('打开历史'), { key: 'k' });
  // Parity with the visible 新会话 shortcut: same destination, no host state.
  await waitFor(() => expect(locationProbe.where).toBe('/session'));
  expect(locationProbe.state).toBeNull();
});
it('ignores plain K inside plaintext-only and bare contenteditable surfaces while allowing contenteditable="false"', async () => {
  appearance.style = 'web';
  appearance.compact = false;
  const locationProbe = { where: '/session/one' };
  function EditableSurface() {
    const location = useLocation();
    locationProbe.where = location.pathname;
    return (
      <div>
        <div contentEditable="plaintext-only" suppressContentEditableWarning>
          <span data-testid="plaintext-child">word paragraph</span>
        </div>
        <div
          data-testid="bare-editable"
          ref={(node) => {
            node?.setAttribute('contenteditable', '');
          }}
        >
          bare editable
        </div>
        <div data-testid="non-editable" contentEditable={false}>
          read only
        </div>
      </div>
    );
  }
  render(
    <MemoryRouter initialEntries={['/session/one']}>
      <Routes>
        <Route element={<SessionLayout />}>
          <Route path="/session" element={<EditableSurface />} />
          <Route path="/session/:id" element={<EditableSurface />} />
        </Route>
      </Routes>
    </MemoryRouter>
  );
  await screen.findByRole('link', { name: '测试会话' });

  fireEvent.keyDown(screen.getByTestId('plaintext-child'), { key: 'k' });
  expect(locationProbe.where).toBe('/session/one');

  fireEvent.keyDown(screen.getByTestId('plaintext-child'), { key: 'K' });
  expect(locationProbe.where).toBe('/session/one');

  fireEvent.keyDown(screen.getByTestId('bare-editable'), { key: 'k' });
  expect(locationProbe.where).toBe('/session/one');

  fireEvent.keyDown(screen.getByTestId('non-editable'), { key: 'k' });
  await waitFor(() => expect(locationProbe.where).toBe('/session'));
});
it('keeps plain K working in the unified shell while its navigation owns Ctrl+K', async () => {
  appearance.style = 'web';
  appearance.compact = false;
  const locationProbe = { where: '/session/one', state: undefined as unknown };
  function LocationProbe() {
    const location = useLocation();
    locationProbe.where = location.pathname;
    locationProbe.state = location.state;
    return null;
  }
  render(
    <MemoryRouter initialEntries={['/session/one']}>
      <Routes>
        <Route element={<SessionLayout navigation={<nav aria-label="工作区导航" />} />}>
          <Route
            path="/session"
            element={
              <>
                <Content />
                <LocationProbe />
              </>
            }
          />
          <Route path="/session/:id" element={<Content />} />
        </Route>
        <Route path="/" element={<LocationProbe />} />
      </Routes>
    </MemoryRouter>
  );
  await screen.findByRole('link', { name: '测试会话' });
  // The unified shell mounts WorkspaceNavigation, whose own listener owns
  // Ctrl+K search; this layout must not open a second dialog for it.
  fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true });
  expect(screen.queryByRole('dialog', { name: '搜索会话' })).toBeNull();
  fireEvent.keyDown(document.body, { key: 'k' });
  // Same destination as the visible 新会话 entry in the unified shell.
  await waitFor(() => expect(locationProbe.where).toBe('/'));
  expect(locationProbe.state).toMatchObject({ newConversation: true });
});
it.each(['/?homeDevice=peer', '/session/one?device=peer'])(
  'does not open a local conversation with K on the mobile device route %s',
  (entry) => {
    function LocationProbe() {
      const location = useLocation();
      return <output aria-label="当前位置">{location.pathname + location.search}</output>;
    }
    render(
      <MemoryRouter initialEntries={[entry]}>
        <SessionLayout navigation={<nav />}>
          <LocationProbe />
        </SessionLayout>
      </MemoryRouter>
    );
    fireEvent.keyDown(document.body, { key: 'k' });
    expect(screen.getByLabelText('当前位置').textContent).toBe(entry);
  }
);
it('requires confirmation before a mobile new conversation can discard a home draft', async () => {
  function DraftHome() {
    const layout = useSharedSessionLayout()!;
    const location = useLocation();
    return (
      <button
        onClick={() => {
          layout.reportHomeDraft!(true);
          layout.requestNewSession!();
        }}
      >
        {location.state?.newConversation ? '新会话已打开' : '打开新会话'}
      </button>
    );
  }
  render(
    <MemoryRouter>
      <SessionLayout navigation={<nav />}>
        <DraftHome />
      </SessionLayout>
    </MemoryRouter>
  );
  fireEvent.click(screen.getByRole('button', { name: '打开新会话' }));
  fireEvent.click(await screen.findByRole('button', { name: /取\s*消/ }));
  expect(screen.queryByText('新会话已打开')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '打开新会话' }));
  fireEvent.click(await screen.findByRole('button', { name: '清空并新建' }));
  expect(await screen.findByText('新会话已打开')).toBeTruthy();
});
it('omits the empty remote history toolbar and restores New Session when switching to this device', async () => {
  function Navigation() {
    const layout = useSharedSessionLayout()!;
    return (
      <nav aria-label="工作区导航">
        <button onClick={layout.toggleHistory}>收起历史</button>
        {layout.railDevicePicker}
      </nav>
    );
  }
  appearance.compact = false;
  historyData.remoteGroups = [
    { deviceId: 'peer', pairingId: 'pair', state: 'available', label: '工作电脑', sessions: [] }
  ];
  render(
    <MemoryRouter initialEntries={['/session/one?device=peer']}>
      <SessionLayout navigation={<Navigation />} />
    </MemoryRouter>
  );
  const history = screen.getByRole('navigation', { name: '会话历史' });
  expect(within(history).getByRole('region', { name: '工作电脑的会话' })).toBeTruthy();
  expect(history.querySelector('.sess-history-tools')).toBeNull();

  const rail = screen.getByRole('navigation', { name: '工作区导航' });
  fireEvent.click(within(rail).getByRole('button', { name: '收起历史' }));
  expect(history.getAttribute('aria-hidden')).toBe('true');
  fireEvent.click(within(rail).getByRole('button', { name: /工作电脑/ }));
  const devices = await screen.findByRole('dialog', { name: '设备' });
  fireEvent.click(within(devices).getByRole('button', { name: /当前浏览器/ }));
  expect((await within(history).findByRole('link', { name: '新会话' })).getAttribute('href')).toBe(
    '/'
  );
});
it('groups an unassigned scheduled run with its task icon and independent toggle', async () => {
  appearance.style = 'web';
  appearance.compact = false;
  historyData.scheduledTask = true;
  render(<Fixture />);
  const task = await screen.findByRole('button', { name: '测试会话' });
  expect(task.closest('#scheduled-session-list')).not.toBeNull();
  expect(screen.queryByRole('link', { name: '测试会话' })).toBeNull();
  fireEvent.click(task);
  const link = screen.getByRole('link', { name: '测试会话' });
  fireEvent.click(screen.getByRole('button', { name: '未归入项目' }));
  expect(screen.getByRole('link', { name: '测试会话' })).toBe(link);
  fireEvent.click(screen.getByRole('button', { name: '定时任务运行记录' }));
  expect(screen.queryByRole('link', { name: '测试会话' })).toBeNull();
});
it('links each occurrence of a recurring task to its own dated conversation', async () => {
  appearance.style = 'web';
  appearance.compact = false;
  historyData.title = 'AI 工程周报';
  historyData.occurrences = [
    { id: 'newer', scheduledAt: '2026-11-17T11:30:00.000Z' },
    { id: 'older', scheduledAt: '2026-11-16T11:30:00.000Z' }
  ];
  render(<Fixture />);
  const group = await screen.findByRole('region', { name: '定时任务运行记录' });
  const task = within(group).getByRole('button', { name: 'AI 工程周报' });
  fireEvent.click(task);
  const links = within(group).getAllByRole('link');
  expect(links.map((link) => link.getAttribute('href'))).toEqual([
    '/session/newer',
    '/session/older'
  ]);
  expect(links.map((link) => link.querySelector('time')?.dateTime)).toEqual(
    historyData.occurrences.map((run) => run.scheduledAt)
  );
  expect(links[0]!.textContent).not.toBe(links[1]!.textContent);
  fireEvent.click(task);
  expect(within(group).queryAllByRole('link')).toHaveLength(0);
});
it('shows the five most recent scheduled runs until more are requested', async () => {
  appearance.style = 'web';
  appearance.compact = false;
  historyData.occurrences = Array.from({ length: 7 }, (_, index) => ({
    id: `run-${index}`,
    scheduledAt: `2026-11-${String(17 - index).padStart(2, '0')}T11:30:00.000Z`
  }));
  render(<Fixture />);
  const group = await screen.findByRole('region', { name: '定时任务运行记录' });
  fireEvent.click(within(group).getByRole('button', { name: '测试会话' }));
  expect(within(group).getAllByRole('link')).toHaveLength(5);
  fireEvent.click(within(group).getByRole('button', { name: '显示更多' }));
  expect(within(group).getAllByRole('link')).toHaveLength(7);
  expect(within(group).queryByRole('button', { name: '显示更多' })).toBeNull();
});
it('opens the task of the current run', async () => {
  appearance.compact = false;
  historyData.occurrences = [{ id: 'current', scheduledAt: '2026-11-17T11:30:00.000Z' }];
  render(<Fixture initialEntry="/session/current" />);
  const group = await screen.findByRole('region', { name: '定时任务运行记录' });
  const run = await within(group).findByRole('link');
  expect(run.getAttribute('aria-current')).toBe('page');
});
it('shows on a folded task that one of its runs awaits the user', async () => {
  appearance.compact = false;
  historyData.occurrences = [{ id: 'blocked', scheduledAt: '2026-11-17T11:30:00.000Z' }];
  historyData.waiting = ['blocked'];
  render(<Fixture />);
  const group = await screen.findByRole('region', { name: '定时任务运行记录' });
  expect(within(group).queryByRole('link')).toBeNull();
  expect(
    (await within(group).findByRole('img')).closest('button')?.getAttribute('aria-expanded')
  ).toBe('false');
});
it('collapses unassigned history independently without a separate search entry', async () => {
  appearance.style = 'web';
  appearance.compact = false;
  render(<Fixture />);
  await screen.findByRole('link', { name: '测试会话' });
  const toggle = screen.getByRole('button', { name: '未归入项目' });
  fireEvent.click(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByRole('link', { name: '测试会话' })).toBeNull();
  expect(screen.getByRole('button', { name: '项目与会话' }).getAttribute('aria-expanded')).toBe(
    'true'
  );
  fireEvent.click(toggle);
  expect(screen.getByRole('link', { name: '测试会话' })).toBeTruthy();
  fireEvent.click(toggle);
  expect(screen.queryByRole('button', { name: '搜索会话' })).toBeNull();
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
});

it.each([false, true])(
  'follows workspace visibility only for the desktop history column (compact=%s)',
  async (compact) => {
    appearance.compact = compact;
    render(<Fixture />);
    if (compact) fireEvent.click(screen.getByRole('button', { name: '打开历史' }));
    const history = screen.getByRole('navigation', { name: '会话历史' });
    const link = await within(history).findByRole('link', { name: '测试会话' });
    if (compact) fireEvent.click(screen.getByRole('button', { name: '打开历史' }));
    else link.focus();

    fireEvent.click(screen.getByRole('button', { name: '打开标签页' }));
    expect(screen.queryByRole('navigation', { name: '会话历史' })).toBeNull();
    expect(document.activeElement).not.toBe(link);
    if (!compact) expect(history.hasAttribute('inert')).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: '收起标签页' }));
    if (compact) {
      expect(screen.queryByRole('navigation', { name: '会话历史' })).toBeNull();
    } else {
      expect(screen.getByRole('navigation', { name: '会话历史' })).toBe(history);
      expect(within(history).getByRole('link', { name: '测试会话' })).toBe(link);
      expect(history.hasAttribute('inert')).toBe(false);
    }
  }
);

it.each(['ios', 'android'])(
  'closes the %s drawer after selecting a conversation and restores the content',
  async (style) => {
    appearance.style = style;
    const { container } = render(<Fixture />);
    expect(screen.queryByRole('navigation', { name: '会话历史' })).toBeNull();
    fireEvent.click(screen.getByText('打开历史'));
    const nav = screen.getByRole('navigation', { name: '会话历史' });
    expect(container.querySelector('.sess-main')?.hasAttribute('inert')).toBe(true);
    fireEvent.click(await within(nav).findByRole('link', { name: '测试会话' }));
    await waitFor(() => expect(screen.queryByRole('navigation', { name: '会话历史' })).toBeNull());
    expect(container.querySelector('.sess-main')?.hasAttribute('inert')).toBe(false);
    fireEvent.click(screen.getByText('打开历史'));
    // The compact panel is the shared drawer overlay; its own collapse button
    // (the same single history content) closes it.
    fireEvent.click(screen.getByRole('button', { name: '收起会话历史' }));
    await waitFor(() => expect(screen.queryByRole('navigation', { name: '会话历史' })).toBeNull());
  }
);
it('closes the desktop sidebar when the viewport becomes compact', async () => {
  appearance.style = 'web';
  appearance.compact = false;
  const { rerender } = render(<Fixture />);
  await screen.findByRole('link', { name: '测试会话' });
  appearance.style = 'android';
  appearance.compact = true;
  await act(async () => rerender(<Fixture />));
  expect(screen.queryByRole('navigation', { name: '会话历史' })).toBeNull();
});

it('moves focus out before hiding the compact navigation and restores its trigger', async () => {
  const { container } = render(<Fixture />);
  const trigger = screen.getByRole('button', { name: '打开历史' });
  // Browsers remove focus when the main region becomes inert; jsdom does not.
  const main = container.querySelector<HTMLElement>('.sess-main')!;
  const setMainAttribute = main.setAttribute.bind(main);
  vi.spyOn(main, 'setAttribute').mockImplementation((name, value) => {
    if (
      name === 'inert' &&
      document.activeElement instanceof HTMLElement &&
      main.contains(document.activeElement)
    )
      document.activeElement.blur();
    setMainAttribute(name, value);
  });
  trigger.focus();
  fireEvent.click(trigger);
  const sidebar = container.querySelector<HTMLElement>('.workspace-mobile-sidebar')!;
  const link = await within(sidebar).findByRole('link', { name: '测试会话' });
  link.focus();
  let hidFocusedDescendant = false;
  const setAttribute = sidebar.setAttribute.bind(sidebar);
  vi.spyOn(sidebar, 'setAttribute').mockImplementation((name, value) => {
    if (name === 'aria-hidden' && value === 'true')
      hidFocusedDescendant = sidebar.contains(document.activeElement);
    setAttribute(name, value);
  });
  fireEvent.keyDown(link, { key: 'Escape' });
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  expect(hidFocusedDescendant).toBe(false);
});

it.each([true, false])(
  'shows authorized drawer entries and display-only labels when home is active: %s',
  async (home) => {
    installBackCarrier();
    function OpenHistory() {
      const layout = useSharedSessionLayout()!;
      return <button onClick={layout.toggleHistory}>打开侧栏</button>;
    }
    historyData.directoryAvailable = true;
    historyData.title = '新的会话';
    historyData.occurrences = Array.from({ length: 5 }, (_, index) => ({
      id: `row-${index}`,
      scheduledAt: '2026-11-18T10:00:00Z',
      inputPreview: `**发布检查 ${index}**`
    }));
    render(
      <MemoryRouter initialEntries={[home ? '/' : '/files']}>
        <SessionLayout
          historyAvailable={home}
          navigation={
            <WorkspaceMobileNav entries={[]} surfaces={[]} activateApplication={vi.fn()} />
          }
        >
          <OpenHistory />
        </SessionLayout>
      </MemoryRouter>
    );
    fireEvent.click(screen.getByRole('button', { name: '打开侧栏' }));
    const recent = within(await screen.findByRole('navigation', { name: '会话历史' }));
    const last = await recent.findByRole('link', { name: /发布检查 4/ });
    expect(last.getAttribute('href')).toBe('/session/row-4');
    expect(recent.getAllByRole('link')).toHaveLength(5);
    expect(recent.queryByText('新的会话')).toBeNull();
    historyData.error = new ApiError(403, 'revoked');
    act(() => window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(recent.queryByRole('link', { name: /发布检查 4/ })).toBeNull());
  }
);

it('opens the existing project navigation for the application entry on compact screens', async () => {
  render(<Fixture initialEntry="/session?navigation=projects" />);
  const history = await screen.findByRole('navigation', { name: '会话历史' });
  expect(within(history).getByRole('region', { name: '项目与会话' })).toBeTruthy();
  expect(
    within(history).getByRole('button', { name: '项目与会话' }).getAttribute('aria-expanded')
  ).toBe('true');
});

it('pins a drawer row in place and keeps navigation inert during a long-press selection', async () => {
  installBackCarrier();
  historyData.directoryAvailable = true;
  historyData.occurrences = ['first', 'second'].map((id) => ({
    id,
    scheduledAt: '2026-11-18T10:00:00Z'
  }));
  function Trigger() {
    const layout = useSharedSessionLayout()!;
    return <button onClick={layout.toggleHistory}>打开侧栏</button>;
  }
  render(
    <MemoryRouter>
      <SessionLayout
        navigation={<WorkspaceMobileNav entries={[]} surfaces={[]} activateApplication={vi.fn()} />}
      >
        <Trigger />
      </SessionLayout>
    </MemoryRouter>
  );
  fireEvent.click(screen.getByRole('button', { name: '打开侧栏' }));
  const drawer = within(await screen.findByRole('navigation', { name: '会话历史' }));
  const links = await drawer.findAllByRole('link');
  const pointer = (type: string, x: number) => {
    const event = new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX: x,
      clientY: 200
    });
    Object.defineProperties(event, { pointerId: { value: 1 }, pointerType: { value: 'touch' } });
    fireEvent(links[1], event);
  };
  pointer('pointerdown', 100);
  pointer('pointermove', 170);
  pointer('pointerup', 170);
  fireEvent.click(drawer.getByRole('button', { name: /置\s*顶/ }));
  expect(drawer.getAllByRole('link')[0]).toBe(links[1]);
  vi.useFakeTimers();
  pointer('pointerdown', 100);
  act(() => vi.advanceTimersByTime(550));
  expect(screen.getByText('已选 1 项')).toBeTruthy();
  expect(screen.getByPlaceholderText('搜索项目或会话').closest('[inert]')).toBeTruthy();
  expect(screen.queryByRole('link', { name: '设置' })).toBeNull();
  expect(drawer.getAllByRole('checkbox', { checked: true })).toHaveLength(1);
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(drawer.queryByRole('checkbox')).toBeNull();
  expect(screen.getByRole('link', { name: '设置' })).toBeTruthy();
});

it('hardware back closes the compact history drawer through its own owner', async () => {
  appearance.style = 'android';
  installBackCarrier();
  const { container } = render(
    <>
      <BackControllerProbe />
      <Fixture />
    </>
  );
  fireEvent.click(screen.getByText('打开历史'));
  await screen.findByRole('navigation', { name: '会话历史' });
  expect(container.querySelector('.sess-main')?.hasAttribute('inert')).toBe(true);
  await act(async () => {
    pushHardwareBack();
  });
  // The drawer closed through the same setHistoryOpen its close affordance
  // uses, and the typed reply reported the press consumed.
  await waitFor(() => expect(screen.queryByRole('navigation', { name: '会话历史' })).toBeNull());
  expect(container.querySelector('.sess-main')?.hasAttribute('inert')).toBe(false);
  await vi.waitFor(() => expect(backHarness.calls).toHaveLength(1));
  expect(backHarness.calls[0]?.payload).toEqual({
    requestId: 'nbk-0123456789abcdef',
    consumed: true
  });
});

it('opens project files in the content host without replacing project/session navigation', async () => {
  appearance.compact = false;
  render(<Fixture />);
  await screen.findByRole('link', { name: '测试会话' });
  fireEvent.click(screen.getByRole('button', { name: '浏览项目文件' }));
  const history = screen.getByRole('navigation', { name: '会话历史' });
  expect(within(history).getByRole('link', { name: '测试会话' })).toBeTruthy();
  expect(within(history).getByRole('button', { name: '项目与会话' })).toBeTruthy();
  expect(within(history).queryByRole('tabpanel')).toBeNull();
  expect(screen.getByRole('tabpanel', { name: '项目文件' }).textContent).toBe('代码项目');
});

it('routes native project files through the draft guard without opening the desktop tab', () => {
  installBackCarrier();
  const guard = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
  function Draft() {
    const { setDraftNavigationGuard } = useOutletContext<SessionLayoutContext>();
    useEffect(() => {
      setDraftNavigationGuard?.(guard);
      return () => setDraftNavigationGuard?.(undefined);
    }, [setDraftNavigationGuard]);
    return <Content />;
  }
  function Destination() {
    return <output>{useLocation().search}</output>;
  }
  render(
    <MemoryRouter initialEntries={['/session?project=project&compose=1']}>
      <Routes>
        <Route element={<SessionLayout />}>
          <Route path="/session" element={<Draft />} />
          <Route path="/projects" element={<Destination />} />
        </Route>
      </Routes>
    </MemoryRouter>
  );
  const browse = screen.getByRole('button', { name: '浏览项目文件' });
  fireEvent.click(browse);
  expect(guard).toHaveBeenCalledOnce();
  expect(browse.isConnected).toBe(true);
  expect(screen.queryByRole('tabpanel', { name: '项目文件' })).toBeNull();
  fireEvent.click(browse);
  expect(screen.getByText('?project=project&tab=files')).toBeTruthy();
});

/**
 * Route-level hardware BACK against the REAL browser history. The authority
 * is the EXISTING router: React Router's createBrowserHistory keeps its own
 * entry index in `history.state.idx`, and the app-owned back is "current
 * index above the mount baseline". No key stack approximates it (a REPLACE
 * must not mint a back entry; a deep link must not adopt the tab's older
 * entries; a remount must not forget what the real history still owns).
 */
describe('hardware route back (real browser history authority)', () => {
  /** In-app navigation probes exercising the app's own navigate calls. */
  function NavigateProbe() {
    const navigate = useNavigate();
    return (
      <>
        <button onClick={() => navigate('/session/one')}>推入会话</button>
        <button onClick={() => navigate('/session/two', { replace: true })}>替换会话</button>
      </>
    );
  }

  function LocationProbe() {
    const location = useLocation();
    return <output aria-label="路由地址">{location.pathname}</output>;
  }

  function BrowserFixture({ routeBackRefusal }: { routeBackRefusal?: () => boolean }) {
    return (
      <BrowserRouter>
        <Routes>
          <Route element={<SessionLayout routeBackRefusal={routeBackRefusal} />}>
            <Route path="/session" element={<Content />} />
            <Route path="/session/:id" element={<Content />} />
          </Route>
        </Routes>
        <NavigateProbe />
        <LocationProbe />
      </BrowserRouter>
    );
  }

  function currentPath(): string {
    return screen.getByLabelText('路由地址').textContent;
  }

  afterEach(() => {
    // Forget the captured baseline so the next test's mount re-arms it, and
    // drop any state.idx the router wrote onto the shared jsdom history.
    resetNativeRouteBackBaselineForTest();
    window.history.pushState(null, '', '/');
  });

  it('a REPLACE at the session root owns NO back entry (no phantom back)', async () => {
    appearance.style = 'android';
    window.history.replaceState({}, '', '/session');
    installBackCarrier();
    render(
      <>
        <BackControllerProbe />
        <BrowserFixture />
      </>
    );
    // The app REPLACES within its own root entry (idx unchanged): the press
    // must report unconsumed — the platform default back stays native's.
    await act(async () => {
      fireEvent.click(screen.getByText('替换会话'));
    });
    expect(currentPath()).toBe('/session/two');
    await act(async () => {
      pushHardwareBack();
    });
    await vi.waitFor(() => expect(backHarness.calls).toHaveLength(1));
    expect(backHarness.calls[0]?.payload?.consumed).toBe(false);
    expect(currentPath()).toBe('/session/two'); // nothing was popped
  });

  it('push → replace → back pops exactly once to the pushed entry, then unconsumed', async () => {
    appearance.style = 'android';
    window.history.replaceState({}, '', '/session');
    installBackCarrier();
    render(
      <>
        <BackControllerProbe />
        <BrowserFixture />
      </>
    );
    await act(async () => {
      fireEvent.click(screen.getByText('推入会话'));
    });
    await act(async () => {
      fireEvent.click(screen.getByText('替换会话'));
    });
    expect(currentPath()).toBe('/session/two');
    // ONE press pops the single owned entry — the REPLACE rewrote the pushed
    // entry itself, so one back lands on the pre-push root, consumed:true;
    // never a double pop, never a phantom second entry.
    await act(async () => {
      pushHardwareBack('nbk-fedcba9876543210');
    });
    await vi.waitFor(() =>
      expect(backHarness.calls[0]?.payload).toEqual({
        requestId: 'nbk-fedcba9876543210',
        consumed: true
      })
    );
    await waitFor(() => expect(currentPath()).toBe('/session'));
    // Below the baseline there is no app-owned entry left: unconsumed.
    await act(async () => {
      pushHardwareBack('nbk-0f0e0d0c0b0a0908');
    });
    await vi.waitFor(() => expect(backHarness.calls[1]?.payload?.consumed).toBe(false));
    expect(currentPath()).toBe('/session');
  });

  it('an initial deep link adopts NO back entry from the pre-existing tab history', async () => {
    appearance.style = 'android';
    // The user had an older entry; the app DEEP-LINKED over it (replace at
    // start): that older entry belongs to the tab, not the app.
    window.history.replaceState({}, '', '/session/one');
    installBackCarrier();
    render(
      <>
        <BackControllerProbe />
        <BrowserFixture />
      </>
    );
    await act(async () => {
      pushHardwareBack();
    });
    await vi.waitFor(() => expect(backHarness.calls[0]?.payload?.consumed).toBe(false));
    expect(currentPath()).toBe('/session/one');
  });

  it('a layout REMOUNT keeps the mount baseline: pushed entries stay owned', async () => {
    appearance.style = 'android';
    window.history.replaceState({}, '', '/session');
    installBackCarrier();
    const view = render(
      <>
        <BackControllerProbe />
        <BrowserFixture />
      </>
    );
    await act(async () => {
      fireEvent.click(screen.getByText('推入会话'));
    });
    // The layout host remounts (route element swap/recreation): the real
    // history still owns the pushed entry, so the press still pops it.
    view.unmount();
    render(
      <>
        <BackControllerProbe />
        <BrowserFixture />
      </>
    );
    expect(currentPath()).toBe('/session/one');
    await act(async () => {
      pushHardwareBack();
    });
    await vi.waitFor(() => expect(backHarness.calls[0]?.payload?.consumed).toBe(true));
    await waitFor(() => expect(currentPath()).toBe('/session'));
  });

  it('a refused routeBackRefusal CONSUMES the press without popping', async () => {
    appearance.style = 'android';
    window.history.replaceState({}, '', '/session');
    installBackCarrier();
    let allowPop = false;
    render(
      <>
        <BackControllerProbe />
        <BrowserFixture routeBackRefusal={() => allowPop} />
      </>
    );
    await act(async () => {
      fireEvent.click(screen.getByText('推入会话'));
    });
    // The host's document-dirty refusal says no: consumed (handled), and the
    // route is NOT popped — the same protection beforeunload gives the web.
    await act(async () => {
      pushHardwareBack();
    });
    await vi.waitFor(() => expect(backHarness.calls[0]?.payload?.consumed).toBe(true));
    expect(currentPath()).toBe('/session/one');
    // Once the refusal clears, the next press pops normally.
    allowPop = true;
    await act(async () => {
      pushHardwareBack('nbk-1122334455667788');
    });
    await vi.waitFor(() => expect(backHarness.calls[1]?.payload?.consumed).toBe(true));
    await waitFor(() => expect(currentPath()).toBe('/session'));
  });
});

function setViewportWidth(width: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
}

it('keeps the standard history width on large displays and adapts on smaller ones', async () => {
  appearance.compact = false;
  const previous = window.innerWidth;
  try {
    render(<Fixture initialEntry="/session/one" />);
    const history = await screen.findByRole('navigation', { name: '会话历史' });
    for (const width of [1512, 1920, 2560]) {
      setViewportWidth(width);
      fireEvent(window, new Event('resize'));
      expect(history.style.width).toBe('315px');
    }
    setViewportWidth(1350);
    fireEvent(window, new Event('resize'));
    expect(history.style.width).toBe('297px');
  } finally {
    setViewportWidth(previous);
  }
});

it('reserves space beside the rail without overwriting a wider history preference', async () => {
  appearance.compact = false;
  localStorage.setItem('keeco.session.history-width', '520');
  render(
    <MemoryRouter>
      <SessionLayout navigation={<nav className="workspace-rail" />} />
    </MemoryRouter>
  );
  const history = await screen.findByRole('navigation', { name: '会话历史' });
  const separator = screen.getByRole('separator', { name: '调整会话列表宽度' });
  const host = history.parentElement!;
  const rail = host.querySelector('.workspace-rail')!;
  Object.defineProperty(rail, 'offsetWidth', { value: 56 });
  Object.defineProperty(host, 'clientWidth', { configurable: true, value: 768 });
  fireEvent(window, new Event('resize'));
  expect(history.style.width).toBe('232px');
  expect(separator.getAttribute('aria-valuemax')).toBe('232');
  expect(separator.getAttribute('aria-valuenow')).toBe('232');
  expect(localStorage.getItem('keeco.session.history-width')).toBe('520');
  Object.defineProperty(host, 'clientWidth', { value: 1512 });
  fireEvent(window, new Event('resize'));
  expect(history.style.width).toBe('520px');
  expect(separator.getAttribute('aria-valuemax')).toBe('520');
});

it('resizes the history column in both directions and restores the default width', async () => {
  appearance.compact = false;
  const previous = window.innerWidth;
  setViewportWidth(1024);
  localStorage.setItem('keeco.session.history-width', '300');
  try {
    render(<Fixture initialEntry="/session/one" />);
    const history = await screen.findByRole('navigation', { name: '会话历史' });
    expect(history.style.width).toBe('300px');
    const separator = screen.getByRole('separator', { name: '调整会话列表宽度' });
    vi.spyOn(history, 'getBoundingClientRect').mockReturnValue({ width: 300 } as DOMRect);
    fireEvent.keyDown(separator, { key: 'ArrowRight' });
    expect(history.style.width).toBe('324px');
    fireEvent.keyDown(separator, { key: 'ArrowLeft' });
    expect(history.style.width).toBe('300px');
    fireEvent.keyDown(separator, { key: 'Home' });
    expect(history.style.width).toBe('200px');
    fireEvent.keyDown(separator, { key: 'End' });
    expect(history.style.width).toBe('520px');
    Object.assign(separator, {
      setPointerCapture: vi.fn(),
      hasPointerCapture: () => true,
      releasePointerCapture: vi.fn()
    });
    vi.stubGlobal('PointerEvent', MouseEvent);
    fireEvent.pointerDown(separator, { button: 0, clientX: 400 });
    fireEvent.pointerMove(separator, { clientX: 500 });
    expect(history.style.width).toBe('400px');
    fireEvent.pointerMove(separator, { clientX: 2000 });
    expect(history.style.width).toBe('520px');
    fireEvent.pointerUp(separator);
    expect(localStorage.getItem('keeco.session.history-width')).toBe('520');
    fireEvent.doubleClick(separator);
    expect(history.style.width).toBe('280px');
    expect(localStorage.getItem('keeco.session.history-width')).toBeNull();
    setViewportWidth(1350);
    fireEvent(window, new Event('resize'));
    expect(history.style.width).toBe('297px');
  } finally {
    setViewportWidth(previous);
  }
});

it.each([false, true])('dates a session beside its title (phone=%s)', async (compact) => {
  appearance.compact = compact;
  render(<Fixture initialEntry="/session/one" />);
  if (compact) fireEvent.click(await screen.findByRole('button', { name: '打开历史' }));
  const entry = await screen.findByRole('link', { name: '测试会话' });
  expect(entry.title).toMatch(/^测试会话\n更新于 2026-10-0\d \d\d:\d\d$/);
  expect(entry.querySelector('time')?.dateTime).toBe(compact ? undefined : '2026-10-04');
});
it('places the new-session entry below the list on the desktop', async () => {
  appearance.compact = false;
  render(
    <MemoryRouter initialEntries={['/session/one']}>
      <Routes>
        <Route element={<SessionLayout navigation={<nav />} />}>
          <Route path="/session/:id" element={<Content />} />
        </Route>
      </Routes>
    </MemoryRouter>
  );
  const session = await screen.findByRole('link', { name: '测试会话' });
  const create = screen.getByRole('link', { name: '新会话' });
  expect(session.compareDocumentPosition(create)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
});
it('keeps a stored session title in ordinary history without a separate creation shortcut', async () => {
  appearance.compact = false;
  historyData.title = '考拉';
  const { container } = render(<Fixture initialEntry="/session/one" />);
  const entry = await screen.findByRole('link', { name: '考拉' });
  expect(entry.getAttribute('href')).toBe('/session/one');
  expect(container.querySelector('a[href="/session/companion"]')).toBeNull();
  expect(screen.getByRole('link', { name: '新会话' }).getAttribute('href')).toBe('/session');
  historyData.title = '我的长期计划';
  act(() => window.dispatchEvent(new Event('focus')));
  expect((await screen.findByRole('link', { name: '我的长期计划' })).getAttribute('href')).toBe(
    '/session/one'
  );
});
