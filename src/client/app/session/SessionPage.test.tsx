vi.mock('@keeco/components/advanced/CodeEditor', () => ({ default: () => null }));
import {
  act,
  cleanup,
  fireEvent,
  render as renderView,
  screen,
  waitFor,
  within
} from '@testing-library/react';
import type { SessionCreationView, SessionOptimizationView } from '@keeco/contracts';
import { Context } from '@keeco/cordis';
import { App } from '@keeco/components/basic';
import { UISurfaceProvider, UISurfaceRegistry } from '@keeco/shared/pluginUI';
import { createOfficeUIPlugin } from '@keeco/plugins/documents/client/plugin';
import * as client from '@keeco/shared/api/client';
import { useContext, type ReactNode } from 'react';
import { useSessionContribution } from '@keeco/shared/pluginUI/sessionExtensions';
import { WorkspaceFileReady } from '@keeco/shared/pluginUI/workspace';
import * as attachments from '../../shared/api/agentAttachments';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { writeWorkspaceLayout } from '../workspace/workspaceTabStorage';
import * as officeApi from '@keeco/plugins/documents/client/api/office';
import * as platformApi from '../../shared/api';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initialSessionViewState } from './sessionReducer';
import { WorkspaceMainTabsProvider, useWorkspaceMainTabs } from '../workspace/WorkspaceMainTabs';
import { MobileSessionActionsContext } from './SessionConversationPane';
import { MobileTurnHeading } from './MobileSessionActions';
import RunTree from './RunTree';
import type { SessionLayoutContext } from './SessionLayoutContext';
import type { UseSessionViewResult } from './useSessionView';

const mocks = vi.hoisted(() => ({
  refreshEpoch: 0,
  remoteCreate: false,
  remoteFileOwner: undefined as string | undefined,
  historyOpen: true,
  beforeNavigate: vi.fn<() => boolean>(),
  view: {} as UseSessionViewResult,
  creations: [] as SessionCreationView[],
  optimizations: [] as SessionOptimizationView[],
  creationsLoaded: true,
  optimizationsLoaded: true,
  describeResource: vi.fn(),
  decideCreation: vi.fn(),
  restore: vi.fn(),
  recover: vi.fn(),
  fork: vi.fn(),
  archive: vi.fn(),
  refreshHistory: vi.fn(),
  recentHistory: undefined as SessionLayoutContext['recentHistory'],
  canCloseTab: vi.fn(),
  getProject: vi.fn(),
  getProjectWorkspace: vi.fn(),
  compact: false,
  desktopWindow: undefined as unknown as { foreground?: boolean } | null
}));
vi.mock('@keeco/plugins/projects/client/projectApi', async (original) => ({
  ...(await original<typeof import('@keeco/plugins/projects/client/projectApi')>()),
  getProject: mocks.getProject,
  getProjectWorkspace: mocks.getProjectWorkspace
}));
vi.mock('@keeco/plugins/projects/client/workspace/ProjectGitWorkspace', async (original) => ({
  ...(await original<
    typeof import('@keeco/plugins/projects/client/workspace/ProjectGitWorkspace')
  >()),
  ProjectGitWorkspace: ({ focus }: { focus?: { path: string; staged: boolean } }) => (
    <output aria-label="Git 文件">{JSON.stringify(focus)}</output>
  )
}));
vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>();
  const useCallback: typeof react.useCallback = (callback, deps) =>
    react.useCallback(callback, [...deps, mocks.refreshEpoch]);
  const useMemo: typeof react.useMemo = (factory, deps) =>
    react.useMemo(factory, deps && [...deps, mocks.refreshEpoch]);
  const useEffect: typeof react.useEffect = (effect, deps) =>
    react.useEffect(effect, deps && [...deps, mocks.refreshEpoch]);
  return { ...react, useCallback, useMemo, useEffect };
});
vi.mock('../workspace/useWorkspaceGuards', async (original) => {
  const actual = await original<typeof import('../workspace/useWorkspaceGuards')>();
  return {
    useWorkspaceGuards: () => ({ ...actual.useWorkspaceGuards(), canClose: mocks.canCloseTab })
  };
});
vi.mock('@keeco/plugins/authoring/client/session/useSessionCreators', () => ({
  useSessionCreators: () => ({
    loaded: mocks.creationsLoaded,
    creations: mocks.creations,
    commands: [],
    onDecision: mocks.decideCreation
  })
}));
vi.mock('@keeco/plugins/authoring/client/session/useSessionOptimizations', () => ({
  useSessionOptimizations: () => ({
    loaded: mocks.optimizationsLoaded,
    jobs: mocks.optimizations,
    action: vi.fn(),
    decide: vi.fn()
  })
}));
vi.mock('@keeco/plugins/connections/client/usePeerSessionDirectory', () => ({
  usePeerSessionDirectory: (_refresh: number, deviceId?: string) => ({
    data: {
      groups: deviceId
        ? [{ deviceId, state: 'available', canCreateSession: mocks.remoteCreate }]
        : []
    }
  })
}));
vi.mock('./useSessionView', () => ({ useSessionView: () => mocks.view }));
vi.mock('../../shared/hooks/useMobileForm', () => ({
  useMobileForm: () => mocks.compact
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({
    user: { id: 'owner', accountId: mocks.remoteFileOwner },
    status: 'authenticated'
  })
}));
vi.mock('@keeco/shared/auth/authChallengeContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/auth/authChallengeContext')>();
  return { ...actual, useAuthChallenge: () => ({ requestLogin: vi.fn() }) };
});

vi.mock('@keeco/components/advanced/DesktopWindowContext', () => ({
  useDesktopWindow: () => mocks.desktopWindow
}));
vi.mock('react-router-dom', async (original) => ({
  ...(await original<typeof import('react-router-dom')>()),
  useOutletContext: () => ({
    historyOpen: mocks.historyOpen,
    beforeNavigate: mocks.beforeNavigate,
    toggleHistory: vi.fn(),
    refreshHistory: mocks.refreshHistory,
    recentHistory: mocks.recentHistory
  })
}));
vi.mock('./sessionApi', async (original) => ({
  ...(await original<typeof import('./sessionApi')>()),
  describeSessionResource: mocks.describeResource,
  archiveSession: mocks.archive,
  restoreSession: mocks.restore,
  recoverSessionConversation: mocks.recover,
  forkSession: mocks.fork,
  answerSessionQuestions: vi.fn(),
  decideRunApproval: vi.fn(),
  compactSessionContext: vi.fn(),
  createSessionDraft: vi.fn()
}));
vi.mock('./SessionComposerAdapter', () => ({
  default: ({
    locked,
    focusRequest,
    agentId,
    showStart,
    onAgentChange,
    prefill,
    attachedTop,
    questionPanel
  }: {
    locked: boolean;
    focusRequest?: string;
    agentId?: string;
    showStart?: boolean;
    attachedTop?: ReactNode;
    questionPanel?: ReactNode;
    onAgentChange: (agent: { id: string; name: string } | undefined) => void;
    prefill?: {
      text: string;
      skillReference?: { skillId: string; revisionId: string; name: string };
    };
  }) => (
    <>
      {showStart ? <p>新会话欢迎区</p> : null}
      <span>{locked ? '输入已锁定' : '可以输入'}</span>
      <output aria-label="composer focus request">{focusRequest ? 'requested' : 'none'}</output>
      <output aria-label="输入框上方面板">
        {questionPanel ?? (attachedTop ? '已拼接' : '独立输入框')}
      </output>
      {attachedTop}
      <output aria-label="下一轮智能体">{agentId}</output>
      <output aria-label="会话带入内容">{JSON.stringify(prefill)}</output>
      <button onClick={() => onAgentChange({ id: 'published-agent', name: '已发布智能体' })}>
        选择智能体
      </button>
      <button onClick={() => onAgentChange(undefined)}>取消智能体</button>
    </>
  )
}));
vi.mock('./SessionTimeline', () => ({
  default: ({
    onRestore,
    onReferenceLink,
    renderInteraction,
    tail
  }: {
    onRestore?: (seq: number) => void;
    onReferenceLink?: (url: string) => void;
    renderInteraction?: (id: string) => ReactNode;
    tail?: (scrollHint: ReactNode) => ReactNode;
  }) => (
    <>
      <MobileSessionActionsContext.Consumer>
        {(onOpen) =>
          onOpen && (
            <MobileTurnHeading
              profile={{ name: '写作助手' }}
              timestamp={undefined}
              onOpen={onOpen}
            />
          )
        }
      </MobileSessionActionsContext.Consumer>
      <p>既有正文</p>
      {mocks.view.state.itemOrder.map((id: string) => {
        const item = mocks.view.state.items[id];
        return (
          <div key={id}>
            {id === 'project-file-call' && item ? (
              <RunTree item={item} projectId={mocks.view.state.session?.projectId} />
            ) : (
              renderInteraction?.(id)
            )}
          </div>
        );
      })}
      {onRestore ? <button onClick={() => onRestore(2)}>回到此检查点</button> : null}
      {onReferenceLink && (
        <button onClick={() => onReferenceLink('https://team.feishu.cn/docx/abc')}>
          引用链接到输入框
        </button>
      )}
      {tail?.(null)}
    </>
  )
}));
vi.mock('./ArtifactPane', () => ({ default: () => null }));
vi.mock('./ParticipantPane', () => ({ default: () => null }));
vi.mock('../plugins/SessionGoalPane', () => ({ default: () => null }));
vi.mock('./ForkPane', () => ({ default: () => null }));
import SessionPage from './SessionPage';

function render(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderView(ui, {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  });
}

beforeEach(() => {
  mocks.remoteCreate = false;
  mocks.remoteFileOwner = undefined;
  mocks.historyOpen = true;
  mocks.beforeNavigate.mockReset().mockReturnValue(true);
  mocks.recentHistory = undefined;
  sessionStorage.clear();
  localStorage.clear();
  mocks.compact = false;
  mocks.desktopWindow = null;
  mocks.describeResource.mockReset();
  mocks.creationsLoaded = true;
  mocks.optimizationsLoaded = true;
  mocks.canCloseTab.mockResolvedValue(true);
  mocks.getProject.mockReset();
  mocks.getProjectWorkspace.mockReset();
  mocks.getProject.mockResolvedValue({ project: { id: 'project-one', lifecycle: 'active' } });
  mocks.creations = [];
  mocks.optimizations = [];
  mocks.view = {
    inheritedMessages: [],
    showForkOrigin: false,
    state: {
      ...initialSessionViewState,
      status: 'ready',
      role: 'owner',
      session: {
        id: 'session-one',
        title: '原名称',
        lifecycle: 'open',
        revision: 7,
        controlRevision: 0,
        policyRevision: 1,
        stopEpoch: 0,
        mainRunId: null,
        createdAt: '',
        updatedAt: ''
      }
    },
    rename: vi.fn().mockResolvedValue(undefined),
    reconnect: vi.fn().mockResolvedValue(undefined),
    refresh: vi.fn().mockResolvedValue(undefined)
  } as unknown as UseSessionViewResult;
  mocks.restore.mockResolvedValue({ lifecycle: 'open', revision: 8 });
  mocks.archive.mockResolvedValue({ lifecycle: 'archived', revision: 8 });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});
const open = () =>
  render(
    <MemoryRouter initialEntries={['/session/session-one']}>
      <Routes>
        <Route path="/session/:sessionId" element={<SessionPage />} />
        <Route path="/session" element={<p>新会话入口</p>} />
      </Routes>
    </MemoryRouter>
  );

it('prefills an editable link only for a writable current session, scoped to its account', () => {
  mocks.remoteFileOwner = 'owner-account';
  const page = () => (
    <MemoryRouter initialEntries={['/session/session-one']}>
      <Routes>
        <Route path="/session/:sessionId" element={<SessionPage />} />
      </Routes>
    </MemoryRouter>
  );
  const view = render(page());
  fireEvent.click(screen.getByRole('button', { name: '引用链接到输入框' }));
  expect(JSON.parse(screen.getByLabelText('会话带入内容').textContent!)).toMatchObject({
    text: 'https://team.feishu.cn/docx/abc',
    oncePerNavigation: true
  });
  mocks.remoteFileOwner = 'next-account';
  view.rerender(page());
  expect(screen.getByLabelText('会话带入内容').textContent).toBe('');
  mocks.view.state = { ...mocks.view.state, role: 'viewer' };
  view.rerender(page());
  expect(screen.queryByRole('button', { name: '引用链接到输入框' })).toBeNull();
});

it('pauses a snapshot source jump when history fails and resumes after a successful retry', () => {
  vi.useFakeTimers();
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  const loadOlder = vi.fn().mockResolvedValue(undefined);
  mocks.view = { ...mocks.view, hasOlder: true, loadingOlder: false, loadOlder };
  const page = () => (
    <MemoryRouter initialEntries={['/session/session-one?highlightItem=older-message']}>
      <Routes>
        <Route path="/session/:sessionId" element={<SessionPage />} />
      </Routes>
    </MemoryRouter>
  );
  const view = render(page());
  act(() => vi.advanceTimersByTime(100));
  expect(loadOlder).toHaveBeenCalledTimes(1);

  mocks.view = { ...mocks.view, loadingOlder: true };
  view.rerender(page());
  mocks.view = { ...mocks.view, loadingOlder: false, olderHistoryFailed: true };
  view.rerender(page());
  act(() => vi.advanceTimersByTime(500));
  expect(loadOlder).toHaveBeenCalledTimes(1);

  mocks.view = { ...mocks.view, loadingOlder: true, olderHistoryFailed: false };
  view.rerender(page());
  act(() => vi.advanceTimersByTime(100));
  expect(loadOlder).toHaveBeenCalledTimes(1);
  mocks.view = { ...mocks.view, loadingOlder: false };
  view.rerender(page());
  act(() => vi.advanceTimersByTime(100));
  expect(loadOlder).toHaveBeenCalledTimes(2);
});

it.each([
  { tool: 'workspace.files.edit', entries: [' M src/index.ts'], tab: '项目变更', staged: false },
  { tool: 'workspace.files.write', entries: ['M  src/index.ts'], tab: '项目变更', staged: true },
  {
    tool: 'workspace.files.remove_node',
    entries: [' D src/index.ts'],
    kind: 'file',
    tab: '项目变更',
    staged: false
  },
  { tool: 'workspace.files.remove_node', entries: [], kind: 'directory', tab: null },
  { tool: 'workspace.files.edit', entries: [], tab: 'index.ts' },
  { tool: 'workspace.files.read', entries: [' M src/index.ts'], tab: 'index.ts' }
])(
  'opens the appropriate view from a $tool row with Git entries $entries',
  async ({ tool, entries, tab, staged, kind }) => {
    const itemId = 'project-file-call';
    const path = 'src/index.ts';
    mocks.view.state.session!.projectId = 'project-one';
    mocks.view.state.items[itemId] = {
      itemId,
      sessionId: 'session-one',
      kind: 'call',
      parentItemId: null,
      revision: 1,
      throughCursor: 'cursor',
      audience: 'members',
      payload: {
        tool,
        status: 'succeeded',
        receipt: {
          parameters: { path },
          output: {
            isError: false,
            value: kind
              ? { path, kind }
              : tool === 'workspace.files.read'
                ? { path, text: 'Recorded file contents from this run' }
                : { file: { path } }
          }
        }
      }
    };
    mocks.view.state.itemOrder = [itemId];
    mocks.getProjectWorkspace.mockResolvedValue({
      state: null,
      status: {
        branch: 'main',
        dirtyFiles: entries.length,
        entries,
        entriesTruncated: false,
        exitCode: 0
      }
    });
    open();
    mocks.getProjectWorkspace.mockClear();
    fireEvent.click(
      screen.getByRole('button', { name: tool === 'workspace.files.read' ? path : 'index.ts' })
    );
    if (!tab) {
      expect(screen.queryByRole('tab', { name: 'index.ts' })).toBeNull();
      expect(screen.queryByRole('tab', { name: '项目变更' })).toBeNull();
      expect(mocks.getProjectWorkspace).not.toHaveBeenCalled();
      return;
    }
    if (tab === 'index.ts') {
      // PR2: files open inside the editor container. Its container tab is selected
      // on the strip and the file shows up as the selected nested tab beneath it.
      expect((await screen.findByRole('tab', { name: '文件' })).getAttribute('aria-selected')).toBe(
        'true'
      );
      expect((await screen.findByRole('tab', { name: tab })).getAttribute('aria-selected')).toBe(
        'true'
      );
    } else
      expect((await screen.findByRole('tab', { name: tab })).getAttribute('aria-selected')).toBe(
        'true'
      );
    if (tool === 'workspace.files.read') {
      expect(screen.queryByRole('tab', { name: '项目变更' })).toBeNull();
      // The editor container's docked file tree reads Git status for its badges, so
      // getProjectWorkspace may be called; the read row itself must not open 变更.
    } else {
      expect(mocks.getProjectWorkspace).toHaveBeenCalledWith(
        'project-one',
        expect.any(AbortSignal)
      );
    }
    if (staged !== undefined)
      expect(screen.getByLabelText('Git 文件').textContent).toBe(JSON.stringify({ path, staged }));
  }
);

it('summarizes the running checklist and the members above the composer', async () => {
  const entry = (itemId: string, kind: string, payload: unknown) => ({
    itemId,
    sessionId: 'session-one',
    kind,
    parentItemId: null,
    revision: 1,
    throughCursor: 'cursor',
    audience: 'members',
    payload
  });
  const items = [
    entry('plan:run-one', 'plan', {
      runId: 'run-one',
      steps: [
        { text: '读取目录', status: 'completed' },
        { text: '整理材料', status: 'in_progress' }
      ]
    }),
    entry('delegation:keeper', 'call', {
      lastEventType: 'delegation.updated',
      delegationId: 'keeper',
      parentRunId: 'run-one',
      participantKind: 'agent',
      memberRole: '库管员',
      title: '核对库存',
      delegationState: 'dispatched',
      childRunId: 'child',
      createdAt: '2026-11-20T10:00:10Z'
    })
  ];
  mocks.view.state = {
    ...mocks.view.state,
    liveRun: { runId: 'run-one', status: 'running' },
    items: Object.fromEntries(items.map((item) => [item.itemId, item])),
    itemOrder: items.map((item) => item.itemId)
  } as unknown as UseSessionViewResult['state'];
  open();
  const row = await screen.findByRole('group', { name: '会话状态' });
  // The page hands the row to the timeline, which floats it over the transcript's end. The
  // strip between the timeline and the composer holds notices only.
  expect(row.closest('.sess-composer-context')).toBeNull();
  expect(document.querySelector('.sess-composer-context')?.childElementCount).toBe(0);
  expect(within(row).getByRole('button', { name: '计划 · 进行中 · 1/2' })).toBeTruthy();
  const activity = within(row).getByRole('button', { name: '协作活动 · 运行中 · 1' });
  fireEvent.click(activity);
  const dialog = await screen.findByRole('dialog', { name: '协作活动' });
  expect(within(dialog).getByRole('button', { name: '查看库管员的会话' }).textContent).toContain(
    '核对库存'
  );
  fireEvent.click(within(dialog).getByRole('button', { name: '查看库管员的会话' }));
  expect(document.querySelector('.sess-member-conversation')).not.toBeNull();
  expect(activity.getAttribute('aria-expanded')).toBe('false');
});

it('opens every task with its prerequisites from the status row', async () => {
  // A graph participant is recorded as a delegation but has no agent conversation.
  const item = {
    itemId: 'delegation:join',
    sessionId: 'session-one',
    kind: 'call',
    parentItemId: null,
    revision: 1,
    throughCursor: 'cursor',
    audience: 'members',
    payload: {
      lastEventType: 'delegation.updated',
      delegationId: 'join',
      parentRunId: 'run-one',
      participantKind: 'graph',
      title: '汇总结果',
      delegationState: 'waiting_question',
      waitFor: ['prepare']
    }
  };
  mocks.view.state = {
    ...mocks.view.state,
    items: { [item.itemId]: item },
    itemOrder: [item.itemId]
  } as unknown as UseSessionViewResult['state'];
  open();
  const capsule = await screen.findByRole('button', { name: '协作活动 · 待处理 · 1' });
  fireEvent.click(capsule);
  const dialog = await screen.findByRole('dialog', { name: '协作活动' });
  fireEvent.click(within(dialog).getByRole('button', { name: /协作任务/ }));
  const tab = await screen.findByRole('tab', { name: '协作任务' });
  expect(tab.getAttribute('aria-selected')).toBe('true');
  // The task list and its dependency graph moved out of the timeline into this tab.
  expect(screen.getByText('汇总结果 · 等待答复')).toBeTruthy();
  expect(screen.getByText('依赖任务：未载入的任务')).toBeTruthy();
});

const queuedInput = (
  id: string,
  inputSeq: number,
  text: string
): import('./types').SessionInputView => ({
  id,
  inputSeq,
  kind: 'queue',
  status: 'queued',
  text,
  claim: null,
  targetRunId: null,
  blockedReason: null,
  createdAt: ''
});

it('does not carry a pending queue operation into another conversation', async () => {
  let finish!: () => void;
  const sendQueued = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      })
  );
  mocks.view.sendQueued = sendQueued;
  mocks.view.state = {
    ...mocks.view.state,
    liveRun: { runId: 'run-one', status: 'running' },
    inputs: [queuedInput('input-one', 1, '第一条'), queuedInput('input-one-b', 2, '另一条')]
  };
  function Navigation() {
    const navigate = useNavigate();
    return <button onClick={() => navigate('/session/session-two')}>切换会话</button>;
  }
  render(
    <MemoryRouter initialEntries={['/session/session-one']}>
      <Navigation />
      <Routes>
        <Route path="/session/:sessionId" element={<SessionPage />} />
      </Routes>
    </MemoryRouter>
  );
  const sendNow = screen.getAllByRole('button', { name: '立即' });
  fireEvent.click(sendNow[0]!);
  expect(sendQueued).toHaveBeenCalledExactlyOnceWith('input-one');
  // One queue action at a time: the other message waits for it.
  expect(sendNow[1]!.hasAttribute('disabled')).toBe(true);
  mocks.view.state = {
    ...mocks.view.state,
    session: { ...mocks.view.state.session!, id: 'session-two' },
    liveRun: { runId: 'run-two', status: 'running' },
    inputs: [queuedInput('input-two', 1, '第二条')]
  };
  fireEvent.click(screen.getByRole('button', { name: '切换会话' }));
  expect(screen.getByText('第二条')).toBeTruthy();
  expect(screen.queryByText('第一条')).toBeNull();
  expect(screen.getByRole('button', { name: '立即' }).hasAttribute('disabled')).toBe(false);
  await act(async () => finish());
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '立即' }));
  await waitFor(() => expect(sendQueued).toHaveBeenLastCalledWith('input-two'));
});

it.each(['canceling', 'archived', 'viewer'])(
  'keeps queued content and offers send-now only where the queue can be written when %s',
  (state) => {
    mocks.view.sendQueued = vi.fn();
    mocks.view.state = {
      ...mocks.view.state,
      role: state === 'viewer' ? 'viewer' : 'owner',
      session: {
        ...mocks.view.state.session!,
        lifecycle: state === 'archived' ? 'archived' : 'open'
      },
      liveRun: { runId: 'run', status: state === 'canceling' ? 'canceling' : 'running' },
      inputs: [queuedInput('input', 1, '保留排队内容')]
    };
    open();
    expect(screen.getByText('保留排队内容')).toBeTruthy();
    // A task that is already yielding still lets the message take the lead.
    expect(screen.queryByRole('button', { name: '立即' }) !== null).toBe(state === 'canceling');
    if (state !== 'canceling')
      expect(screen.queryByRole('button', { name: '编辑排队消息 1' })).toBeNull();
  }
);

function openChanges() {
  if (screen.queryByRole('region', { name: '产物与变更' })) return;
  const restore = screen.queryByRole('button', { name: '打开面板' });
  if (restore) fireEvent.click(restore);
  if (!screen.queryByRole('tablist'))
    fireEvent.click(screen.getByRole('button', { name: /^(打开|恢复)工作区$/ }));
  if (!screen.queryByRole('region', { name: '产物与变更' })) {
    // The strip-tail "+" opens the capability popup; the changes entry lives there.
    fireEvent.click(screen.getByRole('button', { name: '新建标签页' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /^产物与变更/ }));
  }
}
it('omits the desktop header history toggle when the sidebar is collapsed', () => {
  mocks.historyOpen = false;
  open();
  expect(screen.queryByRole('button', { name: '展开会话历史' })).toBeNull();
  expect(screen.getByRole('button', { name: /^(打开|恢复)工作区$/ })).toBeTruthy();
});

const mobilePeer = '01900000-0000-7000-8000-000000000001';
function HomeDestination() {
  const location = useLocation();
  return (
    <output aria-label="首页位置">
      {JSON.stringify({
        path: location.pathname + location.search,
        fresh: location.state?.newConversation === true
      })}
    </output>
  );
}
function openMobileSession(
  remote: boolean | 'shared',
  sessionReturnTo?: string,
  mobileSwitchSession = false
) {
  mocks.compact = true;
  mocks.historyOpen = false;
  const id = remote ? '01900000-0000-7000-8000-000000000003' : 'session-one';
  const pairing = '01900000-0000-7000-8000-000000000002';
  const grant = remote === 'shared' ? '01900000-0000-7000-8000-000000000004' : pairing;
  const query = remote ? '?' + new URLSearchParams({ device: mobilePeer, pairing, grant }) : '';
  if (mocks.view.state.session) mocks.view.state.session = { ...mocks.view.state.session, id };
  return render(
    <MemoryRouter
      initialEntries={[
        {
          pathname: '/session/' + id,
          search: query,
          state: { sessionReturnTo, mobileSwitchSession }
        }
      ]}
    >
      <Routes>
        <Route path="/session/:sessionId" element={<SessionPage />} />
        <Route path="/" element={<HomeDestination />} />
        <Route path="/projects" element={<HomeDestination />} />
      </Routes>
    </MemoryRouter>
  );
}
it.each([false, true])(
  'returns to the original device home after the mobile navigation guard allows it (remote=%s)',
  (remote) => {
    openMobileSession(remote);
    const back = screen.getByRole('button', { name: remote ? '返回设备会话' : '返回首页' });
    expect(screen.getByRole('heading', { name: '原名称' })).toBeTruthy();
    const header = within(screen.getByRole('group', { name: '原名称' }));
    expect(header.getAllByRole('button')).toEqual([
      back,
      header.getByRole('button', { name: '展开导航' }),
      header.getByRole('button', { name: '新建会话' }),
      header.getByRole('button', { name: '会话操作' })
    ]);
    mocks.beforeNavigate.mockReturnValueOnce(false);
    fireEvent.click(back);
    expect(screen.queryByLabelText('首页位置')).toBeNull();
    fireEvent.click(back);
    expect(mocks.beforeNavigate).toHaveBeenCalledTimes(2);
    expect(JSON.parse(screen.getByLabelText('首页位置').textContent!)).toEqual({
      path: remote ? '/?homeDevice=' + mobilePeer : '/',
      fresh: false
    });
  }
);
it.each(['live', 'offline', 'reconnecting'] as const)(
  'enables an authorized mobile peer input only when its session is live (%s)',
  (connection) => {
    mocks.view.state.connection = connection;
    mocks.view.state.session!.remoteAccess = {
      deviceId: mobilePeer,
      label: '工作电脑',
      actions: ['read', 'input.submit']
    };
    openMobileSession(true);
    expect(screen.getByText(connection === 'live' ? '可以输入' : '输入已锁定')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /工作电脑\s*远端设备权限/ }));
    expect(JSON.parse(screen.getByLabelText('首页位置').textContent!).path).toBe(
      '/?homeDevice=' + mobilePeer
    );
  }
);
it('removes revoked mobile content and directs the user to the exact pairing', () => {
  mocks.view.state = { ...initialSessionViewState, connection: 'revoked', status: 'error' };
  openMobileSession(true);
  expect(screen.getByRole('alert').textContent).toContain('会话访问权限已失效');
  expect(screen.queryByLabelText('输入框上方面板')).toBeNull();
  expect(screen.getByRole('link', { name: '检查设备' }).getAttribute('href')).toBe(
    '/profile/devices?peer=01900000-0000-7000-8000-000000000002'
  );
});
it('resolves the project from the loaded session for older switcher search results', () => {
  const projectId = '01900000-0000-7000-8000-000000000004';
  mocks.view.state.session!.projectId = projectId;
  openMobileSession(false, undefined, true);
  fireEvent.click(screen.getByRole('button', { name: '返回项目' }));
  expect(JSON.parse(screen.getByLabelText('首页位置').textContent!).path).toBe(
    '/projects?project=' + projectId
  );
});

it('returns to the originating project only after the draft guard accepts', () => {
  const path = '/projects?project=01900000-0000-7000-8000-000000000004';
  openMobileSession(false, path);
  const back = screen.getByRole('button', { name: '返回项目' });
  mocks.beforeNavigate.mockReturnValueOnce(false);
  fireEvent.click(back);
  expect(screen.queryByLabelText('首页位置')).toBeNull();
  fireEvent.click(back);
  expect(JSON.parse(screen.getByLabelText('首页位置').textContent!).path).toBe(path);
});

it.each([false, true, 'shared'] as const)(
  'opens a fresh composer on the current device from the guarded mobile header (remote=%s)',
  async (remote) => {
    mocks.remoteCreate = !!remote;
    openMobileSession(remote);
    const fresh = screen.getByRole('button', { name: '新建会话' });
    mocks.beforeNavigate.mockReturnValueOnce(false);
    fireEvent.click(fresh);
    expect(screen.queryByLabelText('首页位置')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    const command = vi.spyOn(platformApi, 'apiCommand');
    try {
      fireEvent.click(fresh);
      expect(JSON.parse(screen.getByLabelText('首页位置').textContent!)).toEqual({
        path: remote ? '/?homeDevice=' + mobilePeer : '/',
        fresh: true
      });
      const { createSessionDraft } = await import('./sessionApi');
      expect(createSessionDraft).not.toHaveBeenCalled();
      expect(command).not.toHaveBeenCalledWith(
        '/api/v1/connectors/devices/lan/sessions-request',
        expect.objectContaining({ method: 'POST' }),
        expect.anything()
      );
    } finally {
      command.mockRestore();
    }
  }
);

it('disables unauthorized remote creation and keeps local creation explicit', async () => {
  openMobileSession(true);
  const fresh = screen.getByRole('button', { name: '新建会话' });
  expect(fresh.hasAttribute('disabled')).toBe(true);
  fireEvent.click(fresh);
  expect(screen.queryByLabelText('首页位置')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
  fireEvent.click(await screen.findByRole('button', { name: '在本机新建会话' }));
  expect(JSON.parse(screen.getByLabelText('首页位置').textContent!)).toEqual({
    path: '/',
    fresh: true
  });
});

it('opens the target device composer from an owner-authorized remote session', async () => {
  mocks.remoteCreate = true;
  openMobileSession(true);
  fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
  const fresh = await screen.findByRole('button', { name: '在此设备新建会话' });
  fireEvent.click(fresh);
  expect(JSON.parse(screen.getByLabelText('首页位置').textContent!)).toEqual({
    path: '/?homeDevice=' + mobilePeer,
    fresh: true
  });
});

it('lists documents from the open device session when the timeline has no file cards', async () => {
  mocks.remoteFileOwner = 'mobile-owner';
  const command = vi
    .spyOn(platformApi, 'apiCommand')
    .mockResolvedValue({ status: 200, body: { links: [] } });
  try {
    openMobileSession(true);
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    fireEvent.click(await screen.findByRole('button', { name: '会话文件' }));
    expect(await screen.findByRole('dialog', { name: '会话文件' })).toBeTruthy();
    await waitFor(() =>
      expect(command).toHaveBeenCalledWith(
        '/api/v1/connectors/devices/lan/sessions-request',
        expect.objectContaining({
          method: 'GET',
          targetDeviceId: mobilePeer,
          sessionId: mocks.view.state.session!.id,
          path: '/api/v1/sessions/' + mocks.view.state.session!.id + '/resource-links',
          query: { relation: 'artifact_delivery', activeOnly: 'true' }
        }),
        expect.anything()
      )
    );
  } finally {
    command.mockRestore();
  }
});

it('refreshes the existing remote conversation from the mobile menu', async () => {
  openMobileSession(true);
  fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
  fireEvent.click(await screen.findByRole('button', { name: '刷新会话' }));
  expect(mocks.view.reconnect).toHaveBeenCalledOnce();
  expect(screen.getByRole('heading', { name: '原名称' })).toBeTruthy();
  expect(screen.queryByLabelText('首页位置')).toBeNull();
});
it('selects an earlier member attempt by keyboard in the restored conversation tab', async () => {
  const attempts = ['first', 'second'].map((id, index) => ({
    itemId: id,
    sessionId: 'session-one',
    kind: 'call' as const,
    parentItemId: null,
    revision: 1,
    throughCursor: 'cursor',
    audience: 'members' as const,
    payload: {
      lastEventType: 'delegation.updated',
      delegationId: id,
      participantKind: 'agent',
      memberRole: '审阅员',
      memberAgentId: 'reviewer',
      delegationState: index ? 'settled' : 'failed',
      ...(index ? {} : { failure: { message: '上次复核失败' } })
    }
  }));
  mocks.view.state = {
    ...mocks.view.state,
    items: Object.fromEntries(attempts.map((item) => [item.itemId, item])),
    itemOrder: attempts.map((item) => item.itemId)
  };
  const key = 'session-agent:agent:reviewer';
  writeWorkspaceLayout('undefined:owner:session:session-one', {
    tabs: [{ key, kind: 'session-agent', title: '审阅员', memberKey: 'agent:reviewer' }],
    active: key,
    full: false
  });
  open();
  const select = await screen.findByRole('combobox', { name: '执行记录' });
  expect(screen.queryByText('上次复核失败')).toBeNull();
  fireEvent.keyDown(select, { key: 'Enter', keyCode: 13 });
  await screen.findByRole('listbox');
  await waitFor(() =>
    expect(select.getAttribute('aria-activedescendant')).toBe(
      screen.getByRole('option', { selected: true }).id
    )
  );
  fireEvent.keyDown(select, { key: 'ArrowUp', keyCode: 38 });
  fireEvent.keyDown(select, { key: 'Enter', keyCode: 13 });
  expect(await screen.findByText('上次复核失败')).toBeTruthy();
});
it('names a member failure in the UI language instead of showing the English delegation diagnostic', async () => {
  const failed = {
    itemId: 'attempt-failed',
    sessionId: 'session-one',
    kind: 'call' as const,
    parentItemId: null,
    revision: 1,
    throughCursor: 'cursor',
    audience: 'members' as const,
    payload: {
      lastEventType: 'delegation.updated',
      delegationId: 'attempt-failed',
      participantKind: 'agent',
      memberRole: '审阅员',
      memberAgentId: 'reviewer',
      delegationState: 'failed',
      failure: { code: 'remote_failed', message: 'failed' }
    }
  };
  mocks.view.state = {
    ...mocks.view.state,
    items: { [failed.itemId]: failed },
    itemOrder: [failed.itemId]
  };
  const key = 'session-agent:agent:reviewer';
  writeWorkspaceLayout('undefined:owner:session:session-one', {
    tabs: [{ key, kind: 'session-agent', title: '审阅员', memberKey: 'agent:reviewer' }],
    active: key,
    full: false
  });
  open();
  expect(await screen.findByText('子任务执行失败。')).toBeTruthy();
  expect(screen.queryByText('failed')).toBeNull();
});

// Opening the workspace and the changes region is jsdom style-heavy; a loaded
// CI runner outgrows the default 30s budget.
it('keeps the current session title visible with the document workspace open or closed', () => {
  open();
  expect(screen.getByRole('heading', { name: '原名称' })).toBeTruthy();
  openChanges();
  expect(screen.getByRole('heading', { name: '原名称' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '会话操作' })).toBeNull();
  expect(screen.queryByRole('button', { name: '停止' })).toBeNull();
}, 90_000);

it('takes over the composer for pending questions and restores it after resolution', () => {
  const view = open();
  expect(screen.getByLabelText('输入框上方面板').textContent).toBe('独立输入框');
  const question = {
    itemId: 'q1',
    sessionId: 'session-one',
    kind: 'question' as const,
    parentItemId: null,
    revision: 1,
    throughCursor: 'cur-1',
    audience: 'members' as const,
    payload: { question: '是否继续检查？', options: ['继续', '停止'], status: 'open' }
  };
  mocks.view.state = { ...mocks.view.state, items: { q1: question }, itemOrder: ['q1'] };
  mocks.refreshEpoch += 1;
  view.rerender(
    <MemoryRouter initialEntries={['/session/session-one']}>
      <Routes>
        <Route path="/session/:sessionId" element={<SessionPage />} />
      </Routes>
    </MemoryRouter>
  );
  expect(screen.getByLabelText('输入框上方面板').textContent).toContain('是否继续检查？');
  expect(screen.getAllByText('是否继续检查？')).toHaveLength(1);
  mocks.view.state = {
    ...mocks.view.state,
    items: { q1: { ...question, payload: { ...question.payload, status: 'resolved' } } }
  };
  mocks.refreshEpoch += 1;
  view.rerender(
    <MemoryRouter initialEntries={['/session/session-one']}>
      <Routes>
        <Route path="/session/:sessionId" element={<SessionPage />} />
      </Routes>
    </MemoryRouter>
  );
  expect(screen.getByLabelText('输入框上方面板').textContent).toBe('独立输入框');
  expect(screen.queryByText('是否继续检查？')).toBeNull();
});

it('does not reopen a legacy cached Office preview when loading a session', () => {
  localStorage.clear();
  const key = 'tlaic.office-preview.v1:undefined:owner:session:session-one';
  localStorage.setItem(key, JSON.stringify({ documentId: 'legacy', name: '历史.docx' }));
  open();
  expect(screen.queryByRole('tablist')).toBeNull();
  expect(screen.getByRole('button', { name: /^(打开|恢复)工作区$/ })).toBeTruthy();
  expect(localStorage.getItem(key)).toContain('legacy');
  localStorage.clear();
});

it('opens a new conversation with the welcome composer instead of an empty timeline', () => {
  mocks.view.state.session = null;
  render(
    <MemoryRouter initialEntries={['/session']}>
      <Routes>
        <Route path="/session" element={<SessionPage />} />
      </Routes>
    </MemoryRouter>
  );
  expect(screen.getByText('新会话欢迎区')).toBeTruthy();
  expect(screen.queryByText('既有正文')).toBeNull();
  expect(screen.getByText('可以输入')).toBeTruthy();
});

it('lands a folder-bound project compose draft on its file workspace, never on stored stale tabs', async () => {
  mocks.view.state.session = null;
  mocks.getProject.mockResolvedValue({
    project: {
      id: 'project-one',
      name: '测试项目',
      lifecycle: 'active',
      localFolder: { path: 'D:/workspaces/project-one' }
    }
  });
  writeWorkspaceLayout('undefined:owner:session:project:project-one', {
    tabs: [
      { key: 'materials', title: '资料', kind: 'materials', section: 'self' },
      { key: 'market', title: '能力市场', kind: 'market', category: 'agents' }
    ],
    active: 'materials',
    full: false
  });
  render(
    <MemoryRouter initialEntries={['/session?project=project-one&compose=1']}>
      <Routes>
        <Route path="/session" element={<SessionPage />} />
      </Routes>
    </MemoryRouter>
  );
  expect((await screen.findByRole('tab', { name: '文件' })).getAttribute('aria-selected')).toBe(
    'true'
  );
  expect(screen.queryByRole('tab', { name: '资料' })).toBeNull();
  expect(screen.queryByRole('tab', { name: '能力市场' })).toBeNull();
  localStorage.clear();
});

it('resets a plain project compose draft to an empty strip without stale tabs', async () => {
  mocks.view.state.session = null;
  writeWorkspaceLayout('undefined:owner:session:project:project-one', {
    tabs: [
      { key: 'materials', title: '资料', kind: 'materials', section: 'self' },
      { key: 'market', title: '能力市场', kind: 'market', category: 'agents' }
    ],
    active: 'materials',
    full: false
  });
  render(
    <MemoryRouter initialEntries={['/session?project=project-one&compose=1']}>
      <Routes>
        <Route path="/session" element={<SessionPage />} />
      </Routes>
    </MemoryRouter>
  );
  await screen.findByText('新会话欢迎区');
  // The folder read settles without opening a files container: a plain project
  // has no workspace to land on, and the stale strip never returns.
  await act(async () => {
    await Promise.resolve();
  });
  expect(screen.queryByRole('tab', { name: '文件' })).toBeNull();
  expect(screen.queryByRole('tab', { name: '资料' })).toBeNull();
  expect(screen.queryByRole('tab', { name: '能力市场' })).toBeNull();
  localStorage.clear();
});

it('resets the plain new-conversation draft to an empty strip without stale tabs', () => {
  mocks.view.state.session = null;
  writeWorkspaceLayout('undefined:owner:session:new', {
    tabs: [
      { key: 'materials', title: '资料', kind: 'materials', section: 'self' },
      { key: 'market', title: '能力市场', kind: 'market', category: 'agents' }
    ],
    active: 'materials',
    full: false
  });
  render(
    <MemoryRouter initialEntries={['/session']}>
      <Routes>
        <Route path="/session" element={<SessionPage />} />
      </Routes>
    </MemoryRouter>
  );
  expect(screen.getByText('新会话欢迎区')).toBeTruthy();
  expect(screen.queryByRole('tab', { name: '资料' })).toBeNull();
  expect(screen.queryByRole('tab', { name: '能力市场' })).toBeNull();
  localStorage.clear();
});

it.each([true, false])(
  'returns from the mobile draft to its project or home after checking the draft guard (project=%s)',
  async (project) => {
    mocks.view.state.session = null;
    mocks.compact = true;
    mocks.historyOpen = false;
    const id = '01900000-0000-7000-8000-000000000004';
    mocks.getProject.mockResolvedValue({ project: { id, name: '测试项目', lifecycle: 'active' } });
    render(
      <MemoryRouter
        initialEntries={[project ? '/session?project=' + id + '&compose=1' : '/session']}
      >
        <Routes>
          <Route path="/session" element={<SessionPage />} />
          <Route path="/projects" element={<HomeDestination />} />
          <Route path="/" element={<HomeDestination />} />
        </Routes>
      </MemoryRouter>
    );
    await screen.findByText('可以输入');
    const back = screen.getByRole('button', { name: project ? '返回项目' : '返回首页' });
    expect(screen.getByRole('button', { name: '展开导航' })).toBeTruthy();
    mocks.beforeNavigate.mockReturnValueOnce(false);
    fireEvent.click(back);
    expect(screen.queryByLabelText('首页位置')).toBeNull();
    fireEvent.click(back);
    expect(JSON.parse(screen.getByLabelText('首页位置').textContent!).path).toBe(
      project ? '/projects?project=' + id : '/'
    );
  }
);

it('starts a project conversation on the same welcome composer, unlocked once the project is active', async () => {
  mocks.view.state.session = null;
  let confirm!: (value: unknown) => void;
  mocks.getProject.mockReturnValue(new Promise((resolve) => (confirm = resolve)));
  render(
    <MemoryRouter initialEntries={['/session?project=project-one&compose=1']}>
      <Routes>
        <Route path="/session" element={<SessionPage />} />
      </Routes>
    </MemoryRouter>
  );
  // Without the start area nothing fills the column and the composer sticks to the header.
  expect(screen.getByText('新会话欢迎区')).toBeTruthy();
  expect(screen.queryByText('既有正文')).toBeNull();
  expect(screen.getByText('输入已锁定')).toBeTruthy();
  await act(async () =>
    confirm({ project: { id: 'project-one', name: '项目一', lifecycle: 'active' } })
  );
  expect(screen.getByText('新会话欢迎区')).toBeTruthy();
  expect(mocks.getProject).toHaveBeenCalledTimes(1);
  expect(screen.getByText('可以输入')).toBeTruthy();
});

it('requests composer focus only when the location carries compose=1', async () => {
  mocks.view.state.session = null;
  render(
    <MemoryRouter initialEntries={['/session?project=project-one&compose=1']}>
      <Routes>
        <Route path="/session" element={<SessionPage />} />
      </Routes>
    </MemoryRouter>
  );
  await screen.findByText('可以输入');
  expect(screen.getByLabelText('composer focus request').textContent).toBe('requested');
  cleanup();
  render(
    <MemoryRouter initialEntries={['/session?project=project-one']}>
      <Routes>
        <Route path="/session" element={<SessionPage />} />
      </Routes>
    </MemoryRouter>
  );
  await screen.findByText('可以输入');
  expect(screen.getByLabelText('composer focus request').textContent).toBe('none');
});

it('keeps existing conversations on their timeline without homepage scenarios', () => {
  open();
  expect(screen.getByText('既有正文')).toBeTruthy();
  expect(screen.queryByText('新会话欢迎区')).toBeNull();
});

it.each(['/session', '/session/current'])(
  'opens a recommendation as an editable draft at %s',
  (path) => {
    if (path === '/session') mocks.view.state.session = null;
    render(
      <MemoryRouter initialEntries={[path + '#continue=' + encodeURIComponent('整理下周安排')]}>
        <Routes>
          <Route path={path} element={<SessionPage />} />
        </Routes>
      </MemoryRouter>
    );
    expect(JSON.parse(screen.getByLabelText('会话带入内容').textContent!)).toMatchObject({
      text: '整理下周安排'
    });
  }
);

it('carries a pinned skill into a new session when no artifact reference exists', () => {
  mocks.view.state.session = null;
  const skill = {
    skillId: '019f0000-0000-7000-8000-000000000001',
    revisionId: '019f0000-0000-7000-8000-000000000002',
    storeInstallationId: '019f0000-0000-7000-8000-000000000003',
    name: '材料摘要'
  };
  render(
    <MemoryRouter initialEntries={[{ pathname: '/session', state: { launchSkill: skill } }]}>
      <Routes>
        <Route path="/session" element={<SessionPage />} />
      </Routes>
    </MemoryRouter>
  );
  expect(JSON.parse(screen.getByLabelText('会话带入内容').textContent!)).toMatchObject({
    text: '',
    skillReference: skill
  });
});

it('hands every skill in the store composition to the shared composer', () => {
  mocks.view.state.session = null;
  const launchSkills = [1, 2].map((id) => ({
    skillId: `019f0000-0000-7000-8000-00000000000${id}`,
    revisionId: '019f0000-0000-7000-8000-000000000003',
    storeInstallationId: '019f0000-0000-7000-8000-000000000004',
    name: '材料处理'
  }));
  render(
    <MemoryRouter initialEntries={[{ pathname: '/session', state: { launchSkills } }]}>
      <Routes>
        <Route path="/session" element={<SessionPage />} />
      </Routes>
    </MemoryRouter>
  );
  expect(JSON.parse(screen.getByLabelText('会话带入内容').textContent!)).toMatchObject({
    text: '',
    skillReferences: launchSkills
  });
});

it('carries a launch prompt into a new session when no artifact reference exists', () => {
  mocks.view.state.session = null;
  render(
    <MemoryRouter initialEntries={[{ pathname: '/session', state: { launchPrompt: '整理材料' } }]}>
      <Routes>
        <Route path="/session" element={<SessionPage />} />
      </Routes>
    </MemoryRouter>
  );
  expect(JSON.parse(screen.getByLabelText('会话带入内容').textContent!)).toMatchObject({
    text: '整理材料'
  });
});

it('changes the next-turn agent in the current session without discarding its timeline', () => {
  open();
  fireEvent.click(screen.getByRole('button', { name: '选择智能体' }));
  expect(screen.getByLabelText('下一轮智能体').textContent).toBe('published-agent');
  expect(screen.getByText('既有正文')).toBeTruthy();
  expect(screen.queryByText('新会话入口')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '取消智能体' }));
  expect(screen.getByLabelText('下一轮智能体').textContent).toBe('');
});

it('updates the conversation heading and refreshes sidebar titles after a rename', () => {
  vi.useFakeTimers();
  mocks.view.state.session!.title = '新的会话';
  const page = () => (
    <MemoryRouter initialEntries={['/session/session-one']}>
      <Routes>
        <Route path="/session/:sessionId" element={<SessionPage />} />
      </Routes>
    </MemoryRouter>
  );
  const view = render(page());
  expect(screen.getByRole('heading', { name: '新的会话' })).toBeTruthy();
  expect(mocks.refreshHistory).not.toHaveBeenCalled();
  for (const [index, title] of ['季度复盘', '季度收入与成本复盘'].entries()) {
    mocks.view.state = {
      ...mocks.view.state,
      session: { ...mocks.view.state.session!, title, revision: 8 + index }
    };
    view.rerender(page());
    expect(screen.getByRole('heading', { name: title })).toBeTruthy();
    expect(mocks.refreshHistory).toHaveBeenCalledTimes(index + 1);
  }
});

it.each([false, true])(
  'reconciles a first title snapshot against stale navigation (delayed history: %s)',
  (delayed) => {
    mocks.recentHistory = {
      loading: delayed,
      sessions: [
        {
          id: 'session-one',
          title: '旧导航标题',
          lifecycle: 'open',
          revision: 6,
          mainRunId: null,
          createdAt: '',
          updatedAt: ''
        }
      ]
    };
    const page = () => (
      <MemoryRouter initialEntries={['/session/session-one']}>
        <Routes>
          <Route path="/session/:sessionId" element={<SessionPage />} />
        </Routes>
      </MemoryRouter>
    );
    const view = render(page());
    if (delayed) {
      expect(mocks.refreshHistory).not.toHaveBeenCalled();
      mocks.recentHistory = { ...mocks.recentHistory!, loading: false };
      view.rerender(page());
    }
    expect(mocks.refreshHistory).toHaveBeenCalledOnce();
    view.rerender(page());
    expect(mocks.refreshHistory).toHaveBeenCalledOnce();
    mocks.recentHistory = {
      loading: false,
      sessions: [
        {
          id: 'session-one',
          title: '原名称',
          lifecycle: 'open',
          revision: 7,
          mainRunId: null,
          createdAt: '',
          updatedAt: ''
        }
      ]
    };
    view.rerender(page());
    expect(mocks.refreshHistory).toHaveBeenCalledOnce();
  }
);

it('confirms recovery in this session and never creates a branch', async () => {
  mocks.recover.mockResolvedValue({
    id: 'recovery-one',
    inputSeq: 2,
    draft: { text: '原消息', attachmentVersionIds: [], runtimeMode: null }
  });
  open();
  fireEvent.click(screen.getByRole('button', { name: '回到此检查点' }));
  expect(screen.getByText(/文件以及工具已经产生的影响不会撤销/)).toBeTruthy();
  expect(mocks.recover).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: /^取\s*消$/ }));
  expect(mocks.recover).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '回到此检查点' }));
  fireEvent.click(screen.getByRole('button', { name: '回到检查点' }));
  await waitFor(() =>
    expect(mocks.recover).toHaveBeenCalledWith('session-one', {
      inputSeq: 2,
      expectedRevision: 7,
      expectedControlRevision: 0,
      expectedPolicyRevision: 1,
      expectedEventHead: mocks.view.state.eventHead
    })
  );
  await waitFor(() => expect(mocks.view.refresh).toHaveBeenCalled());
  expect(mocks.fork).not.toHaveBeenCalled();
  expect(screen.getByText('既有正文')).toBeTruthy();
});

it('keeps the recovery error visible and never forks when a checkpoint is stale', async () => {
  mocks.recover.mockRejectedValue(new Error('会话已变化，请刷新后重新选择检查点。'));
  open();
  fireEvent.click(screen.getByRole('button', { name: '回到此检查点' }));
  fireEvent.click(screen.getByRole('button', { name: '回到检查点' }));
  expect(await screen.findByRole('alert')).toHaveProperty(
    'textContent',
    '会话已变化，请刷新后重新选择检查点。'
  );
  expect(mocks.fork).not.toHaveBeenCalled();
});

vi.mock('./ArtifactCard', () => ({ ArtifactCard: () => <span>会话产物</span> }));

it('keeps historical and ordinary new files collapsed until explicitly opened', async () => {
  const putFile = (resourceId: string, versionRef: string) => {
    const itemId = `${resourceId}:${versionRef}`;
    mocks.view.state = {
      ...mocks.view.state,
      items: {
        ...mocks.view.state.items,
        [itemId]: {
          itemId,
          sessionId: 'session-one',
          kind: 'artifact_version',
          parentItemId: null,
          revision: 1,
          throughCursor: 'cursor',
          audience: 'members',
          payload: { resourceId, versionRef }
        }
      },
      itemOrder: [...mocks.view.state.itemOrder, itemId]
    };
  };
  const page = () => (
    <MemoryRouter initialEntries={['/session/session-one']}>
      <Routes>
        <Route path="/session/:sessionId" element={<SessionPage />} />
      </Routes>
    </MemoryRouter>
  );
  putFile('file-one', 'v1');
  const view = render(page());
  expect(screen.queryByRole('region', { name: '产物与变更' })).toBeNull();
  openChanges();
  fireEvent.click(screen.getByRole('button', { name: '收起标签页' }));
  expect(screen.queryByRole('region', { name: '产物与变更' })).toBeNull();
  putFile('file-one', 'v2');
  view.rerender(page());
  expect(screen.queryByRole('region', { name: '产物与变更' })).toBeNull();
  putFile('file-two', 'v1');
  view.rerender(page());
  expect(screen.queryByRole('region', { name: '产物与变更' })).toBeNull();
  openChanges();
  expect(screen.getByRole('region', { name: '产物与变更' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '切换产物与变更' })).toBeNull();
});

const authoringPage = () => (
  <MemoryRouter initialEntries={['/session/session-one']}>
    <Routes>
      <Route path="/session/:sessionId" element={<SessionPage />} />
    </Routes>
  </MemoryRouter>
);
it('lets a live plugin deliver an attachment in its own tab without an editor or a follow-up step', async () => {
  const root = new Context();
  const registry = new UISurfaceRegistry(root);
  const pluginKey = 'notes';
  const view = 'export';
  function Export() {
    const ready = useContext(WorkspaceFileReady);
    return (
      <button
        onClick={() =>
          void ready?.({ attachmentId: 'note', name: 'notes.txt', mediaType: 'text/plain' })
        }
      >
        完成导出
      </button>
    );
  }
  const remove = registry.registerSlot(
    root,
    { bundledPluginKey: pluginKey, moduleId: pluginKey, version: '1.0.0', generation: 'one' },
    { name: 'session.extensions', id: pluginKey },
    async () =>
      function Notes(owner) {
        useSessionContribution(owner, {
          key: pluginKey,
          overlay: (
            <button
              onClick={() =>
                owner.workspace?.open({
                  kind: 'plugin',
                  pluginKey,
                  view,
                  version: 1,
                  key: 'notes-export',
                  title: '导出笔记'
                })
              }
            >
              打开笔记
            </button>
          ),
          workspace: [{ pluginKey, view, render: () => <Export /> }]
        });
        return null;
      }
  );
  const read = vi
    .spyOn(attachments, 'readAgentAttachmentBlob')
    .mockResolvedValue(new Blob(['笔记正文'], { type: 'text/plain' }));
  const editor = vi.spyOn(officeApi, 'invokeOffice');
  try {
    render(<UISurfaceProvider value={registry}>{authoringPage()}</UISurfaceProvider>);
    fireEvent.click(await screen.findByRole('button', { name: '打开笔记' }));
    fireEvent.click(await screen.findByRole('button', { name: '完成导出' }));
    const tab = await screen.findByRole('tab', { name: 'notes.txt' });
    expect(tab.getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByRole('tab', { name: '导出笔记' })).toBeNull();
    expect(read).toHaveBeenCalledWith('note', expect.anything(), expect.any(Number));
    expect(editor).not.toHaveBeenCalled();
    act(() => remove());
    expect(screen.getByRole('tab', { name: 'notes.txt' })).toBe(tab);
  } finally {
    cleanup();
    read.mockRestore();
    editor.mockRestore();
  }
});

it.each(['agent-creator', 'skill-creator'])(
  'announces the complete %s process in one card without opening tabs or replaying loaded history',
  (command) => {
    localStorage.clear();
    mocks.creationsLoaded = false;
    const view = render(authoringPage());
    const historical: SessionCreationView = {
      id: 'old',
      command,
      state: 'published',
      version: 1,
      artifacts: []
    };
    mocks.creations = [historical];
    mocks.creationsLoaded = true;
    view.rerender(authoringPage());
    expect(screen.queryByRole('region', { name: '产物与进展提示' })).toBeNull();
    let version = 0;
    for (const state of [
      'collecting',
      'drafting',
      'testing',
      'tested',
      'awaiting_confirmation',
      'publishing',
      'published',
      'failed',
      'cancelled'
    ]) {
      mocks.creations = [
        historical,
        { id: 'new', command, state, version: ++version, artifacts: [] }
      ];
      view.rerender(authoringPage());
      expect(screen.queryByRole('tablist')).toBeNull();
      if (
        ['collecting', 'awaiting_confirmation', 'published', 'failed', 'cancelled'].includes(state)
      ) {
        expect(screen.getAllByRole('region', { name: '产物与进展提示' })).toHaveLength(1);
        fireEvent.click(screen.getByRole('button', { name: '收起进展提示' }));
      } else expect(screen.queryByRole('region', { name: '产物与进展提示' })).toBeNull();
      view.rerender(authoringPage());
      expect(screen.queryByRole('region', { name: '产物与进展提示' })).toBeNull();
    }
    view.unmount();
    render(authoringPage());
    expect(screen.queryByRole('region', { name: '产物与进展提示' })).toBeNull();
    localStorage.clear();
  }
);

it.each(
  (['docx', 'xlsx', 'pptx'] as const).flatMap((format) =>
    ['writing', 'finished'].map((initial) => ({ format, initial }))
  )
)('opens the saved $format document in place from a $initial feed', async ({ format, initial }) => {
  const root = new Context();
  const registry = new UISurfaceRegistry(root);
  const fiber = registry
    .scope(root, {
      bundledPluginKey: 'keeco.office',
      moduleId: 'keeco.office',
      version: '0.1.0',
      generation: 'office'
    })
    .plugin(createOfficeUIPlugin());
  await fiber;
  const write = {
    documentId: 'report-' + format,
    format,
    runId: 'run',
    name: '报告.' + format,
    version: 1,
    status: initial
  };
  const request = client.apiRequest;
  const feed = vi
    .spyOn(client, 'apiRequest')
    .mockImplementation(async (path, options) =>
      path === '/api/v1/office/writes/session-one'
        ? { writes: [{ ...write, startedAt: Date.now() }] }
        : request(path, options)
    );
  const invoke = vi.spyOn(officeApi, 'invokeOffice').mockImplementation(async (operation) => ({
    documentId: write.documentId,
    version: write.version,
    digest: 'digest',
    format,
    result:
      operation === 'render'
        ? { svg: '<svg xmlns="http://www.w3.org/2000/svg"/>' }
        : {
            inspect:
              format === 'docx'
                ? {
                    kind: format,
                    blocks: [{ blockId: 'p1', type: 'paragraph', text: '最终正文', editable: true }]
                  }
                : format === 'xlsx'
                  ? {
                      kind: format,
                      sheets: [
                        {
                          sheetId: 's1',
                          name: '数据',
                          rowCount: 1,
                          columnCount: 1,
                          cells: [{ cell: 'A1', value: '最终正文' }]
                        }
                      ]
                    }
                  : {
                      kind: format,
                      slides: [
                        {
                          slideId: 'slide-1',
                          elements: [
                            {
                              elementId: 'title',
                              kind: 'shape',
                              name: '报告标题',
                              text: '最终正文',
                              capability: 'editableVerified',
                              paragraphs: [{ paragraphId: 'p1', text: '最终正文' }],
                              xEmu: 100000,
                              yEmu: 100000,
                              cxEmu: 1000000,
                              cyEmu: 500000
                            }
                          ]
                        }
                      ]
                    }
          }
  }));
  const proposals = vi.spyOn(officeApi, 'listOfficeProposals').mockResolvedValue([]);
  mocks.view.submit = vi.fn().mockResolvedValue({ ok: true });
  if (initial === 'writing') mocks.view.state.liveRun = { runId: write.runId, status: 'running' };
  mocks.view.state.items = {
    write: {
      itemId: 'write',
      sessionId: 'session-one',
      kind: 'call',
      parentItemId: null,
      revision: 1,
      throughCursor: '1',
      audience: 'members',
      payload: { tool: 'office.transact', runId: write.runId, status: 'running' }
    }
  };
  try {
    render(
      <App>
        <UISurfaceProvider value={registry}>{authoringPage()}</UISurfaceProvider>
      </App>
    );
    const label = { docx: '编辑第 1 段', xlsx: '数据 A1', pptx: '选择 报告标题' }[format];
    const editor = await screen.findByLabelText(label, {}, { timeout: 3000 });
    const tab = screen.getByRole('tab', { name: write.name });
    expect(tab.getAttribute('aria-selected')).toBe('true');
    expect(
      invoke.mock.calls.some(
        ([op, input]) => op === 'inspect' && input.documentId === write.documentId
      )
    ).toBe(true);
    if (initial === 'writing') {
      expect(await screen.findByText('智能体写作中')).toBeTruthy();
      if (format === 'docx') {
        fireEvent.pointerDown(editor);
        expect(screen.getByRole('button', { name: '回到写入位置' })).toBeTruthy();
        const text = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT).nextNode()!;
        window.getSelection()!.setBaseAndExtent(text, 0, text, 2);
        fireEvent.pointerUp(editor);
        expect(await screen.findByRole('button', { name: '让智能体修改' })).toBeTruthy();
      }
      write.status = 'finished';
      await waitFor(() => expect(screen.queryByText('智能体写作中')).toBeNull(), {
        timeout: 3000
      });
    }
    expect(screen.queryByText('智能体写作中')).toBeNull();
    expect(screen.getByLabelText(label)).toBe(editor);
    expect(screen.getByRole('tab', { name: write.name })).toBe(tab);
    expect(screen.queryByRole('button', { name: '打开当前文档' })).toBeNull();
    expect(invoke.mock.calls.filter(([, input]) => input.targetVersion)).toHaveLength(0);
  } finally {
    cleanup();
    await fiber.dispose();
    feed.mockRestore();
    invoke.mockRestore();
    proposals.mockRestore();
  }
});

it('announces a generated Office file and opens its document tab only after clicking the card', async () => {
  localStorage.clear();
  mocks.view.state.eventHead = 100;
  mocks.describeResource.mockResolvedValue({
    documentId: 'generated',
    name: '新报告.docx',
    contentLength: 10,
    digest: 'digest'
  });
  const invoke = vi
    .spyOn(officeApi, 'invokeOffice')
    .mockResolvedValue({ documentId: 'generated', version: 1, digest: 'digest', format: 'docx' });
  const proposals = vi.spyOn(officeApi, 'listOfficeProposals').mockResolvedValue([]);
  try {
    const view = render(authoringPage());
    mocks.view.state = {
      ...mocks.view.state,
      items: {
        generated: {
          itemId: 'generated',
          sessionId: 'session-one',
          kind: 'artifact_version',
          parentItemId: null,
          revision: 1,
          throughCursor: '101',
          audience: 'members',
          payload: { resourceId: 'generated', versionRef: 'v1', firstSeq: '101' }
        }
      },
      itemOrder: ['generated']
    };
    view.rerender(authoringPage());
    const entry = await screen.findByRole('button', { name: '新报告.docx 文档已生成' });
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
    fireEvent.click(entry);
    expect(await screen.findByRole('tab', { name: '新报告.docx' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: '产物与进展提示' })).toBeNull();
  } finally {
    cleanup();
    invoke.mockRestore();
    proposals.mockRestore();
    localStorage.clear();
  }
});

it('places creation results in the shared right panel even without files', async () => {
  const job: SessionCreationView = {
    id: 'creation-one',
    command: 'skill-creator',
    state: 'awaiting_confirmation',
    version: 1,
    artifacts: [
      {
        key: 'skill',
        kind: 'skill',
        entityId: 'skill-one',
        name: '中文摘要',
        summary: '整理摘要',
        instruction: '中文总结',
        dependencies: [],
        tests: []
      }
    ],
    confirmation: {
      id: 'confirmation-one',
      digest: 'digest',
      expiresAt: '2099-01-01T00:00:00Z',
      accepted: false
    }
  };
  mocks.creations = [job];
  const view = render(authoringPage());
  expect(screen.queryByRole('region', { name: '产物与变更' })).toBeNull();
  openChanges();
  const panel = await screen.findByRole('region', { name: '产物与变更' });
  expect(panel.contains(screen.getByRole('region', { name: '本次对话的创建结果' }))).toBe(true);
  expect(document.querySelector('.sess-conversation .sess-creations')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '确认发布' }));
  expect(mocks.decideCreation).toHaveBeenCalledWith(job, 'publish');
  fireEvent.click(screen.getByRole('button', { name: '收起标签页' }));
  mocks.creations = [{ ...job, version: 2 }];
  view.rerender(authoringPage());
  expect(screen.queryByRole('region', { name: '产物与变更' })).toBeNull();
  expect(screen.getByRole('region', { name: '产物与进展提示' })).toBeTruthy();
  expect(screen.getByRole('toolbar', { name: '收起的标签页' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '收起进展提示' }));
  view.rerender(authoringPage());
  expect(screen.queryByRole('region', { name: '产物与进展提示' })).toBeNull();
  mocks.creations = [{ ...job, confirmation: { ...job.confirmation!, id: 'confirmation-two' } }];
  view.rerender(authoringPage());
  expect(screen.queryByRole('region', { name: '产物与变更' })).toBeNull();
  expect(screen.getByRole('region', { name: '产物与进展提示' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '中文摘要 等待你确认发布' }));
  expect(screen.getByRole('region', { name: '产物与变更' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '收起标签页' }));
  mocks.creations = [{ ...job, confirmation: undefined, state: 'draft' }];
  view.rerender(authoringPage());
  expect(screen.queryByRole('region', { name: '产物与变更' })).toBeNull();
}, 180_000);
it('keeps an authorized reload without restoring removed top controls after access is revoked', () => {
  mocks.view.stop = vi.fn().mockResolvedValue(undefined);
  mocks.view.reconnect = vi.fn().mockResolvedValue(undefined);
  mocks.view.state = {
    ...initialSessionViewState,
    connection: 'revoked',
    status: 'error',
    control: { sessionId: 's1', controlRevision: 4, canStop: true }
  };
  render(authoringPage());
  expect(screen.queryByRole('button', { name: '停止' })).toBeNull();
  expect(screen.queryByRole('button', { name: '继续' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重新加载' }));
  expect(mocks.view.refresh).toHaveBeenCalledTimes(1);
});

it('does not expose cached authoring results after access is revoked', () => {
  mocks.creations = [
    { id: 'creation-one', command: 'skill-creator', state: 'draft', version: 1, artifacts: [] }
  ];
  mocks.view.state.connection = 'revoked';
  render(authoringPage());
  expect(screen.queryByRole('region', { name: '本次对话的创建结果', hidden: true })).toBeNull();
  expect(screen.queryByRole('button', { name: '切换产物与变更' })).toBeNull();
});

it('keeps optimizer configuration in the shared panel without reopening for a new review', async () => {
  const job: SessionOptimizationView = {
    id: 'optimization-one',
    kind: 'skill',
    version: 1,
    state: 'collecting',
    origin: { requirement: '优化中文摘要' },
    budget: { maxIterations: 2, maxModelCalls: 50, maxTokens: 500000, maxWallTimeMs: 120000 },
    usage: { calls: 0, tokens: 0, reservedTokens: 0, unknownCalls: 0 },
    candidates: [],
    cancelRequested: false
  };
  mocks.optimizations = [job];
  const view = render(authoringPage());
  expect(screen.queryByRole('region', { name: '产物与变更' })).toBeNull();
  openChanges();
  const panel = await screen.findByRole('region', { name: '产物与变更' });
  expect(panel.contains(screen.getByRole('region', { name: '会话优化任务' }))).toBe(true);
  expect(document.querySelector('.sess-conversation .sess-optimizations')).toBeNull();
  const budget = screen.getByLabelText('候选数');
  fireEvent.change(budget, { target: { value: '3' } });
  fireEvent.click(screen.getByRole('button', { name: '收起标签页' }));
  mocks.optimizations = [{ ...job, version: 2 }];
  view.rerender(authoringPage());
  expect(screen.queryByRole('region', { name: '产物与变更' })).toBeNull();
  expect(screen.getByRole('toolbar', { name: '收起的标签页' })).toBeTruthy();
  // While dismissed, the conversation progress row keeps the entry chip; it
  // reopens the card instead of being stranded by the active tab.
  fireEvent.click(screen.getByRole('button', { name: '技能优化 待设置' }));
  expect(screen.getByRole('region', { name: '产物与变更' })).toBeTruthy();
  expect(screen.getByLabelText('候选数')).toHaveProperty('value', '3');
  fireEvent.click(screen.getByRole('button', { name: '收起标签页' }));
  mocks.optimizations = [
    {
      ...job,
      state: 'reviewing',
      review: { id: 'review-one', digest: 'digest', expiresAt: '2099-01-01T00:00:00Z' }
    }
  ];
  view.rerender(authoringPage());
  expect(screen.queryByRole('region', { name: '产物与变更' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '技能优化 待确认采用' }));
  expect(screen.getByRole('region', { name: '产物与变更' })).toBeTruthy();
  // jsdom getComputedStyle in the reopened reviewing card is slow; the default
  // 15s budget is not enough for the role queries alone.
}, 180_000);

it('keeps new-tab controls in one place, replaces the chooser and restores the last viewed tab', async () => {
  localStorage.clear();
  open();
  expect(screen.queryByRole('button', { name: '新建标签页' })).toBeNull();
  const opener = screen.getByRole('button', { name: '打开工作区' });
  expect(opener.classList.contains('ant-btn-variant-text')).toBe(true);
  fireEvent.click(opener);
  // The chooser is the strip-tail "+" affordance, never a tab of its own.
  expect(screen.queryByRole('tab', { name: '新标签页' })).toBeNull();
  expect(screen.getByRole('button', { name: '新建标签页' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '打开标签页菜单' })).toBeTruthy(); // Resource and close commands remain available with one tab.
  expect(screen.queryByRole('button', { name: '文件' })).toBeNull();
  expect(screen.getByRole('region', { name: '标签页首页' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '会话工具' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '更多工具' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '目标与续行' }));
  expect(screen.queryByRole('tab', { name: '新标签页' })).toBeNull();
  expect(screen.getByRole('tab', { name: '目标与续行' })).toBeTruthy();
  // From a tool tab the standalone 新建标签页 button opens the capability
  // popup; every main-tab entry is reachable from there without the guide.
  fireEvent.click(screen.getByRole('button', { name: '新建标签页' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: /^参与与权限/ }));
  fireEvent.click(screen.getByRole('tab', { name: '目标与续行' }));
  fireEvent.click(screen.getByRole('button', { name: '收起标签页' }));
  fireEvent.click(screen.getByRole('button', { name: '打开面板' }));
  await waitFor(() =>
    expect(screen.getByRole('tab', { name: '目标与续行' }).getAttribute('aria-selected')).toBe(
      'true'
    )
  );
  localStorage.clear();
}, 180_000);

it('uses compact workspace navigation on phones and keeps the conversation mounted underneath', async () => {
  localStorage.clear();
  mocks.compact = true;
  open();
  const conversation = screen.getByText('既有正文');
  const opener = screen.getByRole('button', { name: '更多操作' });
  fireEvent.click(opener);
  fireEvent.click(await screen.findByRole('button', { name: '打开工作区' }));
  expect(screen.getByRole('navigation', { name: '工具快捷入口' })).toBeTruthy();
  expect(screen.queryByRole('tablist')).toBeNull();
  expect(screen.queryByRole('button', { name: '打开标签页菜单' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '更多工具' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '目标与续行' }));
  expect(screen.getByRole('region', { name: '目标与续行' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '返回会话' }));
  expect(document.activeElement).toBe(opener);
  expect(screen.getByText('既有正文')).toBe(conversation);
  fireEvent.click(opener);
  const sheet = within(await screen.findByRole('dialog', { name: '会话操作' }));
  fireEvent.click(sheet.getByRole('button', { name: '打开工作区' }));
  fireEvent.click(screen.getByRole('button', { name: '目标与续行' }));
  expect(screen.getByRole('region', { name: '目标与续行' })).toBeTruthy();
  localStorage.clear();
}, 180_000);

it('leaves the next conversation intact when a previous tab close finishes after navigation', async () => {
  localStorage.clear();
  let finishClose!: (allow: boolean) => void;
  mocks.canCloseTab.mockImplementationOnce(
    () =>
      new Promise<boolean>((resolve) => {
        finishClose = resolve;
      })
  );
  for (const sessionId of ['session-one', 'session-two']) {
    writeWorkspaceLayout(`undefined:owner:session:${sessionId}`, {
      tabs: [
        { key: 'goals', kind: 'goals', title: '目标与续行' },
        { key: 'participants', kind: 'participants', title: '参与与权限' }
      ],
      active: sessionId === 'session-one' ? 'goals' : 'participants',
      full: false
    });
  }
  function NavigateSession() {
    const navigate = useNavigate();
    return <button onClick={() => navigate('/session/session-two')}>进入另一会话</button>;
  }
  render(
    <MemoryRouter initialEntries={['/session/session-one']}>
      <NavigateSession />
      <Routes>
        <Route path="/session/:sessionId" element={<SessionPage />} />
      </Routes>
    </MemoryRouter>
  );
  expect(screen.getByRole('tablist')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '关闭标签页：目标与续行' }));
  expect(mocks.canCloseTab).toHaveBeenCalledWith('goals');
  fireEvent.click(screen.getByRole('button', { name: '进入另一会话' }));
  expect(screen.getByRole('tablist')).toBeTruthy();
  expect(screen.getByRole('tab', { name: '参与与权限' }).getAttribute('aria-selected')).toBe(
    'true'
  );
  await act(async () => finishClose(true));
  expect(screen.getByRole('tab', { name: '目标与续行' })).toBeTruthy();
  expect(screen.getByRole('tab', { name: '参与与权限' }).getAttribute('aria-selected')).toBe(
    'true'
  );
  fireEvent.click(screen.getByRole('button', { name: '关闭标签页：目标与续行' }));
  await waitFor(() => expect(screen.queryByRole('tab', { name: '目标与续行' })).toBeNull());
  localStorage.clear();
});

it.each(['select', 'hide'])(
  'does not undo a later %s while a tab close is awaiting its guard',
  async (action) => {
    localStorage.clear();
    let finishClose!: (allow: boolean) => void;
    mocks.canCloseTab.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finishClose = resolve;
        })
    );
    writeWorkspaceLayout('undefined:owner:session:session-one', {
      tabs: [
        { key: 'goals', kind: 'goals', title: '目标与续行' },
        { key: 'participants', kind: 'participants', title: '参与与权限' },
        { key: 'fork', kind: 'fork', title: '会话分支' }
      ],
      active: 'goals',
      full: false
    });
    open();
    fireEvent.click(screen.getByRole('button', { name: '关闭标签页：目标与续行' }));
    fireEvent.click(
      action === 'select'
        ? screen.getByRole('tab', { name: '会话分支' })
        : screen.getByRole('button', { name: '收起标签页' })
    );
    await act(async () => finishClose(true));
    if (action === 'select') {
      expect(screen.getByRole('tab', { name: '会话分支' }).getAttribute('aria-selected')).toBe(
        'true'
      );
    } else {
      expect(screen.getByRole('toolbar', { name: '收起的标签页' })).toBeTruthy();
      expect(screen.getByRole('button', { name: '打开面板' })).toBeTruthy();
    }
    expect(screen.queryByRole('tab', { name: '目标与续行', hidden: true })).toBeNull();
    localStorage.clear();
  }
);

it('keeps the chosen tool tab when a previously clicked document finishes opening', async () => {
  localStorage.clear();
  let finish!: (view: officeApi.OfficeDocument) => void;
  const invoke = vi.spyOn(officeApi, 'invokeOffice').mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  writeWorkspaceLayout('undefined:owner:session:session-one', {
    tabs: [
      {
        key: 'attachment:delayed',
        kind: 'document',
        title: 'delayed.docx',
        file: { name: 'delayed.docx', attachmentId: 'delayed' }
      },
      { key: 'goals', kind: 'goals', title: '目标与续行' }
    ],
    active: 'goals',
    full: false
  });
  try {
    open();
    fireEvent.click(screen.getByRole('tab', { name: 'delayed.docx' }));
    expect(invoke).toHaveBeenCalledWith('open', { attachmentId: 'delayed' }, expect.any(String));
    fireEvent.click(screen.getByRole('tab', { name: '目标与续行' }));
    await act(async () => finish({ documentId: 'resolved', version: 1, digest: 'digest' }));
    expect(screen.getByRole('tab', { name: '目标与续行' }).getAttribute('aria-selected')).toBe(
      'true'
    );
    expect(screen.getByRole('tab', { name: 'delayed.docx' }).getAttribute('aria-selected')).toBe(
      'false'
    );
    expect(invoke).toHaveBeenCalledTimes(1);
  } finally {
    invoke.mockRestore();
    localStorage.clear();
  }
});

it('keeps the next Office document open when closing the current document', async () => {
  localStorage.clear();
  const invoke = vi
    .spyOn(officeApi, 'invokeOffice')
    .mockImplementation(async (_operation, input) => ({
      documentId: typeof input.documentId === 'string' ? input.documentId : 'first',
      version: 1,
      digest: 'digest'
    }));
  const proposals = vi.spyOn(officeApi, 'listOfficeProposals').mockResolvedValue([]);
  writeWorkspaceLayout('undefined:owner:session:session-one', {
    tabs: ['first', 'second'].map((id) => ({
      key: `document:${id}`,
      kind: 'document',
      title: `${id}.docx`,
      file: { name: `${id}.docx`, documentId: id }
    })),
    active: 'document:first',
    full: false
  });
  try {
    open();
    expect(screen.getByRole('tablist')).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByRole('tab', { name: 'first.docx' }).getAttribute('aria-selected')).toBe(
        'true'
      )
    );
    fireEvent.click(screen.getByRole('button', { name: '关闭标签页：first.docx' }));
    await waitFor(() => expect(screen.queryByRole('tab', { name: 'first.docx' })).toBeNull());
    expect(screen.getByRole('tab', { name: 'second.docx' }).getAttribute('aria-selected')).toBe(
      'true'
    );
    expect(screen.getAllByRole('tab')).toEqual([screen.getByRole('tab', { name: 'second.docx' })]);
  } finally {
    cleanup();
    proposals.mockRestore();
    invoke.mockRestore();
    localStorage.clear();
  }
});

it.each(['start', 'collapsed'])(
  'keeps a %s workspace after Fast Refresh replays Office activation effects',
  async (target) => {
    localStorage.clear();
    const invoke = vi
      .spyOn(officeApi, 'invokeOffice')
      .mockImplementation(async (_operation, input) => ({
        documentId: String(input.documentId ?? 'first'),
        version: 1,
        digest: 'digest',
        format: 'docx',
        result: {
          inspect: {
            kind: 'docx',
            blocks: [{ blockId: 'p1', type: 'paragraph', text: '保留正文', editable: true }]
          }
        }
      }));
    const proposals = vi.spyOn(officeApi, 'listOfficeProposals').mockResolvedValue([]);
    writeWorkspaceLayout('undefined:owner:session:session-one', {
      tabs: [
        {
          key: 'document:first',
          kind: 'document',
          title: 'first.docx',
          file: { name: 'first.docx', documentId: 'first' }
        }
      ],
      active: 'document:first',
      full: false
    });
    try {
      const mounted = render(authoringPage());
      await screen.findByRole('textbox', { name: '编辑第 1 段' });
      fireEvent.click(
        screen.getByRole('button', {
          name: target === 'start' ? '新建标签页' : '收起标签页'
        })
      );
      if (target === 'start') {
        // The "+" popup's terminal entry (no terminal container yet) opens the
        // start guide, which holds the panel without being a strip tab.
        fireEvent.click(await screen.findByRole('menuitem', { name: /^终端/ }));
      }
      mocks.refreshEpoch++;
      mounted.rerender(authoringPage());
      await act(async () => {});
      if (target === 'start') {
        // The guide holds the panel as a strip-tail "+" affordance, never a tab.
        expect(screen.getByRole('region', { name: '标签页首页' })).toBeTruthy();
        expect(screen.queryByRole('tab', { name: '新标签页' })).toBeNull();
        expect(screen.getByRole('tab', { name: 'first.docx' }).getAttribute('aria-selected')).toBe(
          'false'
        );
      } else expect(screen.getByRole('toolbar', { name: '收起的标签页' })).toBeTruthy(); // 收起 ≠ 销毁：rail 保留标签条
      expect(screen.queryByRole('textbox', { name: '编辑第 1 段' })).toBeNull();
    } finally {
      cleanup();
      invoke.mockRestore();
      proposals.mockRestore();
      localStorage.clear();
    }
  }
);

it('does not replay a consumed document URL after remount, but opens it for a new navigation', async () => {
  const previousHistoryState = window.history.state;
  window.history.replaceState(null, '');
  localStorage.clear();
  const query = vi.spyOn(platformApi, 'apiQuery').mockResolvedValue({
    id: 'first',
    kind: 'document',
    name: 'first.docx',
    mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    sizeBytes: 1,
    version: 1,
    updatedAt: ''
  });
  const invoke = vi.spyOn(officeApi, 'invokeOffice').mockResolvedValue({
    documentId: 'first',
    version: 1,
    digest: 'digest',
    format: 'docx',
    result: {
      inspect: {
        kind: 'docx',
        blocks: [{ blockId: 'p1', type: 'paragraph', text: '正文', editable: true }]
      }
    }
  });
  const proposals = vi.spyOn(officeApi, 'listOfficeProposals').mockResolvedValue([]);
  const page = (key: string) => (
    <MemoryRouter
      initialEntries={[{ pathname: '/session/session-one', search: '?documentId=first', key }]}
    >
      <Routes>
        <Route path="/session/:sessionId" element={<SessionPage />} />
      </Routes>
    </MemoryRouter>
  );
  try {
    const first = render(page('initial-link'));
    await screen.findByRole('textbox', { name: '编辑第 1 段' });
    await act(async () => {});
    // The "+" popup's terminal entry (no terminal container yet) opens the
    // start guide so the remount replays against a guide-held panel.
    fireEvent.click(screen.getByRole('button', { name: '新建标签页' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /^终端/ }));
    first.unmount();
    const reopened = render(page('initial-link'));
    await act(async () => {});
    expect(screen.getByRole('tablist')).toBeTruthy();
    // The restored guide holds the panel without being a strip tab.
    expect(screen.getByRole('region', { name: '标签页首页' })).toBeTruthy();
    expect(screen.queryByRole('tab', { name: '新标签页' })).toBeNull();
    expect(query.mock.calls.filter(([path]) => path === '/api/v1/files/entry')).toHaveLength(1);
    expect(screen.queryByRole('textbox', { name: '编辑第 1 段' })).toBeNull();
    reopened.unmount();
    render(page('new-link-visit'));
    await screen.findByRole('textbox', { name: '编辑第 1 段' });
    expect(screen.getByRole('tab', { name: 'first.docx' }).getAttribute('aria-selected')).toBe(
      'true'
    );
    expect(query.mock.calls.filter(([path]) => path === '/api/v1/files/entry')).toHaveLength(2);
  } finally {
    cleanup();
    query.mockRestore();
    invoke.mockRestore();
    proposals.mockRestore();
    localStorage.clear();
    window.history.replaceState(previousHistoryState, '');
  }
});

function ProjectDraftAddress() {
  const { pathname, search } = useLocation();
  return (
    <output role="status" aria-label="地址">
      {pathname + search}
    </output>
  );
}

it('opens the files container once when a folder project creation lands with files=1', async () => {
  mocks.getProjectWorkspace.mockResolvedValue({
    state: null,
    status: { branch: 'main', dirtyFiles: 0, entries: [], entriesTruncated: false, exitCode: 0 }
  });
  const draft = (
    <MemoryRouter initialEntries={['/session?project=project-one&compose=1&files=1']}>
      <Routes>
        <Route path="/session" element={<SessionPage />} />
        <Route path="/session/:sessionId" element={<SessionPage />} />
      </Routes>
      <ProjectDraftAddress />
    </MemoryRouter>
  );
  render(draft);
  expect((await screen.findByRole('tab', { name: '文件' })).getAttribute('aria-selected')).toBe(
    'true'
  );
  await waitFor(() =>
    expect(screen.getByRole('status', { name: '地址' }).textContent).toBe(
      '/session?project=project-one&compose=1'
    )
  );
});

it('keeps a plain project creation landing free of the files container', async () => {
  const draft = (
    <MemoryRouter initialEntries={['/session?project=project-one&compose=1']}>
      <Routes>
        <Route path="/session" element={<SessionPage />} />
        <Route path="/session/:sessionId" element={<SessionPage />} />
      </Routes>
      <ProjectDraftAddress />
    </MemoryRouter>
  );
  render(draft);
  await screen.findByText('新会话欢迎区');
  expect(screen.queryByRole('tab', { name: '文件' })).toBeNull();
  expect(screen.getByRole('status', { name: '地址' }).textContent).toBe(
    '/session?project=project-one&compose=1'
  );
});

it('shows an archived-project failure with a way out when session access is refused', async () => {
  mocks.view = {
    ...mocks.view,
    loadDenied: { status: 403, code: 'project_archived' },
    state: {
      ...initialSessionViewState,
      status: 'error',
      error: '项目已归档。',
      connection: 'revoked'
    }
  } as unknown as UseSessionViewResult;
  open();
  expect(await screen.findByText('该会话所在项目已归档，无法访问。')).toBeTruthy();
  expect(screen.getByRole('button', { name: '返回首页' })).toBeTruthy();
});

function MainTabDeliveryProbe() {
  const mainTabs = useWorkspaceMainTabs();
  return (
    <button type="button" onClick={() => mainTabs?.openMarket()}>
      投递市场标签
    </button>
  );
}

it('drops a queued main-tab delivery while the workspace surface is inactive', async () => {
  mocks.desktopWindow = { foreground: false };
  const page = () => (
    <WorkspaceMainTabsProvider>
      <MemoryRouter initialEntries={['/session/session-one']}>
        <Routes>
          <Route
            path="/session/:sessionId"
            element={
              <>
                <SessionPage />
                <MainTabDeliveryProbe />
              </>
            }
          />
        </Routes>
      </MemoryRouter>
    </WorkspaceMainTabsProvider>
  );
  const view = render(page());
  await screen.findByText('既有正文');
  // The hidden surface must not consume the delivery: no tab may appear on its
  // own, and the dropped request never replays on the next visit.
  fireEvent.click(screen.getByRole('button', { name: '投递市场标签' }));
  await act(async () => {});
  expect(screen.queryByRole('tab', { name: '能力市场' })).toBeNull();
  mocks.desktopWindow = { foreground: true };
  view.rerender(page());
  fireEvent.click(screen.getByRole('button', { name: '投递市场标签' }));
  expect(await screen.findByRole('tab', { name: '能力市场' })).toBeTruthy();
});
